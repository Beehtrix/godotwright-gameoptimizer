import { test } from "node:test";
import { Project } from "../src/project.mjs";
import { compare } from "../src/bench.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, chmodSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demo, call } from "./helpers.mjs";
import { main as cliMain } from "../src/cli.mjs";
import { handle } from "../src/mcp.mjs";
import { gitignored } from "../src/tools/status.mjs";
import { encodePng } from "../src/png.mjs";

const KIT = "addons/gameoptimizer";

/** A bench report in the shape the probe writes (the fields compare() reads), saved with a chosen file time. */
function fakeRun(dir, label, { p50 = 10, p99 = 20, draws = 1000, video = 500, renderer = "forward_plus", secondsAgo = 0, mode = "stations", shade } = {}) {
  const bench = join(dir, ".gameoptimizer", "bench");
  mkdirSync(bench, { recursive: true });
  const report = {
    version: 1,
    engine: "4.7.2",
    renderer,
    adapter: "Test GPU",
    resolution: [1920, 1080],
    scene: "res://world/world.tscn",
    mode,
    frames: 300,
    frame_ms: { p50, p95: p99 * 0.8, p99, max: p99 * 2, mean: p50 },
    hitch_count: 3,
    hitches: [],
    monitors: { draw_calls: { avg: draws, max: draws * 1.5 }, primitives: { avg: 400000, max: 500000 }, objects: { avg: 900, max: 1000 }, video_mem_mb: { avg: video * 0.9, max: video }, texture_mem_mb: { avg: 200, max: 250 }, nodes: { avg: 3000, max: 3100 }, static_mem_mb: { avg: 100, max: 110 } },
    stations: [],
    label,
  };
  // One station with a screenshot of one flat shade, for the picture comparison.
  if (shade !== undefined) {
    mkdirSync(join(bench, label), { recursive: true });
    writeFileSync(join(bench, label, "station_0.png"), encodePng(16, 16, Buffer.alloc(16 * 16 * 4, shade)));
    report.stations.push({ index: 0, frame_ms: { p50 }, draw_calls: draws, primitives: 400000, shot: "station_0.png" });
  }
  const file = join(bench, `${label}.json`);
  writeFileSync(file, JSON.stringify(report));
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(file, t, t);
  return file;
}

/** Runs fn with no way to find Godot (CI's Godot job sets GODOT). */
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

/** A stand-in Godot binary that only answers --version. */
function fakeGodot(dir, version = "4.4.1.stable.official.49a5bc7b6") {
  const file = join(dir, "fake-godot");
  writeFileSync(file, `#!/bin/sh\necho "${version}"\n`);
  chmodSync(file, 0o755);
  return file;
}

async function capture(argv) {
  let out = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  try {
    const code = await cliMain(argv);
    return { code, out };
  } finally {
    process.stdout.write = orig;
  }
}

test("status: a fresh project has no kit, no journal, no runs, and starts with the audit", async () => {
  const d = demo();
  try {
    const s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.project.name, "Open World Demo");
    assert.equal(s.project.engine, "4.7");
    assert.equal(s.project.renderer, "forward_plus");
    assert.equal(s.project.main_scene, "world/world.tscn");
    assert.equal(s.project.target, "desktop");
    assert.equal(s.godot.path, null);
    assert.match(s.godot.hint, /GODOT/);
    assert.equal(s.kit.installed, false);
    assert.equal(s.kit.up_to_date, false);
    assert.ok(s.kit.missing.includes("go_probe.gd"));
    assert.deepEqual(s.kit.stale, []);
    assert.deepEqual(s.policy, { registered: false });
    assert.deepEqual(s.journal, []);
    assert.deepEqual(s.bench, []);
    assert.equal(s.baseline, false);
    assert.equal(s.gitignored, false);
    assert.equal(s.notes, undefined, "nothing to warn about before any state exists");
    assert.equal(s.next.tool, "optimizer_audit");
    assert.equal(s.next.args.project, s.project.root);
    assert.equal(s.next.cli, `gameoptimizer audit ${s.project.root}`);
  } finally {
    d.cleanup();
  }
});

