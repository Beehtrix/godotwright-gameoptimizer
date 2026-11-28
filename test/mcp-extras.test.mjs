// MCP resources, prompts, completions and tool annotations, driven through handle() as a client would.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { handle, serve } from "../src/mcp.mjs";
import { EXPLAIN } from "../src/explain.mjs";
import { TOOLS, toolByName, validateEnumArgs } from "../src/tools.mjs";
import { PROMPTS, CI_EXAMPLE } from "../src/mcp-extras.mjs";
import { demo } from "./helpers.mjs";

const pkg = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
let next = 0;
const rpc = (method, params) => handle({ jsonrpc: "2.0", id: ++next, method, ...(params === undefined ? {} : { params }) });
const read = (uri) => rpc("resources/read", { uri });
const prompt = (name, args) => rpc("prompts/get", { name, arguments: args });
const textOf = (res) => res.result.messages[0].content.text;
// Every `optimizer_x {json}` in a prompt, parsed: the prompts promise calls an agent can run as they stand.
const calls = (text) => [...text.matchAll(/`(optimizer_[a-z]+) (\{[^`]*\})`/g)].map((m) => ({ tool: m[1], args: JSON.parse(m[2]) }));
const explainUri = (topic) => `gameoptimizer://explain/${encodeURIComponent(topic)}`;

test("initialize declares tools, resources, prompts and completions", async () => {
  const r = (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).result;
  assert.deepEqual(r.capabilities.resources, { listChanged: false, subscribe: false });
  assert.deepEqual(r.capabilities.prompts, { listChanged: false });
  assert.deepEqual(r.capabilities.completions, {});
  assert.deepEqual(r.capabilities.tools, { listChanged: false });
  // subscribe is false, so the method does not exist
  assert.equal((await rpc("resources/subscribe", { uri: "gameoptimizer://guide/loop" })).error.code, -32601);
});

test("resources/list has the three guides and every explain topic", async () => {
  const list = (await rpc("resources/list")).result.resources;
  const uris = list.map((r) => r.uri);
  assert.equal(new Set(uris).size, uris.length, "unique uris");
  for (const uri of ["gameoptimizer://guide/loop", "gameoptimizer://guide/skill", "gameoptimizer://runtime/api"]) assert.ok(uris.includes(uri), uri);
  for (const topic of Object.keys(EXPLAIN)) assert.ok(uris.includes(explainUri(topic)), topic);
  assert.equal(list.length, 3 + Object.keys(EXPLAIN).length);
  for (const r of list) {
    assert.equal(r.mimeType, "text/markdown", r.uri);
    assert.ok(r.name && r.title && r.description, r.uri);
  }
  assert.match(list.find((r) => r.uri === explainUri("streaming")).description, /world\/monolithic-scene/);
});

test("the guides are read from the package, also when the server runs in another folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "go-mcp-"));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const [loop] = (await read("gameoptimizer://guide/loop")).result.contents;
    assert.equal(loop.uri, "gameoptimizer://guide/loop");
    assert.equal(loop.mimeType, "text/markdown");
    const agents = pkg("AGENTS.md");
    const start = agents.indexOf("## Using the optimizer on a Godot project");
    const end = agents.indexOf("\n## ", start + 1);
    assert.ok(start >= 0 && end > start);
    assert.equal(loop.text, agents.slice(start, end).trim() + "\n");
    assert.match(loop.text, /optimizer_audit/);
    assert.doesNotMatch(loop.text, /Working on this repository|npm test/);
    assert.equal((await read("gameoptimizer://guide/skill")).result.contents[0].text, pkg("skills/gameoptimizer/SKILL.md"));
    assert.equal((await read("gameoptimizer://runtime/api")).result.contents[0].text, pkg("runtime/addons/gameoptimizer/README.md"));
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every explain topic reads as a document with its title, text, finding ids and check", async () => {
  for (const [topic, e] of Object.entries(EXPLAIN)) {
    const uri = explainUri(topic);
    const { contents } = (await read(uri)).result;
    assert.equal(contents.length, 1);
    assert.equal(contents[0].uri, uri);
    assert.equal(contents[0].mimeType, "text/markdown");
    const text = contents[0].text;
    assert.ok(text.startsWith(`# ${e.title}\n`), topic);
    assert.ok(text.includes(e.text), `${topic}: text`);
    if (e.findings?.length) assert.match(text, /^Finding ids: /m, topic);
    for (const f of e.findings ?? []) assert.ok(text.includes(f), `${topic} lists ${f}`);
    if (e.check) assert.ok(text.includes(`Check: ${e.check}`), `${topic}: check`);
  }
});

