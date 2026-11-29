// The MCP protocol layer (notifications, invalid requests, batches, version negotiation), the argument checks the CLI
// and the MCP server share, the plan's ready calls, the default scene, failed preconditions and the demo writer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { demo, call, read, snapshot } from "./helpers.mjs";
import { handle, serve, PROTOCOL_VERSIONS } from "../src/mcp.mjs";
import { main as cliMain } from "../src/cli.mjs";
import { TOOLS, toolByName, validateArgs } from "../src/tools.mjs";
import { audit, fixCommand } from "../src/audit.mjs";
import { Project } from "../src/project.mjs";
import { journalEntries } from "../src/journal.mjs";
import { encodePng } from "../src/png.mjs";

let next = 1000;
const rpc = (method, params) => handle({ jsonrpc: "2.0", id: ++next, method, ...(params === undefined ? {} : { params }) });
const tool = (name, args) => rpc("tools/call", { name, arguments: args });
const text = (res) => res.result.content[0].text;

/** Runs the CLI and returns its exit code and what it printed. */
async function cli(argv) {
  let out = "";
  let err = "";
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = (c) => ((out += String(c)), true);
  process.stderr.write = (c) => ((err += String(c)), true);
  try {
    return { code: await cliMain(argv), out, err };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

/** The words of a command line as a POSIX shell splits them (double-quoted words as JSON strings). */
const words = (line) => [...line.matchAll(/"(?:[^"\\]|\\.)*"|\S+/g)].map((m) => (m[0].startsWith('"') ? JSON.parse(m[0]) : m[0]));

/** A project in a temp dir: project.godot with `main` as main scene (none when null), and `files`. */
function project(files, main = "res://main.tscn") {
  const dir = mkdtempSync(join(tmpdir(), "go-proto-"));
  writeFileSync(join(dir, "project.godot"), `config_version=5\n\n[application]\n\nconfig/name="T"\n${main ? `run/main_scene="${main}"\n` : ""}config/features=PackedStringArray("4.7", "Forward Plus")\n`);
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A 3D scene of `n` box meshes in a row. */
const boxes = (n) => ["[gd_scene format=3]", "", '[sub_resource type="BoxMesh" id="m"]', "", '[node name="Main" type="Node3D"]', "", ...Array.from({ length: n }, (_, i) => `[node name="Box${i}" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${i * 3}, 0, 0)\nmesh = SubResource("m")\n`)].join("\n");
const scene2d = '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n';

// ---- the protocol ------------------------------------------------------------------------------------------------

test("stdio: null, a number and a string get -32600 with id null, and the server keeps answering", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  output.on("data", (d) => (out += d));
  const done = serve(input, output);
  input.write('null\n42\n"str"\ntrue\n');
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }) + "\n");
  input.end();
  await done;
  const replies = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(replies.length, 5);
  for (const r of replies.slice(0, 4)) assert.deepEqual([r.id, r.error?.code], [null, -32600]);
  assert.deepEqual(replies[4], { jsonrpc: "2.0", id: 7, result: {} });
});

test("notifications are never answered and run nothing, not even a tools/call", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "go-proto-")), "never");
  try {
    for (const method of ["ping", "tools/list", "initialize", "resources/list", "prompts/list", "notifications/initialized", "notifications/cancelled", "no/such/method"]) {
      assert.equal(await handle({ jsonrpc: "2.0", method }), null, method);
    }
    assert.equal(await handle({ jsonrpc: "2.0", method: "tools/call", params: { name: "optimizer_demo", arguments: { dir, trees: 1, rocks: 1, houses: 1, lamps: 1, fences: 1, texture_size: 8 } } }), null);
    assert.equal(existsSync(dir), false, "a notification-shaped tools/call wrote nothing");
    // Over stdio: nothing at all comes back for them.
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (d) => (out += d));
    const done = serve(input, output);
    input.end('{"jsonrpc":"2.0","method":"ping"}\n{"jsonrpc":"2.0","method":"tools/list"}\n');
    await done;
    assert.equal(out, "");
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("a batch array, a request without a method and a bad id get -32600; a response from the client gets nothing", async () => {
  const batch = await handle([{ jsonrpc: "2.0", id: 5, method: "ping" }]);
  assert.deepEqual([batch.id, batch.error.code], [null, -32600]);
  assert.match(batch.error.message, /batch/i);
  assert.equal((await handle([])).error.code, -32600);
  const noMethod = await handle({ jsonrpc: "2.0", id: 3 });
  assert.deepEqual([noMethod.id, noMethod.error.code], [3, -32600]);
  assert.deepEqual([(await handle({ jsonrpc: "2.0", id: 4, method: 12 })).error.code], [-32600]);
  for (const id of [null, {}, [1], true]) {
    const r = await handle({ jsonrpc: "2.0", id, method: "ping" });
    assert.deepEqual([r.id, r.error.code], [null, -32600], JSON.stringify(id));
  }
  assert.equal(await handle({ jsonrpc: "2.0", id: 9, result: {} }), null);
  assert.equal(await handle({ jsonrpc: "2.0", id: 9, error: { code: 1, message: "x" } }), null);
  // An unknown method of a real request is still -32601, a string id works.
  assert.equal((await handle({ jsonrpc: "2.0", id: "a", method: "nope" })).error.code, -32601);
  assert.deepEqual(await handle({ jsonrpc: "2.0", id: "a", method: "ping" }), { jsonrpc: "2.0", id: "a", result: {} });
});