test("status: the target comes from gameoptimizer.json; a broken file is a note, not a failure", async () => {
  const d = demo();
  try {
    writeFileSync(join(d.dir, "gameoptimizer.json"), JSON.stringify({ target: "mobile" }));
    let s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.project.target, "mobile");
    writeFileSync(join(d.dir, "gameoptimizer.json"), "{ broken");
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.project.target, "desktop");
    assert.ok(s.notes.some((n) => /gameoptimizer\.json/.test(n)));
  } finally {
    d.cleanup();
  }
});

test("status: with Godot found and no baseline, the next call measures the baseline; probe_godot reads the version", { skip: process.platform === "win32" }, async () => {
  const d = demo();
  const bin = mkdtempSync(join(tmpdir(), "go-godot-"));
  try {
    const godot = fakeGodot(bin);
    const s = await call("optimizer_status", { project: d.dir, godot, probe_godot: true });
    assert.equal(s.godot.path, godot);
    assert.equal(s.godot.version, "4.4.1.stable.official.49a5bc7b6");
    assert.ok(s.notes.some((n) => /older than the 4\.7/.test(n)), "a Godot older than the project is pointed out");
    assert.equal(s.next.tool, "optimizer_bench");
    // The binary status was given goes into the bench call, so the call runs where status found Godot.
    assert.deepEqual(s.next.args, { project: s.project.root, label: "baseline", godot });
    assert.equal(s.next.cli, `gameoptimizer bench ${s.project.root} --label baseline --godot ${godot}`);
    // Without the probe the binary is not started.
    const quiet = await call("optimizer_status", { project: d.dir, godot });
    assert.equal(quiet.godot.version, undefined);
    // A binary that answers nothing useful is reported, not trusted.
    const broken = fakeGodot(bin, "hello");
    const b = await call("optimizer_status", { project: d.dir, godot: broken, probe_godot: true });
    assert.equal(b.godot.version, null);
    assert.match(b.godot.error, /no version/);
  } finally {
    d.cleanup();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("status: the kit is up to date after fix install, stale after an edit, and install closes the loop", async () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "install" });
    let s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.deepEqual({ installed: s.kit.installed, up_to_date: s.kit.up_to_date, stale: s.kit.stale, missing: s.kit.missing }, { installed: true, up_to_date: true, stale: [], missing: [] });
    assert.equal(s.kit.autoloads_missing, undefined);
    assert.deepEqual(s.journal.map((e) => [e.id, e.fix]), [[1, "install"]]);
    assert.ok(s.journal[0].time);

    // The tier file is the project's own: tuning it keeps the kit up to date.
    appendFileSync(join(d.dir, KIT, "quality_tiers.json"), "\n");
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.kit.up_to_date, true);

    // One kit file edited, one deleted.
    appendFileSync(join(d.dir, KIT, "go_governor.gd"), "\n# local edit\n");
    rmSync(join(d.dir, KIT, "go_lod.gd"));
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.kit.installed, true);
    assert.equal(s.kit.up_to_date, false);
    assert.deepEqual(s.kit.stale, ["go_governor.gd"]);
    assert.deepEqual(s.kit.missing, ["go_lod.gd"]);
    assert.equal(s.next.tool, "optimizer_fix");
    assert.deepEqual(s.next.args, { project: s.project.root, fix: "install" });
    assert.equal(s.next.cli, `gameoptimizer fix install ${s.project.root}`);
    assert.ok(s.notes.some((n) => /\.gitignore/.test(n)), "state exists and is not ignored");

    call("optimizer_fix", { project: d.dir, fix: "install" });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.kit.up_to_date, true);
    assert.notEqual(s.next.tool, "optimizer_fix");
  } finally {
    d.cleanup();
  }
});

test("status: GOWorldPolicy state", async () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "policy", pixels: 9 });
    let s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.deepEqual(s.policy, { registered: true, enabled: true, pixels: 9 });
    assert.equal(s.kit.installed, false, "the policy alone is not the kit");
    appendFileSync(join(d.dir, KIT, "go_world_policy.gd"), "\n# old\n");
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.policy.stale, true);
    assert.deepEqual(s.next.args, { project: s.project.root, fix: "policy", pixels: 9 }, "refreshing keeps the tuned pixels");
  } finally {
    d.cleanup();
  }
});

