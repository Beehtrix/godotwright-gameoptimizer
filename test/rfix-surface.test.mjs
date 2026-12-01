// Regression tests for the agent surface: undo on the command line and over MCP, the range of fix inputs, MCP
// version negotiation and batches, optimizer_unused folders, and the next call of optimizer_status (the verdict
// decides keep or not, the run after a fix repeats the baseline's settings, the Godot binary is passed on, and a
// baseline under another label is found).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demo, call, snapshot } from "./helpers.mjs";
import { main as cliMain } from "../src/cli.mjs";
import { handle, serve, PROTOCOL_VERSIONS } from "../src/mcp.mjs";
import { toolByName } from "../src/tools.mjs";
import { encodePng } from "../src/png.mjs";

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

let next = 1000;
const tool = (name, args) => handle({ jsonrpc: "2.0", id: ++next, method: "tools/call", params: { name, arguments: args } });
const text = (res) => res.result.content[0].text;
const journal = (dir) => call("optimizer_undo", { project: dir, list: true }).journal.map((e) => `${e.id} ${e.fix}`);

/** Runs fn with the current folder inside `dir` and no GAMEOPTIMIZER_PROJECT, as a user in their project does. */
async function inside(dir, fn) {
  const cwd = process.cwd();
  const saved = process.env.GAMEOPTIMIZER_PROJECT;
  delete process.env.GAMEOPTIMIZER_PROJECT;
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(cwd);
    if (saved !== undefined) process.env.GAMEOPTIMIZER_PROJECT = saved;
  }
}

/** Runs fn with no way to find Godot. */
async function withoutGodot(fn) {
  const keys = ["GODOT", "GODOT_BIN", "GODOT4", "PATH"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const k of keys) if (saved[k] !== undefined) process.env[k] = saved[k];
  }
}

// ---- undo on the command line -------------------------------------------------------------------------------------

test("undo abc, undo 1.5 and undo -1 inside a project are errors and undo nothing (#22, one argument)", async () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "settings" });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    const before = journal(d.dir);
    const files = snapshot(d.dir);
    await inside(d.dir, async () => {
      for (const [arg, shown] of [["abc", "abc"], ["1.5", "1\\.5"], ["-1", "-1"]]) {
        const r = await cli(["undo", arg]);
        assert.equal(r.code, 2, `undo ${arg}`);
        assert.match(r.err, new RegExp(`^error: ID must be a whole number \\(a journal entry\\), got "${shown}"\\.`));
        assert.match(r.err, /Nothing was undone/);
      }
      // A lone positional is the project only when it is a folder; --project makes it the id.
      const withProject = await cli(["undo", "abc", "--project", d.dir]);
      assert.equal(withProject.code, 2);
      assert.match(withProject.err, /got "abc"/);
    });
    assert.deepEqual(journal(d.dir), before, "the journal is unchanged");
    assert.deepEqual(snapshot(d.dir), files, "no file was restored");
    // A folder that exists is still the project (undo <project>), and a whole number is still the id.
    assert.equal((await cli(["undo", d.dir, "--json"])).code, 0);
    assert.deepEqual(journal(d.dir), [before[0]]);
    await inside(d.dir, async () => assert.equal((await cli(["undo", "1"])).code, 0));
    assert.deepEqual(journal(d.dir), []);
  } finally {
    d.cleanup();
  }
});

// ---- a refused undo is a failed call --------------------------------------------------------------------------------

