// The explain resolver, the textures fix's size cap from the plan, the project default for agents and the wording
// of settings/recommended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { call, read, snapshot } from "./helpers.mjs";
import { EXPLAIN, resolveExplain } from "../src/explain.mjs";
import { TOOLS, toolByName, applyDefaults, defaultProject } from "../src/tools.mjs";
import { handle } from "../src/mcp.mjs";
import { readResource } from "../src/mcp-extras.mjs";
import { Project } from "../src/project.mjs";
import { analyzeSettings } from "../src/analyze/settings.mjs";
import { textureInventory, importedSize } from "../src/analyze/textures.mjs";
import { vramBytes } from "../src/godot/image.mjs";
import { encodePng } from "../src/png.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "bin", "gameoptimizer.mjs");
const json = (rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));

/** A project in a temp dir: `settings` are extra lines per project.godot section, `files` the rest. */
function project({ settings = {}, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-polish-"));
  const sections = { application: ['config/name="T"', 'run/main_scene="res://main.tscn"', 'config/features=PackedStringArray("4.7", "Forward Plus")'], ...settings };
  let text = "config_version=5\n\n";
  for (const [tag, lines] of Object.entries(sections)) text += `[${tag}]\n\n${lines.join("\n")}\n\n`;
  writeFileSync(join(dir, "project.godot"), text.replace(/\n+$/, "\n"));
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const scene2d = '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n';
const scene3d = '[gd_scene format=3]\n\n[sub_resource type="BoxMesh" id="m"]\n\n[node name="Main" type="Node3D"]\n\n[node name="Box" type="MeshInstance3D" parent="."]\nmesh = SubResource("m")\n';
const material = (tex) => `[gd_resource type="StandardMaterial3D" format=3]\n\n[ext_resource type="Texture2D" path="res://${tex}" id="1"]\n\n[resource]\nalbedo_texture = ExtResource("1")\n`;
const textureImport = (limit = 0) => `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\ncompress/mode=2\nmipmaps/generate=true\nprocess/size_limit=${limit}\n`;
const png = (w, h) => encodePng(w, h, Buffer.alloc(w * h * 4, 120));
const audit = (dir, more = {}) => call("optimizer_audit", { project: dir, detail: "full", ...more });
const find = (r, id) => r.findings.find((f) => f.id === id);

// ---- 1. one explain resolver ------------------------------------------------------------------------------------

/** Every finding id a rule can emit: the `id: "family/name"` literals of the rules, the census and the audit. */
function emittedIds() {
  const files = [...readdirSync(join(root, "src/analyze")).map((f) => `src/analyze/${f}`), "src/census.mjs", "src/audit.mjs"];
  const ids = new Set();
  for (const f of files) for (const m of readFileSync(join(root, f), "utf8").matchAll(/\bid: "([a-z0-9_-]+\/[a-z0-9/_-]+)"/g)) ids.add(m[1]);
  return [...ids].sort();
}
const covers = (topic, id) => (EXPLAIN[topic].findings ?? []).some((f) => f === id || (f.endsWith("/") && id.startsWith(f)));

test("explain: every finding id a rule can emit resolves to a topic whose findings list covers it", () => {
  const ids = emittedIds();
  assert.ok(ids.length >= 100, `only ${ids.length} ids found: the pattern no longer matches the rules`);
  for (const family of ["world/", "textures/", "settings/", "script/", "shader/", "live/", "models/", "runtime/", "audio/", "materials/", "environment/", "canvas/", "physics/", "navigation/", "animation/", "load/", "assets/", "target/"]) {
    assert.ok(ids.some((id) => id.startsWith(family)), `no ${family} ids found`);
  }
  const bad = ids.filter((id) => !resolveExplain(id) || !covers(resolveExplain(id), id)).map((id) => `${id} -> ${resolveExplain(id)}`);
  assert.deepEqual(bad, []);
  for (const id of ids) {
    const r = call("optimizer_explain", { topic: id });
    assert.notEqual(r.found, false, id);
    assert.equal(r.title, EXPLAIN[resolveExplain(id)].title, id);
    // The document says the same as the tool, escaped or not.
    for (const uri of [`gameoptimizer://explain/${encodeURIComponent(id)}`, `gameoptimizer://explain/${id}`]) assert.equal(readResource(uri).text.split("\n")[0], `# ${r.title}`, uri);
  }
});

test("explain: every topic resolves to itself, in any case, and keeps its fields", () => {
  for (const [topic, e] of Object.entries(EXPLAIN)) {
    assert.equal(resolveExplain(topic), topic);
    assert.equal(resolveExplain(topic.toUpperCase()), topic);
    assert.equal(resolveExplain(` ${topic} `), topic);
    assert.deepEqual(call("optimizer_explain", { topic }), { topic, ...e });
    assert.ok(e.title && e.text && e.check, `${topic}: the CLI prints title, text and check`);
  }
});

test("explain: a prefix entry beats a topic name inside the id; the longest prefix wins; an exact id beats both", () => {
  // The old lookup ran includes() first, so these went to the older "physics" topic.
  for (const id of ["physics/continuous-cd-on-many", "physics/masks-all-layers", "physics/areas-monitor-and-monitorable", "physics/some-new-rule"]) {
    assert.equal(resolveExplain(id), "physics-at-scale", id);
    assert.equal(call("optimizer_explain", { topic: id }).title, EXPLAIN["physics-at-scale"].title, id);
    assert.equal(readResource(`gameoptimizer://explain/${id}`).text.split("\n")[0], `# ${EXPLAIN["physics-at-scale"].title}`, id);
  }
  // script/textures-made-at-run-time names "textures" and script/physics-query-in-loop names "physics": both are scripts.
  assert.equal(resolveExplain("script/textures-made-at-run-time"), "scripts");
  assert.equal(resolveExplain("script/physics-query-in-loop"), "scripts");
  // An exact id still beats the prefix entry of the general topic.
  assert.equal(resolveExplain("script/mesh-node-per-object"), "instancing");
  assert.equal(resolveExplain("script/trimesh-in-loop"), "physics");
  // Two prefix entries that both match: the longer one is the more specific topic, whichever comes first.
  EXPLAIN["zz-first"] = { title: "General", text: "t", check: "c", findings: ["script/"] };
  EXPLAIN["zz-loads"] = { title: "Loads", text: "t", check: "c", findings: ["script/load/"] };
  try {
    assert.equal(resolveExplain("script/load/something-new"), "zz-loads");
    assert.equal(resolveExplain("script/print-something-new"), "scripts");
  } finally {
    delete EXPLAIN["zz-first"];
    delete EXPLAIN["zz-loads"];
  }
});

test("explain: the loose match stays last; unknown keys keep the found:false shape", () => {
  assert.equal(resolveExplain("world/no-visibility-range-on-props"), "visibility-ranges"); // starts with a listed id
  assert.equal(resolveExplain("how-does-streaming-work"), "streaming"); // a topic name inside the key
  for (const key of ["nope", "constructor", "__proto__", "toString", "world/", "", "   "]) {
    assert.equal(resolveExplain(key), null, JSON.stringify(key));
    assert.deepEqual(call("optimizer_explain", { topic: key }), { topic: key, found: false, topics: Object.keys(EXPLAIN) });
  }
  assert.equal(readResource("gameoptimizer://explain/constructor"), null);
  assert.equal(readResource("gameoptimizer://explain/world%2F"), null);
});

test("explain: the tool description names every topic", () => {
  const d = toolByName.get("optimizer_explain").description;
  for (const topic of Object.keys(EXPLAIN)) assert.ok(d.includes(topic), topic);
});

// ---- 2. textures/oversized: the plan's ready call caps the texture -------------------------------------------------

test("textures/oversized: the plan step's args reach the textures fix as a size cap, then the rule is quiet", () => {
  const p = project({ files: { "main.tscn": scene3d, "big.png": png(8192, 4), "big.png.import": textureImport(0), "rock.tres": material("big.png") } });
  try {
    const r = audit(p.dir);
    const f = find(r, "textures/oversized");
    assert.ok(f, "an 8192 texture is oversized");
    assert.deepEqual(f.fix, { fix: "textures", size_limit: 4096 });
    const step = r.plan.steps.find((s) => s.args.fix === "textures");
    assert.ok(step.settles.includes("textures/oversized"));
    assert.equal(step.args.size_limit, 4096);
    // Every arg of the step is an input optimizer_fix has: a misspelt one would be ignored silently.
    const inputs = Object.keys(toolByName.get("optimizer_fix").inputSchema.properties);
    for (const k of Object.keys(step.args)) assert.ok(inputs.includes(k), `optimizer_fix has no input ${k}`);
    const before = snapshot(p.dir);
    const dry = call(step.tool, { project: p.dir, ...step.args, dry_run: true });
    assert.equal(dry.dry_run, true);
    assert.deepEqual(dry.result.files.map((x) => [x.file, x.set]), [["big.png", { "process/size_limit": 4096 }]]);
    assert.ok(dry.files_changed.includes("big.png.import"));
    assert.deepEqual(snapshot(p.dir), before, "a dry run writes nothing");
    const fx = call(step.tool, { project: p.dir, ...step.args });
    assert.match(read(p.dir, "big.png.import"), /^process\/size_limit=4096$/m);
    assert.ok(!find(audit(p.dir), "textures/oversized"), "capped at 4096: settled");
    assert.equal(call(step.tool, { project: p.dir, ...step.args, dry_run: true }).result.textures, 0, "a second run changes nothing");
    call("optimizer_undo", { project: p.dir, id: fx.journal });
    assert.deepEqual(snapshot(p.dir), before);
  } finally {
    p.cleanup();
  }
});

test("textures/oversized: quiet when the import caps the texture; no fix for a 2D texture the fix does not edit", () => {
  const capped = project({ files: { "main.tscn": scene3d, "big.png": png(8192, 4), "big.png.import": textureImport(2048), "rock.tres": material("big.png") } });
  const ui = project({ files: { "main.tscn": scene2d, "splash.png": png(4, 8192), "splash.png.import": textureImport(0) } });
  const loose = project({ files: { "main.tscn": scene3d, "big.png": png(8192, 4), "big.png.import": textureImport(8192), "rock.tres": material("big.png") } });
  try {
    assert.ok(!find(audit(capped.dir), "textures/oversized"));
    const f = find(audit(ui.dir), "textures/oversized");
    assert.ok(f, "a 2D texture of 8192 is still reported");
    assert.equal(f.fix, null);
    assert.doesNotMatch(f.detail, /textures fix/);
    assert.ok(!audit(ui.dir).plan.steps.some((s) => s.settles.includes("textures/oversized")));
    // A cap above 4096 does not settle it.
    assert.deepEqual(find(audit(loose.dir), "textures/oversized").fix, { fix: "textures", size_limit: 4096 });
  } finally {
    for (const p of [capped, ui, loose]) p.cleanup();
  }
});

test("textures: the VRAM estimate follows process/size_limit; width and height stay the source's", () => {
  assert.deepEqual(importedSize(8192, 4, 4096), { width: 4096, height: 2 });
  assert.deepEqual(importedSize(4, 8192, 4096), { width: 2, height: 4096 });
  assert.deepEqual(importedSize(3000, 1000, 2048), { width: 2048, height: 682 });
  assert.deepEqual(importedSize(1000, 500, 0), { width: 1000, height: 500 });
  assert.deepEqual(importedSize(1000, 500, 2048), { width: 1000, height: 500 });
  const p = project({ files: { "main.tscn": scene3d, "big.png": png(8192, 4), "big.png.import": textureImport(4096), "rock.tres": material("big.png") } });
  try {
    const [t] = textureInventory(new Project(p.dir));
    assert.equal(t.width, 8192);
    assert.equal(t.sizeLimit, 4096);
    assert.equal(t.vram, vramBytes({ width: 4096, height: 2, alpha: t.alpha }, { compressed: true, mipmaps: true }));
  } finally {
    p.cleanup();
  }
});

// ---- 3. the project default for agents --------------------------------------------------------------------------

test("project default: GAMEOPTIMIZER_PROJECT, else the current folder; empty and placeholders count as unset", () => {
  assert.equal(defaultProject({}), ".");
  assert.equal(defaultProject({ GAMEOPTIMIZER_PROJECT: "" }), ".");
  assert.equal(defaultProject({ GAMEOPTIMIZER_PROJECT: "   " }), ".");
  assert.equal(defaultProject({ GAMEOPTIMIZER_PROJECT: "${user_config.project}" }), ".");
  assert.equal(defaultProject({ GAMEOPTIMIZER_PROJECT: " /games/forest " }), "/games/forest");
  const env = { GAMEOPTIMIZER_PROJECT: "/games/forest" };
  const auditTool = toolByName.get("optimizer_audit");
  const args = { target: "mobile" };
  assert.deepEqual(applyDefaults(auditTool, args, env), { target: "mobile", project: "/games/forest" });
  assert.deepEqual(args, { target: "mobile" }, "the caller's object is not changed");
  assert.deepEqual(applyDefaults(auditTool, {}, {}), { project: "." });
  assert.deepEqual(applyDefaults(auditTool, { project: "/other" }, env), { project: "/other" }, "a given project wins");
  for (const blank of ["", "${user_config.project}", null]) assert.deepEqual(applyDefaults(auditTool, { project: blank }, env), { project: "/games/forest" }, JSON.stringify(blank));
  // A census of a .pck has no project; tools without a project input are left alone.
  const census = toolByName.get("optimizer_census");
  assert.deepEqual(applyDefaults(census, { pack: "game.pck" }, env), { pack: "game.pck" });
  assert.deepEqual(applyDefaults(census, {}, env), { project: "/games/forest" });
  for (const tool of TOOLS) {
    const has = Object.hasOwn(tool.inputSchema.properties ?? {}, "project");
    const out = applyDefaults(tool, {}, env);
    assert.equal(out.project, has ? "/games/forest" : undefined, tool.name);
  }
  const explainArgs = { topic: "streaming" };
  assert.equal(applyDefaults(toolByName.get("optimizer_explain"), explainArgs, env), explainArgs);
});

test("project default: the MCP server and the CLI use GAMEOPTIMIZER_PROJECT when a call names no project", async () => {
  const p = project({ files: { "main.tscn": scene3d } });
  const elsewhere = mkdtempSync(join(tmpdir(), "go-polish-cwd-"));
  const saved = process.env.GAMEOPTIMIZER_PROJECT;
  try {
    const real = realpathSync(p.dir);
    process.env.GAMEOPTIMIZER_PROJECT = p.dir;
    const r = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "optimizer_audit", arguments: {} } });
    assert.ok(!r.result.isError, r.result.content?.[0]?.text);
    assert.equal(realpathSync(r.result.structuredContent.project.root), real);
    const run = (env, cwd) => spawnSync(process.execPath, [bin, "audit", "--json"], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
    const viaEnv = run({ GAMEOPTIMIZER_PROJECT: p.dir }, elsewhere);
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    assert.equal(realpathSync(JSON.parse(viaEnv.stdout).project.root), real);
    // A plugin setting left blank reaches the server unexpanded: the current folder is used.
    const blank = run({ GAMEOPTIMIZER_PROJECT: "${user_config.project}" }, p.dir);
    assert.equal(blank.status, 0, blank.stderr);
    assert.equal(realpathSync(JSON.parse(blank.stdout).project.root), real);
    const given = run({ GAMEOPTIMIZER_PROJECT: elsewhere }, elsewhere);
    assert.notEqual(given.status, 0, "the env var is used: the empty folder has no project.godot");
  } finally {
    if (saved === undefined) delete process.env.GAMEOPTIMIZER_PROJECT;
    else process.env.GAMEOPTIMIZER_PROJECT = saved;
    p.cleanup();
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("project default: the Claude Code plugin and the Gemini extension pass the project setting", () => {
  const server = json("plugins/gameoptimizer/.mcp.json").mcpServers.gameoptimizer;
  assert.equal(server.env.GAMEOPTIMIZER_PROJECT, "${user_config.project}");
  assert.equal(json("plugins/gameoptimizer/.claude-plugin/plugin.json").userConfig.project.type, "directory");
  const settings = json("gemini-extension.json").settings;
  const s = settings.find((x) => x.envVar === "GAMEOPTIMIZER_PROJECT");
  assert.ok(s && s.name && s.description, "a Gemini setting for the project");
  assert.ok(!s.sensitive);
  assert.ok(settings.some((x) => x.envVar === "GODOT"));
});

// ---- 4. settings/recommended says what the game is -------------------------------------------------------------

test("settings/recommended: worded for a 2D game on its target, or a 3D game, and names what changes the picture", () => {
  const two = project({ files: { "main.tscn": scene2d } });
  const three = project({ files: { "main.tscn": scene3d } });
  const settled = project({ settings: { rendering: ["occlusion_culling/use_occlusion_culling=true", "textures/vram_compression/import_s3tc_bptc=true", "textures/default_filters/anisotropic_filtering_level=4", "anti_aliasing/quality/use_debanding=true"] }, files: { "main.tscn": scene3d } });
  // The audit always passes openWorld and manyBodies; so does this.
  const detail = (p, ctx) => analyzeSettings(new Project(p.dir), { openWorld: false, manyBodies: false, ...ctx }).find((f) => f.id === "settings/recommended")?.detail;
  try {
    const mobile2d = detail(two, { is3d: false, target: "mobile" });
    assert.match(mobile2d, /phones and tablets/);
    assert.doesNotMatch(mobile2d, /a 3D game/);
    assert.match(mobile2d, /None of them changes how the game looks/);
    assert.equal(detail(two, { is3d: false, target: "desktop" }), undefined, "a 2D game on desktop gets no 3D settings");
    const desktop3d = detail(three, { is3d: true, target: "desktop" });
    assert.match(desktop3d, /^Safe engine settings for a 3D game\./);
    // No material here uses anisotropic filtering, so only debanding is recommended as a visible change.
    assert.match(desktop3d, /use_debanding changes how the game looks; the others do not\./);
    assert.match(detail(three, { is3d: true, openWorld: true, target: "web" }), /^Safe engine settings for a 3D game with an open world on the web\./);
    assert.equal(detail(settled, { is3d: true, target: "desktop" }), undefined, "quiet when the settings are set");
    // Through the audit: the 2D project with a mobile target.
    const f = find(audit(two.dir, { target: "mobile" }), "settings/recommended");
    assert.doesNotMatch(f.detail, /3D game/);
  } finally {
    for (const p of [two, three, settled]) p.cleanup();
  }
});