test("status: runs and fixes decide the next call (measure, compare, undo, next step)", async () => {
  const d = demo();
  try {
    fakeRun(d.dir, "baseline", { p50: 10, secondsAgo: 300 });
    let s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.baseline, true);
    assert.deepEqual(s.bench.map((b) => [b.label, b.p50, b.p99, b.hitches]), [["baseline", 10, 20, 3]]);
    assert.equal(s.next.tool, "optimizer_audit", "baseline measured, nothing changed: the plan's next step");

    // A fix after the last run: measure it, then compare.
    call("optimizer_fix", { project: d.dir, fix: "ranges" });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.next.tool, "optimizer_bench");
    assert.deepEqual(s.next.args, { project: s.project.root, label: "after-ranges" });
    assert.deepEqual(s.next.then, { tool: "optimizer_compare", args: { project: s.project.root, baseline: "baseline", run: "after-ranges" } });
    assert.match(s.next.why, /Godot/, "says that measuring needs Godot");

    // Measured and faster, the picture the same: keep it, next step of the plan.
    fakeRun(d.dir, "baseline", { p50: 10, shade: 100, secondsAgo: 300 });
    fakeRun(d.dir, "after-ranges", { p50: 7, p99: 14, shade: 100, secondsAgo: -5 });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.last_compare.run, "after-ranges");
    assert.equal(s.last_compare.performance, "better");
    assert.equal(s.next.tool, "optimizer_audit");

    // Measured and slower: undo the fix that run measured.
    fakeRun(d.dir, "after-ranges", { p50: 14, p99: 30, secondsAgo: -5 });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.last_compare.performance, "worse");
    assert.equal(s.next.tool, "optimizer_undo");
    assert.equal(s.next.args.id, s.journal.find((e) => e.fix === "ranges").id);
    assert.equal(s.next.cli, `gameoptimizer undo ${s.next.args.id} ${s.project.root}`);
    // Once undone, the slow run measured a fix that is gone: no second undo.
    call("optimizer_undo", { project: d.dir, id: s.next.args.id });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.next.tool, "optimizer_audit");
    assert.match(s.next.why, /undone/);
    call("optimizer_fix", { project: d.dir, fix: "ranges" });

    // Faster, but the picture changed: look at the stations before keeping it.
    fakeRun(d.dir, "baseline", { p50: 10, shade: 100, secondsAgo: 300 });
    fakeRun(d.dir, "after-ranges", { p50: 7, shade: 250, secondsAgo: -5 });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.last_compare.visual, "changed");
    assert.equal(s.next.tool, "optimizer_compare");
    assert.deepEqual(s.next.args, { project: s.project.root, baseline: "baseline", run: "after-ranges" });
    fakeRun(d.dir, "after-ranges", { p50: 7, shade: 100, secondsAgo: -5 });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.equal(s.last_compare.visual, "same");
    assert.equal(s.next.tool, "optimizer_audit");

    // A fix that changes .import files: the next run imports first, on the baseline's mode; the label is free.
    rmSync(join(d.dir, ".gameoptimizer", "bench", "after-ranges.json"));
    fakeRun(d.dir, "baseline", { p50: 10, mode: "fly", secondsAgo: 200 });
    fakeRun(d.dir, "after-textures", { p50: 9, mode: "fly", secondsAgo: 100 });
    call("optimizer_fix", { project: d.dir, fix: "textures" });
    s = await withoutGodot(() => call("optimizer_status", { project: d.dir }));
    assert.deepEqual(s.next.args, { project: s.project.root, label: "after-textures-2", mode: "fly", reimport: true });
    assert.match(s.next.cli, /--label after-textures-2 --mode fly --reimport$/);
  } finally {
    d.cleanup();
  }
});