test("a refused undo exits 2 on the CLI and is isError over MCP, with its reason; an empty journal is not an error", async () => {
  const d = demo();
  try {
    const fx = call("optimizer_fix", { project: d.dir, fix: "lights" });
    appendFileSync(join(d.dir, "world/lamp.tscn"), "; edited\n");
    const r = await cli(["undo", String(fx.journal), d.dir]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.err, /^error: A file that entry \d+ \(lights\) wrote changed after it: world\/lamp\.tscn\./);
    assert.match(r.err, /Nothing was undone; the journal still holds the entry\. On the command line: --force\./);
    const m = await tool("optimizer_undo", { project: d.dir });
    assert.equal(m.result.isError, true);
    assert.match(text(m), /wrote changed after it: world\/lamp\.tscn/);
    assert.deepEqual(journal(d.dir), [`${fx.journal} lights`], "the entry stays");
    // `undo 1 && bench` stops on the refusal, and --force still takes it back.
    assert.equal((await cli(["undo", String(fx.journal), d.dir, "--force", "--json"])).code, 0);
    assert.deepEqual(journal(d.dir), []);
    // Nothing left to undo is a success with the message, not a refusal.
    const empty = await cli(["undo", d.dir, "--json"]);
    assert.equal(empty.code, 0);
    assert.deepEqual(JSON.parse(empty.out), { undone: null, message: "Nothing to undo." });
    assert.notEqual((await tool("optimizer_undo", { project: d.dir })).result.isError, true);
  } finally {
    d.cleanup();
  }
});

test("--force does not undo an entry that a later fix changed after it (README: undo those first)", async () => {
  const d = demo();
  try {
    const install = call("optimizer_fix", { project: d.dir, fix: "install" });
    call("optimizer_fix", { project: d.dir, fix: "settings" }); // project.godot again
    const before = journal(d.dir);
    const r = await cli(["undo", String(install.journal), d.dir, "--force"]);
    assert.equal(r.code, 2);
    assert.match(r.err, /changed the same files after entry \d+\. Undo those first\./);
    assert.deepEqual(journal(d.dir), before);
  } finally {
    d.cleanup();
  }
});

// ---- the range of fix inputs --------------------------------------------------------------------------------------

test("fix inputs out of range (pixels 0 or below, a negative radius, size_limit, min_seconds, counts) are errors and write nothing", async () => {
  const d = demo();
  try {
    const before = snapshot(d.dir);
    for (const [argv, re] of [
      [["fix", "ranges", d.dir, "--pixels", "-5"], /^error: --pixels must be a number greater than 0, got -5\./],
      [["fix", "ranges", d.dir, "--pixels", "0"], /^error: --pixels must be a number greater than 0, got 0\./],
      [["fix", "policy", d.dir, "--pixels", "-1"], /^error: --pixels must be a number greater than 0, got -1\./],
      [["fix", "textures", d.dir, "--size-limit", "-1"], /^error: --size-limit must be a number of at least 0, got -1\./],
      [["fix", "audio", d.dir, "--min-seconds", "-2"], /^error: --min-seconds must be a number of at least 0, got -2\./],
      [["fix", "instancing", d.dir, "--min-count", "-3"], /^error: --min-count must be a number of at least 0, got -3\./],
      [["fix", "partition", d.dir, "--load-radius", "0"], /^error: --load-radius must be a number greater than 0, got 0\./],
      [["fix", "partition", d.dir, "--far-radius", "-10"], /^error: --far-radius must be a number greater than 0, got -10\./],
    ]) {
      const r = await cli(argv);
      assert.equal(r.code, 2, argv.join(" "));
      assert.match(r.err, re);
    }
    const m = await tool("optimizer_fix", { project: d.dir, fix: "instancing", pixels: -5 });
    assert.equal(m.result.isError, true);
    assert.match(text(m), /^--pixels must be a number greater than 0, got -5\./);
    // A handler called directly (the library API) checks it too.
    assert.throws(() => call("optimizer_fix", { project: d.dir, fix: "ranges", pixels: -5 }), /--pixels must be a number greater than 0/);
    assert.deepEqual(snapshot(d.dir), before, "nothing was written");
    assert.equal(existsSync(join(d.dir, ".gameoptimizer")), false, "no journal entry");
    // The schema says so too, for clients that check before they call.
    const props = toolByName.get("optimizer_fix").inputSchema.properties;
    assert.deepEqual([props.pixels.exclusiveMinimum, props.load_radius.exclusiveMinimum, props.size_limit.minimum, props.min_seconds.minimum], [0, 0, 0, 0]);
    // Values inside the range still work: a small pixels value and size_limit 0 (no cap).
    const ok = call("optimizer_fix", { project: d.dir, fix: "ranges", pixels: 0.5, dry_run: true });
    assert.ok(ok.result.ranges_set > 0);
    assert.equal((await cli(["fix", "textures", d.dir, "--size-limit", "0", "--dry-run", "--json"])).code, 0);
  } finally {
    d.cleanup();
  }
});