test("the explain template is listed and takes a topic or a finding id", async () => {
  const templates = (await rpc("resources/templates/list")).result.resourceTemplates;
  assert.equal(templates.length, 1);
  assert.equal(templates[0].uriTemplate, "gameoptimizer://explain/{topic}");
  assert.equal(templates[0].mimeType, "text/markdown");
  assert.ok(templates[0].name && templates[0].description);
  const heading = async (uri) => (await read(uri)).result?.contents[0].text.split("\n")[0];
  assert.equal(await heading("gameoptimizer://explain/STREAMING"), `# ${EXPLAIN.streaming.title}`);
  // A finding id resolves to the first topic that lists it, whether the client escaped the "/" (RFC 6570) or not.
  for (const e of Object.values(EXPLAIN)) {
    for (const f of e.findings ?? []) {
      const owner = Object.values(EXPLAIN).find((x) => x.findings?.includes(f));
      const id = f.endsWith("/") ? `${f}some-rule` : f;
      const want = f.endsWith("/") ? Object.values(EXPLAIN).find((x) => x.findings?.some((g) => g.endsWith("/") && id.startsWith(g))) : owner;
      assert.equal(await heading(explainUri(id)), `# ${want.title}`, id);
      assert.equal(await heading(`gameoptimizer://explain/${id}`), `# ${want.title}`, id);
    }
  }
  // An exact id beats a prefix entry: script/mesh-node-per-object is instancing, not the general script/ topic.
  assert.equal(await heading(explainUri("script/mesh-node-per-object")), `# ${EXPLAIN.instancing.title}`);
  assert.equal(await heading(explainUri("script/print-every-frame")), `# ${EXPLAIN.scripts.title}`);
});

test("resources/read: an unknown uri is -32002 with the uri, a missing uri -32602", async () => {
  const unknown = ["gameoptimizer://explain/nope", "gameoptimizer://explain/", "gameoptimizer://explain/constructor", "gameoptimizer://explain/__proto__", "gameoptimizer://explain/%E0%A4%A", "gameoptimizer://explain/world/", "gameoptimizer://guide/nope", "gameoptimizer://guide/loop/../skill", "file:///etc/passwd", "AGENTS.md"];
  for (const uri of unknown) {
    const r = await read(uri);
    assert.equal(r.error?.code, -32002, uri);
    assert.deepEqual(r.error.data, { uri });
  }
  for (const params of [{}, { uri: 5 }, { uri: "" }, undefined]) assert.equal((await rpc("resources/read", params)).error.code, -32602, JSON.stringify(params));
});

test("prompts/list: the five prompts, each with a required project argument", async () => {
  const list = (await rpc("prompts/list")).result.prompts;
  assert.deepEqual(list.map((p) => p.name), ["optimize", "fix-stutter", "reduce-vram", "optimize-for-mobile", "ci-budget"]);
  for (const p of list) {
    assert.ok(p.title && p.description.length > 40, p.name);
    assert.deepEqual(p.arguments.filter((a) => a.required).map((a) => a.name), ["project"], p.name);
    for (const a of p.arguments) assert.ok(a.description, `${p.name}.${a.name}`);
    assert.equal(p.text, undefined, "the renderer stays on the server");
  }
  assert.deepEqual(list.find((p) => p.name === "optimize").arguments.map((a) => a.name), ["project", "target"]);
  assert.deepEqual(list.find((p) => p.name === "fix-stutter").arguments.map((a) => a.name), ["project", "scene"]);
});