test("status: .gameoptimizer in .gitignore, up to the repository root, last match wins", () => {
  const root = mkdtempSync(join(tmpdir(), "go-git-"));
  try {
    const game = join(root, "game");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(game);
    writeFileSync(join(game, "project.godot"), "config_version=5\n");
    assert.equal(gitignored(game), false);
    for (const line of [".gameoptimizer/", "/.gameoptimizer", ".gameoptimizer", "**/.gameoptimizer/", ".game*"]) {
      writeFileSync(join(game, ".gitignore"), `.godot/\n${line}\n`);
      assert.equal(gitignored(game), true, line);
    }
    writeFileSync(join(game, ".gitignore"), ".gameoptimizer/\n!.gameoptimizer/\n");
    assert.equal(gitignored(game), false, "a later negation un-ignores");
    writeFileSync(join(game, ".gitignore"), "# .gameoptimizer\n.gameoptimizer-old/\n");
    assert.equal(gitignored(game), false, "comments and other names do not count");
    rmSync(join(game, ".gitignore"));
    writeFileSync(join(root, ".gitignore"), "game/.gameoptimizer/\n");
    assert.equal(gitignored(game), true, "a path pattern in the repository's .gitignore");
    writeFileSync(join(root, ".gitignore"), "other/.gameoptimizer/\n");
    assert.equal(gitignored(game), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("history: every run oldest first, with the change against the baseline", () => {
  const d = demo();
  try {
    let h = call("optimizer_history", { project: d.dir });
    assert.deepEqual(h, { baseline: null, runs: [] });

    fakeRun(d.dir, "run-1", { p50: 12, draws: 1200, video: 600, secondsAgo: 300 });
    fakeRun(d.dir, "baseline", { p50: 10, p99: 20, draws: 1000, video: 500, secondsAgo: 200 });
    fakeRun(d.dir, "after-ranges", { p50: 8, p99: 15, draws: 900, video: 450, secondsAgo: 100 });
    fakeRun(d.dir, "gl", { renderer: "gl_compatibility", secondsAgo: 50 });
    writeFileSync(join(d.dir, ".gameoptimizer", "bench", "broken.json"), "{ not json");
    mkdirSync(join(d.dir, ".gameoptimizer", "bench", "baseline"), { recursive: true }); // the screenshots folder
    h = call("optimizer_history", { project: d.dir });
    assert.equal(h.baseline, "baseline");
    assert.deepEqual(h.runs.map((r) => r.label), ["run-1", "baseline", "after-ranges", "gl", "broken"]);
    const [first, base, after, gl, broken] = h.runs;
    assert.equal(base.baseline, true);
    assert.equal(base.vs_baseline, undefined);
    assert.equal(after.scene, "world/world.tscn");
    assert.equal(after.resolution, "1920x1080");
    assert.equal(after.renderer, "forward_plus");
    assert.equal(after.adapter, "Test GPU");
    assert.equal(after.frames, 300);
    assert.deepEqual(after.frame_ms, { p50: 8, p95: 12, p99: 15, max: 30 });
    assert.equal(after.hitch_count, 3);
    assert.deepEqual(after.monitors, { draw_calls: { avg: 900, max: 1350 }, primitives: { avg: 400000 }, objects: { avg: 900 }, video_mem_mb: { max: 450 }, texture_mem_mb: { max: 250 }, nodes: { max: 3100 } });
    assert.deepEqual(after.vs_baseline, { "frame_ms p50": -20, "frame_ms p99": -25, "draw calls (avg)": -10, "video memory MB (max)": -10 });
    assert.deepEqual(first.vs_baseline, { "frame_ms p50": 20, "frame_ms p99": 0, "draw calls (avg)": 20, "video memory MB (max)": 20 });
    assert.equal(after.comparable, undefined);
    assert.equal(gl.comparable, false, "another renderer is not a fair comparison");
    assert.match(broken.error, /unreadable/);
    assert.ok(h.warnings.some((w) => /comparable/.test(w)));

    // Another run as the baseline.
    h = call("optimizer_history", { project: d.dir, baseline: "run-1" });
    assert.equal(h.runs.find((r) => r.label === "baseline").vs_baseline["frame_ms p50"], -16.7);
    h = call("optimizer_history", { project: d.dir, baseline: "nope" });
    assert.equal(h.baseline, null);
    assert.ok(h.runs.every((r) => r.vs_baseline === undefined));
    assert.ok(h.warnings.some((w) => /nope/.test(w)));
  } finally {
    d.cleanup();
  }
});

test("report: Markdown with the audit, the journal, the runs and the comparison; write saves it", () => {
  const d = demo();
  try {
    let r = call("optimizer_report", { project: d.dir, top: 3 });
    assert.equal(r.file, undefined);
    for (const s of ["# Performance report: Open World Demo", "## Audit", "| # | id | severity | title |", "### Plan", "## Fixes applied", "No fixes applied yet.", "## Benchmarks", "No benchmark runs yet."]) assert.ok(r.markdown.includes(s), s);
    assert.ok(!r.markdown.includes("## Latest run against the baseline"), "no comparison without runs");
    const auditRows = r.markdown.split("## Audit")[1].split("### Plan")[0].split("\n").filter((l) => /^\| \d+ \|/.test(l));
    assert.equal(auditRows.length, 3);
    assert.match(r.markdown, /And \d+ more/);
    assert.ok(!r.markdown.includes(d.dir), "no absolute paths");
    assert.ok(!existsSync(join(d.dir, ".gameoptimizer")), "a report without write leaves no trace");

    fakeRun(d.dir, "baseline", { p50: 10, secondsAgo: 200 });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    fakeRun(d.dir, "after-lights", { p50: 8, secondsAgo: -5 });
    r = call("optimizer_report", { project: d.dir, write: true, audit: false });
    assert.ok(!r.markdown.includes("## Audit"));
    assert.match(r.markdown, /\| 1 \| `lights` \| \d{4}-\d\d-\d\d \d\d:\d\d \| 1 \| 0 \| 0 \|/);
    assert.match(r.markdown, /\| `baseline` \(baseline\) \|/);
    assert.match(r.markdown, /\| `after-lights` \|.*\| -20% \|/);
    assert.ok(r.markdown.includes("## Latest run against the baseline"));
    // The verdict is compare()'s own: these fake runs have no screenshots, so it must not claim the picture is the same.
    const { verdict } = compare(new Project(d.dir), "baseline", "after-lights", {});
    assert.ok(r.markdown.includes(`\`after-lights\` against \`baseline\`: **${verdict}**`), verdict);
    assert.ok(!/picture unchanged/.test(verdict), "no picture was compared");
    assert.match(r.markdown, /\| frame_ms p50 \| 10 \| 8 \| -20% \| better \|/);
    assert.ok(!r.markdown.includes(d.dir), "no absolute paths");
    assert.equal(r.file, join(d.dir, ".gameoptimizer", "report.md"));
    assert.equal(readFileSync(r.file, "utf8"), r.markdown);
    assert.ok(existsSync(join(d.dir, ".gameoptimizer", ".gdignore")));
    // Same state, same page.
    assert.equal(call("optimizer_report", { project: d.dir, write: true, audit: false }).markdown, r.markdown);
  } finally {
    d.cleanup();
  }
});

test("status, history and report run as CLI commands and are listed over MCP", async () => {
  const d = demo();
  try {
    fakeRun(d.dir, "baseline", { secondsAgo: 10 });
    let r = await withoutGodot(() => capture(["status", d.dir]));
    assert.equal(r.code, 0);
    assert.match(r.out, /^Open World Demo /);
    assert.match(r.out, /\nnext: optimizer_audit/);
    r = await withoutGodot(() => capture(["status", d.dir, "--json"]));
    assert.equal(JSON.parse(r.out).baseline, true);
    r = await capture(["history", d.dir]);
    assert.equal(r.code, 0);
    assert.match(r.out, /^run\s+time \(UTC\)\s+p50 ms/);
    assert.match(r.out, /\nbaseline \*\s/);
    r = await capture(["report", d.dir, "--no-audit", "--write"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /^# Performance report: Open World Demo\n/);
    assert.ok(existsSync(join(d.dir, ".gameoptimizer", "report.md")));
    r = await capture(["--help"]);
    for (const c of ["status [project]", "history [project]", "report [project]"]) assert.ok(r.out.includes(c), c);

    const list = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const byName = new Map(list.result.tools.map((t) => [t.name, t]));
    assert.equal(byName.get("optimizer_status").annotations.readOnlyHint, true);
    assert.equal(byName.get("optimizer_history").annotations.readOnlyHint, true);
    assert.equal(byName.get("optimizer_report").annotations.destructiveHint, false);
    const res = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "optimizer_history", arguments: { project: d.dir } } });
    assert.equal(res.result.structuredContent.runs[0].label, "baseline");
  } finally {
    d.cleanup();
  }
});