test("textures --limit must be a whole number of at least 1 (-1 no longer drops the smallest texture, 2.5 is not cut to 2)", async () => {
  const d = demo();
  try {
    const all = await cli(["textures", "--json", d.dir]);
    assert.equal(all.code, 0);
    const total = JSON.parse(all.out).largest.length;
    assert.ok(total > 2, "the demo world has several textures");
    for (const [limit, re] of [
      ["-1", /^error: --limit must be a whole number of at least 1, got -1\./],
      ["-3", /^error: --limit must be a whole number of at least 1, got -3\./],
      ["0", /^error: --limit must be a whole number of at least 1, got 0\./],
      ["2.5", /^error: --limit must be a whole number, got 2\.5\./],
    ]) {
      const r = await cli(["textures", "--limit", limit, "--json", d.dir]);
      assert.equal(r.code, 2, `--limit ${limit}`);
      assert.match(r.err, re);
      assert.equal(r.out, "", `--limit ${limit} prints no report`);
    }
    for (const [limit, re] of [
      [-1, /^--limit must be a whole number of at least 1, got -1\./],
      [0, /^--limit must be a whole number of at least 1, got 0\./],
      [2.5, /^--limit must be a whole number, got 2\.5\./],
    ]) {
      const m = await tool("optimizer_textures", { project: d.dir, limit });
      assert.equal(m.result.isError, true, `limit ${limit}`);
      assert.match(text(m), re);
    }
    const props = toolByName.get("optimizer_textures").inputSchema.properties;
    assert.deepEqual([props.limit.type, props.limit.minimum], ["integer", 1]);
    // Left out, 1 and 5 work as before.
    const five = await cli(["textures", "--limit", "5", "--json", d.dir]);
    assert.equal(five.code, 0);
    assert.equal(JSON.parse(five.out).largest.length, Math.min(5, total));
    const one = await cli(["textures", "--limit=1", "--json", d.dir]);
    assert.equal(one.code, 0);
    assert.equal(JSON.parse(one.out).largest.length, 1);
    const ok = await tool("optimizer_textures", { project: d.dir, limit: 2 });
    assert.notEqual(ok.result.isError, true);
  } finally {
    d.cleanup();
  }
});

// ---- MCP: 2025-03-26 and its batches ------------------------------------------------------------------------------

/** A server on in-memory streams: send() writes one line and waits for that many reply lines. */
function server() {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  let buf = "";
  let waiters = [];
  output.on("data", (c) => {
    buf += String(c);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
    waiters = waiters.filter((w) => !w());
  });
  const done = serve(input, output);
  const send = (msg, replies = 1) => {
    const want = lines.length + replies;
    input.write((typeof msg === "string" ? msg : JSON.stringify(msg)) + "\n");
    return new Promise((resolve) => {
      const check = () => (lines.length >= want ? (resolve(lines.slice(want - replies, want)), true) : false);
      if (!check()) waiters.push(check);
    });
  };
  return { send, lines, close: async () => (input.end(), await done) };
}