test("prompts/get: one user message per prompt, whose tool calls fit the tools' schemas", async () => {
  const project = 'C:\\Games\\My "Open" World';
  const optional = { optimize: { target: "mobile" }, "fix-stutter": { scene: "world/world.tscn" } };
  for (const p of PROMPTS) {
    const res = (await prompt(p.name, { project, ...optional[p.name] })).result;
    assert.equal(res.description, p.description);
    assert.equal(res.messages.length, 1);
    assert.equal(res.messages[0].role, "user");
    assert.equal(res.messages[0].content.type, "text");
    const list = calls(res.messages[0].content.text);
    assert.ok(list.length >= 4, `${p.name} spells out its tool calls`);
    assert.ok(list.some((c) => c.args.project === project), `${p.name} uses the project`);
    for (const { tool, args } of list) {
      const def = toolByName.get(tool);
      assert.ok(def, `${p.name}: ${tool} is a tool`);
      const props = def.inputSchema.properties;
      for (const [k, v] of Object.entries(args)) {
        assert.ok(k in props, `${p.name}: ${tool} takes ${k}`);
        if (typeof props[k].type === "string") assert.equal(typeof v, props[k].type, `${p.name}: ${tool}.${k}`);
      }
      for (const req of def.inputSchema.required ?? []) assert.ok(req in args, `${p.name}: ${tool} gets ${req}`);
      assert.doesNotThrow(() => validateEnumArgs(def, args), `${p.name}: ${tool} ${JSON.stringify(args)}`);
      if ("project" in args) assert.equal(args.project, project);
    }
  }
});

test("prompts/get: optional arguments reach the calls only when given", async () => {
  const withTarget = textOf(await prompt("optimize", { project: "game", target: "mobile" }));
  assert.ok(calls(withTarget).some((c) => c.tool === "optimizer_audit" && c.args.target === "mobile"));
  assert.match(withTarget, /"target": "mobile" to the settings fix/);
  const plain = textOf(await prompt("optimize", { project: "game" }));
  assert.ok(!calls(plain).some((c) => "target" in c.args));
  assert.equal(textOf(await prompt("optimize", { project: " game ", target: "" })), plain, "blank optional and padded values");
  const scene = calls(textOf(await prompt("fix-stutter", { project: "game", scene: "world/world.tscn" })));
  const benches = scene.filter((c) => c.tool === "optimizer_bench");
  assert.ok(benches.length >= 2 && benches.every((c) => c.args.scene === "world/world.tscn" && c.args.mode === "fly"));
  assert.ok(!calls(textOf(await prompt("fix-stutter", { project: "game" }))).some((c) => "scene" in c.args));
});

test("each prompt makes the calls its task needs", async () => {
  const of = async (name) => {
    const text = textOf(await prompt(name, { project: "game" }));
    const list = calls(text);
    const has = (tool, args = {}) => list.some((c) => c.tool === tool && Object.entries(args).every(([k, v]) => JSON.stringify(c.args[k]) === JSON.stringify(v)));
    return { text, has };
  };
  const opt = await of("optimize");
  for (const [tool, args] of [["optimizer_audit"], ["optimizer_bench", { label: "baseline" }], ["optimizer_fix", { dry_run: true }], ["optimizer_compare"], ["optimizer_undo"], ["optimizer_explain"], ["optimizer_census"]]) assert.ok(opt.has(tool, args), `optimize: ${tool}`);
  const stutter = await of("fix-stutter");
  assert.ok(stutter.has("optimizer_bench", { mode: "fly", label: "fly-baseline" }) && stutter.has("optimizer_census") && stutter.has("optimizer_audit"));
  assert.ok(stutter.has("optimizer_compare", { baseline: "fly-baseline", run: "fly-after" }));
  assert.match(stutter.text, /GOSpawnQueue\.instantiate_async/);
  assert.match(stutter.text, /GOPrewarm\.new\(\)/);
  const vram = await of("reduce-vram");
  assert.ok(vram.has("optimizer_textures") && vram.has("optimizer_fix", { fix: "textures" }) && vram.has("optimizer_bench", { reimport: true }) && vram.has("optimizer_compare", { run: "textures" }));
  const mobile = await of("optimize-for-mobile");
  assert.ok(mobile.has("optimizer_audit", { target: "mobile" }) && mobile.has("optimizer_fix", { fix: "settings", target: "mobile" }));
  assert.ok(mobile.has("optimizer_bench", { renderer: "mobile", tier: "low" }) && mobile.has("optimizer_fix", { fix: "install" }));
  assert.match(mobile.text, /GOQuality\.apply_tier\(GOQuality\.auto_detect\(\)\)/);
  const ci = await of("ci-budget");
  assert.ok(ci.has("optimizer_check", { save_baseline: true }) && ci.has("optimizer_check", { new_only: true }) && ci.has("optimizer_check", { sarif: "gameoptimizer.sarif" }));
});