test("initialize: a version the server speaks is echoed, any other value gets the newest", async () => {
  assert.equal(PROTOCOL_VERSIONS[0], "2025-06-18");
  for (const v of PROTOCOL_VERSIONS) assert.equal((await rpc("initialize", { protocolVersion: v, capabilities: {} })).result.protocolVersion, v);
  // 2025-03-26 is spoken too (batches are answered on such a connection: test/rfix-surface.test.mjs).
  for (const v of ["1999-01-01", 42, null, undefined, { v: 1 }]) {
    assert.equal((await rpc("initialize", { protocolVersion: v })).result.protocolVersion, "2025-06-18", JSON.stringify(v));
  }
  assert.equal((await rpc("initialize")).result.protocolVersion, "2025-06-18", "no params");
});

// ---- argument types ----------------------------------------------------------------------------------------------

test("tools/call: a string for a number is an error naming the input, and partition writes no manifest", async () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "install" });
    const bad = await tool("optimizer_fix", { project: d.dir, fix: "partition", load_radius: "200" });
    assert.equal(bad.result.isError, true);
    assert.match(text(bad), /^--load-radius must be a number, got "200"\./);
    assert.equal(existsSync(join(d.dir, "world/world_chunks")), false);
    assert.deepEqual(journalEntries(new Project(d.dir)).map((e) => e.fix), ["install"]);
    // The number works, and the unload radius is a number past it.
    const ok = await tool("optimizer_fix", { project: d.dir, fix: "partition", load_radius: 200 });
    assert.notEqual(ok.result.isError, true, text(ok));
    const manifest = readdirSync(join(d.dir, "world/world_chunks")).find((f) => f.endsWith(".gostream.json"));
    const m = JSON.parse(read(d.dir, `world/world_chunks/${manifest}`));
    assert.equal(m.load_radius, 200);
    assert.equal(typeof m.unload_radius, "number");
    assert.ok(m.unload_radius > 200 && m.unload_radius < 400, String(m.unload_radius));
  } finally {
    d.cleanup();
  }
});