test("initialize: 2025-03-26 is answered with 2025-03-26 (TypeScript SDK 1.12 and older accept nothing newer)", async () => {
  assert.deepEqual(PROTOCOL_VERSIONS, ["2025-06-18", "2025-03-26", "2024-11-05"]);
  const r = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
  assert.equal(r.result.protocolVersion, "2025-03-26");
  for (const v of ["2025-11-25", "2024-10-07", "nonsense"]) assert.equal((await handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: v } })).result.protocolVersion, "2025-06-18", v);
});

test("batches: answered as JSON-RPC 2.0 says on a 2025-03-26 connection, one Invalid Request on any other", async () => {
  // 2025-03-26 (basic/index): implementations MUST support receiving JSON-RPC batches.
  const s = server();
  try {
    const [init] = await s.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    const [batch] = await s.send([
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: "t", method: "tools/call", params: { name: "optimizer_explain", arguments: { topic: "streaming" } } },
      { jsonrpc: "2.0", id: 3, method: "nope" },
      7,
      { jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2025-03-26" } },
    ]);
    assert.ok(Array.isArray(batch), JSON.stringify(batch));
    assert.deepEqual(batch.map((r) => r.id), [2, "t", 3, null, 4], "one reply per request, in order; the notification gets none");
    assert.deepEqual(batch[0].result, {});
    assert.equal(batch[1].result.structuredContent.topic, "streaming");
    assert.equal(batch[2].error.code, -32601);
    assert.equal(batch[3].error.code, -32600);
    assert.match(batch[4].error.message, /initialize must not be part of a JSON-RPC batch/);
    const [empty] = await s.send([]);
    assert.deepEqual([Array.isArray(empty), empty.error.code], [false, -32600], "an empty batch gets one error");
    // A batch of notifications only gets no reply at all: a ping after it is the next line.
    const [pong] = await s.send(`[{"jsonrpc":"2.0","method":"notifications/initialized"}]\n{"jsonrpc":"2.0","id":9,"method":"ping"}`);
    assert.equal(pong.id, 9);
  } finally {
    await s.close();
  }
  // On a 2025-06-18 connection (and before initialize) a batch is still one Invalid Request error.
  const t = server();
  try {
    await t.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    const [r] = await t.send([{ jsonrpc: "2.0", id: 2, method: "ping" }]);
    assert.equal(Array.isArray(r), false);
    assert.deepEqual([r.id, r.error.code], [null, -32600]);
    assert.match(r.error.message, /batches are not supported/);
  } finally {
    await t.close();
  }
  assert.equal((await handle([{ jsonrpc: "2.0", id: 2, method: "ping" }])).error.code, -32600, "handle without a session");
});

// ---- optimizer_unused folders -----------------------------------------------------------------------------------

test("unused: folder res://, ./, . and the project root mean the whole project; another folder says nothing is unused under it", () => {
  const d = demo();
  try {
    mkdirSync(join(d.dir, "old"));
    const png = readdirSync(join(d.dir, "textures")).find((f) => f.endsWith(".png"));
    copyFileSync(join(d.dir, "textures", png), join(d.dir, "old", "unused_a.png"));
    const all = call("optimizer_unused", { project: d.dir });
    assert.ok(all.unused.files >= 1);
    for (const folder of ["res://", "./", ".", d.dir, "res://old", "old/", "res://old/../old"]) {
      const r = call("optimizer_unused", { project: d.dir, folder });
      assert.ok(r.folders.some((g) => g.list.some((x) => x.file === "old/unused_a.png")), folder);
    }
    const t = toolByName.get("optimizer_unused");
    const none = call("optimizer_unused", { project: d.dir, folder: "res://world" });
    assert.equal(none.folder, "world/");
    assert.equal(none.unused.files, 0);
    assert.match(t.text(none), /^Nothing unused under world\/ \(of the \d+ files an export packs\)\./);
  } finally {
    d.cleanup();
  }
});

// ---- optimizer_status: the next call ------------------------------------------------------------------------------