test("the prompts' calls that need no Godot run as they stand on the demo world", async () => {
  const d = demo({ trees: 60, rocks: 30, houses: 6, lamps: 4, fences: 12, extent: 300, textureSize: 64 });
  const cwd = process.cwd();
  process.chdir(d.dir); // the sarif file is written relative to the current folder
  try {
    const needsGodot = new Set(["optimizer_bench", "optimizer_census", "optimizer_import", "optimizer_compare"]);
    let ran = 0;
    for (const p of PROMPTS) {
      for (const { tool, args } of calls(textOf(await prompt(p.name, { project: d.dir })))) {
        if (needsGodot.has(tool) || Object.values(args).some((v) => typeof v === "string" && v.startsWith("<"))) continue;
        const res = await rpc("tools/call", { name: tool, arguments: args });
        assert.notEqual(res.result.isError, true, `${p.name}: ${tool} ${JSON.stringify(args)}: ${res.result.content[0].text.slice(0, 300)}`);
        ran++;
      }
    }
    assert.ok(ran >= 15, `ran ${ran} calls`);
  } finally {
    process.chdir(cwd);
    d.cleanup();
  }
});

test("ci-budget agrees with optimizer_check: budget names, command line, baseline file", async () => {
  const check = toolByName.get("optimizer_check");
  const props = check.inputSchema.properties;
  for (const k of Object.keys(CI_EXAMPLE)) assert.ok(k in props.budgets.properties, `example budget ${k}`);
  const text = textOf(await prompt("ci-budget", { project: "my game" }));
  for (const k of Object.keys(props.budgets.properties)) assert.ok(text.includes(k), `names budget ${k}`);
  const cli = /`npx -y github:laaielichter\/godotwright-gameoptimizer (\w+) 'my game' ([^`]*)`/.exec(text);
  assert.ok(cli, "a command line with the quoted project");
  assert.equal(cli[1], check.cli.command);
  for (const [, flag] of cli[2].matchAll(/--([a-z-]+)/g)) assert.ok(flag.replace(/-/g, "_") in props, `--${flag}`);
  const file = /gameoptimizer\.baseline\.json/.exec(props.save_baseline.description)?.[0];
  assert.ok(file && text.includes(file), "names the file save_baseline writes");
});

test("the finding ids and explain topics the prompts name exist", async () => {
  const dir = new URL("../src/analyze/", import.meta.url);
  const rules = [...readdirSync(dir).map((f) => readFileSync(new URL(f, dir), "utf8")), pkg("src/audit.mjs"), pkg("src/census.mjs")].join("\n");
  for (const p of PROMPTS) {
    const text = textOf(await prompt(p.name, { project: "game" }));
    for (const [id] of text.matchAll(/(?<![\w/.])(?:script|textures|world|settings|live|runtime|models)\/[a-z0-9-]*[a-z0-9](?![\w-])/g)) assert.ok(rules.includes(`"${id}"`), `${p.name}: ${id}`);
    for (const c of calls(text).filter((c) => c.tool === "optimizer_explain" && !c.args.topic.startsWith("<"))) assert.ok(Object.hasOwn(EXPLAIN, c.args.topic), `${p.name}: topic ${c.args.topic}`);
  }
});

test("prompts/get refuses a missing, unknown or invalid argument with -32602", async () => {
  for (const p of PROMPTS) {
    const r = await prompt(p.name, {});
    assert.equal(r.error.code, -32602, p.name);
    assert.match(r.error.message, /Missing required argument "project"/);
    assert.deepEqual(r.error.data, { argument: "project" });
    assert.equal((await prompt(p.name, { project: "   " })).error.code, -32602, "blank");
  }
  assert.equal((await rpc("prompts/get", { name: "optimize" })).error.code, -32602, "no arguments at all");
  const unknown = await prompt("nope", { project: "game" });
  assert.equal(unknown.error.code, -32602);
  assert.ok(unknown.error.data.prompts.includes("optimize"));
  for (const args of [{ project: "game", target: "console" }, { project: "game", tagret: "mobile" }, { project: 5 }, "game", ["game"]]) {
    assert.equal((await prompt("optimize", args)).error?.code, -32602, JSON.stringify(args));
  }
  assert.match((await prompt("optimize", { project: "game", target: "console" })).error.message, /desktop, mobile, web, steamdeck, vr/);
});

test("completion/complete offers explain topics and targets", async () => {
  const complete = async (ref, name, value) => (await rpc("completion/complete", { ref, argument: { name, value } })).result?.completion;
  const template = { type: "ref/resource", uri: "gameoptimizer://explain/{topic}" };
  const sha = await complete(template, "topic", "sha");
  assert.ok(sha.values.includes("shader-stutter") && sha.values.includes("shadows"));
  assert.ok(sha.values.every((v) => v.includes("sha")));
  assert.equal((await complete(template, "topic", "")).total, Object.keys(EXPLAIN).length);
  assert.deepEqual((await complete({ type: "ref/prompt", name: "optimize" }, "target", "mo")).values, ["mobile"]);
  assert.deepEqual((await complete({ type: "ref/prompt", name: "optimize" }, "project", "/x")).values, []);
  assert.equal((await rpc("completion/complete", { ref: { type: "ref/prompt", name: "nope" }, argument: { name: "target", value: "" } })).error.code, -32602);
  assert.equal((await rpc("completion/complete", {})).error.code, -32602);
});

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CORE = {
  optimizer_audit: RO,
  optimizer_costmap: RO,
  // census imports the project (Godot writes its import cache and .uid files), so it is not read-only.
  optimizer_census: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  optimizer_textures: RO,
  optimizer_compare: RO,
  optimizer_explain: RO,
  optimizer_fix: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  optimizer_undo: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  optimizer_bench: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  optimizer_import: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  optimizer_demo: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};

test("tools/list: every tool has annotations, and the core tools say what they touch", async (t) => {
  const tools = (await rpc("tools/list")).result.tools;
  assert.equal(tools.length, TOOLS.length);
  for (const name of Object.keys(CORE)) assert.deepEqual(tools.find((x) => x.name === name)?.annotations, CORE[name], name);
  for (const tool of tools) {
    assert.equal(typeof tool.annotations, "object", `${tool.name} has annotations`);
    for (const [k, v] of Object.entries(tool.annotations)) if (k.endsWith("Hint")) assert.equal(typeof v, "boolean", `${tool.name}.${k}`);
    // The tools beyond the core belong to their own modules; say which still leave a hint to its default.
    const missing = ["readOnlyHint", "openWorldHint"].filter((k) => tool.annotations[k] === undefined);
    if (!CORE[tool.name] && missing.length) t.diagnostic(`${tool.name} has no ${missing.join(", ")}`);
  }
});

test("over stdio: answers, errors and a bad request leave the server running", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  output.on("data", (d) => (out += d));
  const done = serve(input, output);
  const send = (msg) => input.write(JSON.stringify(msg) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "optimize" } });
  send({ jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "gameoptimizer://explain/nope" } });
  send({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "gameoptimizer://guide/loop" } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  input.end();
  await done;
  const replies = out.trim().split("\n").map((l) => JSON.parse(l)).sort((a, b) => a.id - b.id);
  assert.deepEqual(replies.map((r) => r.id), [1, 2, 3]);
  assert.equal(replies[0].error.code, -32602);
  assert.equal(replies[1].error.code, -32002);
  assert.match(replies[2].result.contents[0].text, /optimizer_audit/);
});