test("tools/call: every schema type is checked before the handler runs, null counts as left out", async () => {
  const d = demo();
  try {
    const before = snapshot(d.dir);
    const cases = [
      ["optimizer_audit", { cell_size: "8" }, /^--cell-size must be a number, got "8"\./],
      ["optimizer_fix", { fix: "textures", size_limit: "64" }, /^--size-limit must be a number, got "64"\./],
      ["optimizer_fix", { fix: "partition", nodes: "Forest" }, /^--nodes must be an array of strings, got "Forest"\./],
      ["optimizer_fix", { fix: "partition", nodes: ["Forest", 3] }, /^--nodes must be an array of strings/],
      ["optimizer_fix", { fix: "lights", paraboloid: "true" }, /^--paraboloid must be true or false, got "true"\./],
      ["optimizer_fix", { fix: "settings", dry_run: 1 }, /^--dry-run must be true or false, got 1\./],
      ["optimizer_fix", { fix: "ranges", scene: 7 }, /^--scene must be a string, got 7\./],
      // undo checks its id itself (#22): a string id is refused with undo's own message, never undone.
      ["optimizer_undo", { id: "1" }, /^Invalid undo ID "1"\. Expected a positive integer\./],
      ["optimizer_audit", { min_severity: "bogus" }, /^--min-severity must be one of high, medium, low, info, got "bogus"/],
      ["optimizer_explain", { topic: ["streaming"] }, /^--topic must be a string/],
    ];
    for (const [name, args, re] of cases) {
      const r = await tool(name, { project: d.dir, ...args });
      assert.equal(r.result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(text(r), re);
    }
    assert.match(text(await tool("optimizer_fix", "x")), /arguments of optimizer_fix must be an object/);
    assert.deepEqual(snapshot(d.dir), before, "nothing was written");
    assert.equal(readdirSync(d.dir).includes(".gameoptimizer"), false);
    // null is the same as leaving the input out.
    const r = await tool("optimizer_audit", { project: d.dir, min_severity: null, cell_size: null, detail: null });
    assert.notEqual(r.result.isError, true, text(r));
    assert.match(text(await tool("optimizer_fix", { project: d.dir, fix: null })), /Missing required input "fix"/);
    assert.deepEqual(validateArgs(toolByName.get("optimizer_audit"), { project: d.dir, cell_size: null }), { project: d.dir });
  } finally {
    d.cleanup();
  }
});

test("CLI: a value that is not of the option's type is exit 2 with the option and the value", async () => {
  const d = demo();
  try {
    for (const [argv, re] of [
      [["fix", "partition", d.dir, "--load-radius", "2x0"], /^error: --load-radius must be a number, got "2x0"\./],
      [["costmap", d.dir, "--cell-size", "abc"], /^error: --cell-size must be a number, got "abc"\./],
      [["fix", "ranges", d.dir, "--pixels", ""], /^error: --pixels must be a number, got ""\./],
      [["fix", "lights", d.dir, "--paraboloid=yes"], /^error: --paraboloid must be true or false, got "yes"\./],
      [["undo", d.dir, "--id", "one"], /^error: --id must be a whole number \(a journal entry\), got "one"\./],
    ]) {
      const r = await cli(argv);
      assert.equal(r.code, 2, argv.join(" "));
      assert.match(r.err, re);
    }
    // --name=false is false, as --no-name is.
    const r = await cli(["fix", "ranges", d.dir, "--dry-run=false", "--shadows=false", "--json", "--dry-run"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).dry_run, true);
    assert.equal(existsSync(join(d.dir, ".gameoptimizer")), false);
  } finally {
    d.cleanup();
  }
});

// ---- the plan ----------------------------------------------------------------------------------------------------

test("plan: every step carries the project, and its cli line is the same call as its args", async () => {
  const d = demo();
  try {
    const r = audit(d.dir);
    assert.ok(r.plan.steps.length >= 6);
    for (const s of r.plan.steps) {
      assert.equal(s.args.project, r.project.root, s.cli);
      assert.equal(s.cli, fixCommand(s.args));
      const argv = words(s.cli);
      assert.deepEqual(argv.slice(0, 2), ["gameoptimizer", "fix"]);
      // The command line and the tool call do the same thing (a dry run of each).
      const viaCli = await cli([...argv.slice(1), "--dry-run", "--json"]);
      let viaTool;
      try {
        viaTool = { code: 0, result: call(s.tool, { ...s.args, dry_run: true }) };
      } catch (e) {
        viaTool = { code: 2, message: e.message };
      }
      assert.equal(viaCli.code, viaTool.code, `${s.cli}: ${viaCli.err}`);
      if (viaTool.code === 0) assert.deepEqual(JSON.parse(viaCli.out), viaTool.result, s.cli);
      else assert.ok(viaCli.err.includes(viaTool.message), s.cli);
    }
    const lights = r.plan.steps.find((s) => s.args.fix === "lights");
    assert.ok(lights.settles.includes("world/many-cube-shadow-omnis"));
    assert.equal(lights.args.paraboloid, true);
    assert.match(lights.cli, / --paraboloid( |$)/);
    assert.equal(lights.risk, "visual", "dual-paraboloid shadows change the picture");
    assert.equal(r.plan.steps.find((s) => s.args.fix === "ranges").risk, "visual-safe");
    assert.equal(r.plan.steps.find((s) => s.args.fix === "install").risk, "safe");
    // Running the printed line, from any folder, settles what the step says it settles.
    const run = await cli(words(lights.cli).slice(1));
    assert.equal(run.code, 0, run.err);
    const after = audit(d.dir).findings.map((f) => f.id);
    for (const id of lights.settles) assert.ok(!after.includes(id), id);
  } finally {
    d.cleanup();
  }
});

test("plan: a size cap merged into the textures step raises its risk; odd paths are quoted", () => {
  const dir = mkdtempSync(join(tmpdir(), "go proto '"));
  try {
    writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\n\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n');
    writeFileSync(join(dir, "main.tscn"), boxes(1));
    writeFileSync(join(dir, "big.png"), encodePng(8192, 4, Buffer.alloc(8192 * 4 * 4, 120)));
    writeFileSync(join(dir, "big.png.import"), '[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\ncompress/mode=2\nmipmaps/generate=true\nprocess/size_limit=0\n');
    writeFileSync(join(dir, "rock.tres"), '[gd_resource type="StandardMaterial3D" format=3]\n\n[ext_resource type="Texture2D" path="res://big.png" id="1"]\n\n[resource]\nalbedo_texture = ExtResource("1")\n');
    const step = audit(dir).plan.steps.find((s) => s.args.fix === "textures");
    assert.ok(step.settles.includes("textures/oversized"));
    assert.equal(step.risk, "visual, reimport");
    assert.deepEqual(words(step.cli).slice(1), ["fix", "textures", dir, "--size-limit", "4096"]);
    assert.equal(fixCommand({ fix: "partition", project: "/p", far: false, nodes: ["A", "B/C"] }), "gameoptimizer fix partition /p --no-far --nodes A,B/C");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the default scene -------------------------------------------------------------------------------------------

test("default scene: the main scene when it is 3D, even when another scene is heavier", async () => {
  const p = project({ "level.tscn": boxes(20), "sandbox.tscn": boxes(60) }, "res://level.tscn");
  const menu = project({ "menu.tscn": scene2d, "level.tscn": boxes(20), "sandbox.tscn": boxes(60) }, "res://menu.tscn");
  try {
    assert.equal(call("optimizer_costmap", { project: p.dir }).scene, "level.tscn");
    assert.equal(call("optimizer_fix", { project: p.dir, fix: "ranges", dry_run: true }).scene, "level.tscn");
    assert.equal(call("optimizer_fix", { project: p.dir, fix: "lights", dry_run: true }).scene, "level.tscn");
    // A main scene without 3D content (a menu): the heaviest world scene, as before.
    assert.equal(call("optimizer_costmap", { project: menu.dir }).scene, "sandbox.tscn");
    // An explicit scene still wins.
    assert.equal(call("optimizer_costmap", { project: p.dir, scene: "sandbox.tscn" }).scene, "sandbox.tscn");
  } finally {
    p.cleanup();
    menu.cleanup();
  }
});

test("default scene after partition: the main scene, never a chunk or stand-in scene", () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "install" });
    const part = call("optimizer_fix", { project: d.dir, fix: "partition" });
    assert.ok(part.result.partitioned > 0);
    assert.equal(call("optimizer_costmap", { project: d.dir }).scene, "world/world.tscn");
    for (const fix of ["ranges", "lights", "instancing"]) assert.equal(call("optimizer_fix", { project: d.dir, fix, dry_run: true }).scene, "world/world.tscn", fix);
    // Without a main scene the fallback still leaves out what the partition fix wrote.
    const godot = read(d.dir, "project.godot");
    writeFileSync(join(d.dir, "project.godot"), godot.replace(/^run\/main_scene=.*\n/m, ""));
    const scene = call("optimizer_costmap", { project: d.dir }).scene;
    assert.doesNotMatch(scene, /world_chunks|_standin/);
  } finally {
    d.cleanup();
  }
});