/** A bench report in the shape the probe writes, saved with a chosen file time. */
function fakeRun(dir, label, { p50 = 10, p99 = 20, hitches = 0, video = 500, shade, secondsAgo = 0, ...extra } = {}) {
  const bench = join(dir, ".gameoptimizer", "bench");
  mkdirSync(bench, { recursive: true });
  const report = {
    version: 2,
    engine: "4.7.2",
    renderer: "forward_plus",
    adapter: "Test GPU",
    resolution: [1920, 1080],
    scene: "res://world/world.tscn",
    mode: "stations",
    frames: 300,
    frame_ms: { p50, p95: p99 * 0.8, p99, max: p99 * 2, mean: p50 },
    hitch_count: hitches,
    hitches: [],
    monitors: { draw_calls: { avg: 1000, max: 1500 }, primitives: { avg: 400000, max: 500000 }, objects: { avg: 900, max: 1000 }, video_mem_mb: { avg: video * 0.9, max: video }, texture_mem_mb: { avg: 200, max: 250 }, nodes: { avg: 3000, max: 3100 }, static_mem_mb: { avg: 100, max: 110 } },
    stations: [],
    label,
    ...extra,
  };
  rmSync(join(bench, label), { recursive: true, force: true });
  if (shade !== undefined) {
    mkdirSync(join(bench, label), { recursive: true });
    writeFileSync(join(bench, label, "station_0.png"), encodePng(16, 16, Buffer.alloc(16 * 16 * 4, shade)));
    report.stations.push({ index: 0, frame_ms: { p50 }, draw_calls: 1000, primitives: 400000, shot: "station_0.png" });
  }
  const file = join(bench, `${label}.json`);
  writeFileSync(file, JSON.stringify(report));
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(file, t, t);
  return file;
}

const status = (args) => withoutGodot(() => call("optimizer_status", args));

test("status: keep only on improvement, picture unchanged; mixed, more hitches, not compared and no change are not a keep", async () => {
  const d = demo();
  try {
    fakeRun(d.dir, "baseline", { p50: 10, p99: 14, shade: 100, secondsAgo: 300 });
    const fx = call("optimizer_fix", { project: d.dir, fix: "lights" });
    const cases = [
      // Faster at p50, slower at p99 (and more hitches): look, then tune or undo.
      [{ p50: 8, p99: 20, hitches: 5, shade: 100 }, "optimizer_compare", /mixed: faster at p50 but slower at p95, p99.*Do not keep lights yet: the hitches are listed in \.gameoptimizer\/bench\/after-lights\.json.*optimizer_undo \{"id": \d+\}/],
      // The same frame times, more hitches.
      [{ p50: 10, p99: 14, hitches: 6, shade: 100 }, "optimizer_compare", /frame times the same, but more hitches \(0 -> 6\).*Do not keep lights yet/],
      // Faster, but the picture was not compared (no screenshots).
      [{ p50: 7, p99: 10 }, "optimizer_compare", /faster, but the picture was not compared.*Only the frame times are judged\. Before keeping lights, check the picture/],
      // No measurable change: undo it, or keep it for a reason the frame times do not show.
      [{ p50: 10, p99: 14, shade: 100 }, "optimizer_undo", /no measurable change\. lights bought nothing the frame times show: undo it/],
      // Improvement, picture unchanged: keep.
      [{ p50: 7, p99: 10, shade: 100 }, "optimizer_audit", /improvement, picture unchanged\. Keep lights and take the next step/],
    ];
    for (const [run, toolName, why] of cases) {
      fakeRun(d.dir, "after-lights", { ...run, secondsAgo: -5 });
      const s = await status({ project: d.dir });
      assert.equal(s.next.tool, toolName, `${JSON.stringify(run)}: ${s.next.why}`);
      assert.match(s.next.why, why);
      if (toolName !== "optimizer_audit") assert.doesNotMatch(s.next.why, /Keep lights/);
      if (toolName === "optimizer_undo") assert.deepEqual(s.next.args, { project: s.project.root, id: fx.journal });
    }
    // No change in frame times, but less video memory: said, so the agent can keep it for that.
    fakeRun(d.dir, "after-lights", { p50: 10, p99: 14, shade: 100, video: 250, secondsAgo: -5 });
    const s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_undo");
    assert.deepEqual(s.last_compare.improved, ["video memory MB (max) 500 -> 250"]);
    assert.match(s.next.why, /Better without the frame times: video memory MB \(max\) 500 -> 250; keep lights only when that is the goal\./);
    assert.equal(s.last_compare.hitches, "same");
  } finally {
    d.cleanup();
  }
});

test("status: the run after a fix repeats the baseline's scene, renderer, resolution, tier and headless; a run measured otherwise is measured again", async () => {
  const d = demo();
  try {
    const setup = { scene: "res://world/house.tscn", renderer: "mobile", tier: "low", resolution: [1280, 720], display: { headless: true } };
    fakeRun(d.dir, "baseline", { ...setup, secondsAgo: 300 });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    let s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_bench");
    assert.deepEqual(s.next.args, { project: s.project.root, label: "after-lights", scene: "world/house.tscn", renderer: "mobile", resolution: "1280x720", tier: "low", headless: true });
    assert.equal(s.next.cli, `gameoptimizer bench ${s.project.root} --label after-lights --scene world/house.tscn --renderer mobile --resolution 1280x720 --tier low --headless`);
    assert.deepEqual(s.next.then, { tool: "optimizer_compare", args: { project: s.project.root, baseline: "baseline", run: "after-lights" } });

    // A run of the main scene with the project's renderer: not comparable, so not judged; measure again, under a
    // new label (the other run stays).
    fakeRun(d.dir, "after-lights", { p50: 5, p99: 8, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_bench");
    assert.deepEqual(s.next.args, { project: s.project.root, label: "after-lights-2", scene: "world/house.tscn", renderer: "mobile", resolution: "1280x720", tier: "low", headless: true });
    assert.deepEqual(s.next.then.args, { project: s.project.root, baseline: "baseline", run: "after-lights-2" });
    assert.match(s.next.why, /after-lights was not measured like baseline \(scene world\/house\.tscn and world\/world\.tscn; renderer mobile and forward_plus; resolution 1280x720 and 1920x1080; the baseline ran headless\): the numbers are not comparable\. Measure again like baseline, then compare before keeping lights\./);
    assert.ok(s.last_compare.warnings.some((w) => /not comparable/.test(w)), "compare's warnings are kept");
    assert.doesNotMatch(s.next.why, /Keep/);
    // That run, measured like the baseline, is judged: the run between that was not alike does not hide the fix.
    fakeRun(d.dir, "after-lights-2", { ...setup, p50: 10, p99: 20, secondsAgo: -10 });
    s = await status({ project: d.dir });
    assert.equal(s.last_compare.run, "after-lights-2");
    assert.equal(s.next.tool, "optimizer_undo", s.next.why);
    assert.match(s.next.why, /^after-lights-2 against baseline: no measurable change.* lights bought nothing/);
    rmSync(join(d.dir, ".gameoptimizer", "bench", "after-lights-2.json"));

    // Measured like the baseline, but on another GPU: not comparable either.
    fakeRun(d.dir, "after-lights", { ...setup, adapter: "Other GPU", p50: 5, p99: 8, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_compare");
    assert.match(s.next.why, /different GPUs/);

    // A tier only counts when both runs had one: install brings GOQuality into a game that had none.
    fakeRun(d.dir, "baseline", { p50: 10, p99: 14, shade: 100, tier: "", secondsAgo: 300 });
    fakeRun(d.dir, "after-lights", { p50: 7, p99: 10, shade: 100, tier: "high", secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_audit", s.next.why);
  } finally {
    d.cleanup();
  }
});

test("status: the Godot binary it was given goes into every bench call it suggests", { skip: process.platform === "win32" }, async () => {
  const d = demo();
  const bin = mkdtempSync(join(tmpdir(), "go-godot-"));
  try {
    const godot = join(bin, "godot-4.4");
    writeFileSync(godot, '#!/bin/sh\necho "4.4.1.stable.official.49a5bc7b6"\n');
    chmodSync(godot, 0o755);
    let s = await withoutGodot(() => call("optimizer_status", { project: d.dir, godot }));
    assert.equal(s.godot.path, godot);
    assert.deepEqual(s.next.args, { project: s.project.root, label: "baseline", godot });
    assert.equal(s.next.cli, `gameoptimizer bench ${s.project.root} --label baseline --godot ${godot}`);
    fakeRun(d.dir, "baseline", { secondsAgo: 300 });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir, godot }));
    assert.equal(s.next.tool, "optimizer_bench");
    assert.equal(s.next.args.godot, godot);
    assert.match(s.next.cli, new RegExp(`--label after-lights --godot ${godot.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`));
    assert.equal(s.next.then.args.godot, undefined, "compare needs no Godot");
    // Without `godot` the call names none (GODOT or PATH finds it then).
    s = await call("optimizer_status", { project: d.dir });
    assert.equal(s.next.args.godot, undefined);
  } finally {
    d.cleanup();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("status: a baseline labelled fly-baseline or mobile-baseline (the MCP prompts' labels) is found; baseline names another", async () => {
  const d = demo();
  try {
    fakeRun(d.dir, "fly-baseline", { mode: "fly", p50: 10, p99: 14, hitches: 8, secondsAgo: 300 });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    let s = await status({ project: d.dir });
    assert.equal(s.baseline, true);
    assert.equal(s.baseline_label, "fly-baseline");
    assert.equal(s.next.tool, "optimizer_bench");
    assert.deepEqual(s.next.args, { project: s.project.root, label: "after-lights", mode: "fly" });
    assert.deepEqual(s.next.then.args, { project: s.project.root, baseline: "fly-baseline", run: "after-lights" });
    fakeRun(d.dir, "fly-after", { mode: "fly", p50: 8, p99: 11, hitches: 2, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.equal(s.last_compare.baseline, "fly-baseline");
    assert.equal(s.last_compare.run, "fly-after");
    // Fly mode takes no screenshots: the frame times are judged, the picture is not.
    assert.equal(s.next.tool, "optimizer_compare");
    assert.deepEqual(s.next.args, { project: s.project.root, baseline: "fly-baseline", run: "fly-after" });
    assert.match(toolByName.get("optimizer_status").text(s), /compare: {2}fly-after against fly-baseline: faster, but the picture was not compared/);
    // An explicit baseline wins; one that does not exist is the run to make.
    s = await status({ project: d.dir, baseline: "fly-after" });
    assert.equal(s.baseline_label, "fly-after");
    s = await status({ project: d.dir, baseline: "other" });
    assert.equal(s.baseline, false);
    assert.equal(s.baseline_label, null);
    // With "baseline" there too, the newest run is judged against the baseline it was measured like (fly-after
    // against fly-baseline); a run like neither against "baseline"; a baseline measured last is the baseline.
    fakeRun(d.dir, "baseline", { secondsAgo: 400 });
    assert.equal((await status({ project: d.dir })).baseline_label, "fly-baseline");
    fakeRun(d.dir, "odd", { renderer: "mobile", secondsAgo: -10 });
    assert.equal((await status({ project: d.dir })).baseline_label, "baseline");
    fakeRun(d.dir, "mobile-baseline", { renderer: "mobile", secondsAgo: -20 });
    s = await status({ project: d.dir });
    assert.equal(s.baseline_label, "mobile-baseline");
    assert.equal(s.next.tool, "optimizer_audit", "a baseline measured last: the next step of the plan");
  } finally {
    d.cleanup();
  }
});