// ---- failed preconditions ----------------------------------------------------------------------------------------

test("fix partition without the runtime kit is an error: exit 2, isError over MCP, nothing written", async () => {
  const d = demo();
  try {
    const before = snapshot(d.dir);
    const r = await cli(["fix", "partition", d.dir]);
    assert.equal(r.code, 2);
    assert.match(r.err, /^error: The runtime kit is not installed/);
    assert.equal(r.out, "");
    const dry = await cli(["fix", "partition", d.dir, "--dry-run"]);
    assert.equal(dry.code, 2);
    const m = await tool("optimizer_fix", { project: d.dir, fix: "partition" });
    assert.equal(m.result.isError, true);
    assert.match(text(m), /runtime kit is not installed[\s\S]*Nothing was written/);
    assert.deepEqual(snapshot(d.dir), before);
    assert.deepEqual(journalEntries(new Project(d.dir)), []);
  } finally {
    d.cleanup();
  }
});

test("fix: a second run says there is nothing to change, and the undo call names the project", () => {
  const d = demo();
  try {
    const first = call("optimizer_fix", { project: d.dir, fix: "settings" });
    assert.match(first.next, /^Measure/);
    assert.deepEqual(first.undo, { tool: "optimizer_undo", args: { project: new Project(d.dir).root, id: first.journal } });
    const again = call("optimizer_fix", { project: d.dir, fix: "settings" });
    assert.deepEqual([again.files_changed, again.journal], [[], undefined]);
    assert.match(again.next, /^Nothing to change/);
  } finally {
    d.cleanup();
  }
});

// ---- the demo ----------------------------------------------------------------------------------------------------

test("demo over an existing project: exit 2 without a stack trace; force starts from a clean folder", async () => {
  const small = { trees: 300, rocks: 200, houses: 40, lamps: 20, fences: 120, extent: 800, texture_size: 128 };
  const flags = Object.entries(small).flatMap(([k, v]) => [`--${k.replace(/_/g, "-")}`, String(v)]);
  const d = demo();
  const fresh = demo();
  try {
    const r = await cli(["demo", d.dir, ...flags]);
    assert.equal(r.code, 2);
    assert.match(r.err, /^error: .* already holds a Godot project: nothing was written\.\nPass force: true \(on the command line --force\)/);
    assert.doesNotMatch(r.err, /at writeDemoWorld/);
    const m = await tool("optimizer_demo", { dir: d.dir });
    assert.equal(m.result.isError, true);
    assert.doesNotMatch(text(m), /Internal error/);
    // A project with fixes applied (kit, chunks, journal), then the demo again with force.
    call("optimizer_fix", { project: d.dir, fix: "install" });
    call("optimizer_fix", { project: d.dir, fix: "partition" });
    call("optimizer_fix", { project: d.dir, fix: "settings" });
    assert.ok(existsSync(join(d.dir, "world/world_chunks")));
    const forced = await cli(["demo", d.dir, ...flags, "--force"]);
    assert.equal(forced.code, 0, forced.err);
    assert.deepEqual(journalEntries(new Project(d.dir)), []);
    for (const gone of [".gameoptimizer", "addons", "world/world_chunks"]) assert.equal(existsSync(join(d.dir, gone)), false, gone);
    assert.deepEqual(snapshot(d.dir), snapshot(fresh.dir), "the same files as a fresh demo");
    assert.equal(audit(d.dir).scenes.some((s) => s.scene.includes("world_chunks")), false);
    // Procedural, then a scene world again: the builder script goes.
    call("optimizer_demo", { dir: d.dir, ...small, procedural: true, force: true });
    assert.ok(existsSync(join(d.dir, "world/world_builder.gd")));
    call("optimizer_demo", { dir: d.dir, ...small, force: true });
    assert.deepEqual(snapshot(d.dir), snapshot(fresh.dir));
  } finally {
    d.cleanup();
    fresh.cleanup();
  }
});

test("demo force never removes files outside the folder a journal names", () => {
  const d = demo();
  const outside = mkdtempSync(join(tmpdir(), "go-proto-outside-"));
  try {
    writeFileSync(join(outside, "keep.txt"), "mine");
    const entry = join(d.dir, ".gameoptimizer", "journal", "0001-install");
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, "entry.json"), JSON.stringify({ id: 1, fix: "install", changed: [], created: [join(outside, "keep.txt"), "../" + join("..", outside, "keep.txt")], deleted: [], dirs_created: [outside] }));
    call("optimizer_demo", { dir: d.dir, trees: 10, rocks: 10, houses: 2, lamps: 2, fences: 2, extent: 200, texture_size: 8, force: true });
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "mine");
  } finally {
    d.cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

// ---- annotations and undo ----------------------------------------------------------------------------------------

test("annotations: a tool that writes into the project is never read-only (census imports and writes a report)", () => {
  const writes = ["optimizer_census", "optimizer_bench", "optimizer_import", "optimizer_fix", "optimizer_undo", "optimizer_demo"];
  for (const name of writes) assert.equal(toolByName.get(name).annotations.readOnlyHint, false, name);
  assert.deepEqual(toolByName.get("optimizer_census").annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.equal(TOOLS.length, toolByName.size);
});

test("undo: force is an input, passed on to the journal", async () => {
  const d = demo();
  try {
    assert.equal(toolByName.get("optimizer_undo").inputSchema.properties.force?.type, "boolean");
    const fx = call("optimizer_fix", { project: d.dir, fix: "settings" });
    writeFileSync(join(d.dir, "project.godot"), read(d.dir, "project.godot") + "\n; edited by hand\n");
    // The edit makes undo refuse: a failed call with the reason, the entry stays.
    assert.throws(() => call("optimizer_undo", { project: d.dir }), /changed after it: project\.godot\..*pass force: true/s);
    assert.match(text(await tool("optimizer_undo", { project: d.dir, force: "yes" })), /^--force must be true or false/);
    const forced = await cli(["undo", d.dir, "--force", "--json"]);
    assert.equal(forced.code, 0, forced.err);
    assert.equal(JSON.parse(forced.out).undone, fx.journal);
  } finally {
    d.cleanup();
  }
});
