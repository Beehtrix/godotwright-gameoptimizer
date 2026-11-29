// Regression tests for the second review pass of the agent surface: the run optimizer_status suggests after a fix
// repeats how the baseline was really started (the scene bench launched, not the one a boot scene changed to; its
// route and time step; the --resolution it asked for, with window_*_override and stretch modes in mind), runs
// that differ there are not judged, and `undo <file in the project>` on the command line still works.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demo, call } from "./helpers.mjs";
import { main as cliMain } from "../src/cli.mjs";
import { editProjectSettings } from "../src/fix/settings.mjs";

const windows = process.platform === "win32";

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
const status = (args) => withoutGodot(() => call("optimizer_status", args));

/** A bench report as the probe and bench write it; `extra` overrides any field. */
function fakeRun(dir, label, { p50 = 10, p99 = 14, secondsAgo = 0, ...extra } = {}) {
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
    hitch_count: 0,
    hitches: [],
    monitors: { draw_calls: { avg: 1000, max: 1500 }, primitives: { avg: 400000, max: 500000 }, video_mem_mb: { avg: 450, max: 500 } },
    stations: [],
    label,
    ...extra,
  };
  const file = join(bench, `${label}.json`);
  writeFileSync(file, JSON.stringify(report));
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(file, t, t);
  return file;
}

function setSettings(dir, values) {
  const file = join(dir, "project.godot");
  writeFileSync(file, editProjectSettings(readFileSync(file, "utf8"), values));
}

// ---- resolution: the window Godot opens, not viewport_* alone -------------------------------------------------------

test("status: a baseline at --resolution equal to the viewport size, with window_*_override, is repeated at that size and not measured again forever", async () => {
  const d = demo();
  try {
    setSettings(d.dir, { "display/window/size/window_width_override": 1280, "display/window/size/window_height_override": 720 });
    // An older report (no requested_resolution, no window): its resolution is the window, which differs from the
    // 1280x720 the project opens without --resolution.
    fakeRun(d.dir, "baseline", { secondsAgo: 300 });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    let s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_bench");
    assert.equal(s.next.args.resolution, "1920x1080", s.next.cli);
    // The run that call makes is measured like the baseline: judged, not measured again.
    fakeRun(d.dir, "after-lights", { p50: 7, p99: 10, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.notEqual(s.next.tool, "optimizer_bench", s.next.why);
    assert.equal(s.last_compare.run, "after-lights");
    // A run at the override size is not alike, and the call that measures again names the baseline's size.
    fakeRun(d.dir, "after-lights", { resolution: [1280, 720], p50: 7, p99: 10, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_bench");
    assert.equal(s.next.args.resolution, "1920x1080");
    assert.match(s.next.why, /resolution 1920x1080 and 1280x720/);

    // A report bench saved with what it asked for: exactly that is repeated, nothing when it asked for nothing.
    fakeRun(d.dir, "baseline", { requested_resolution: "1920x1080", window: [1920, 1080], secondsAgo: 300 });
    rmSync(join(d.dir, ".gameoptimizer", "bench", "after-lights.json"));
    s = await status({ project: d.dir });
    assert.equal(s.next.args.resolution, "1920x1080");
    assert.match(s.next.cli, /--resolution 1920x1080/);
    fakeRun(d.dir, "baseline", { requested_resolution: null, resolution: [1280, 720], window: [1280, 720], secondsAgo: 300 });
    s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_bench");
    assert.equal(s.next.args.resolution, undefined, s.next.cli);
    // An older report at the size the project opens: no --resolution either.
    fakeRun(d.dir, "baseline", { resolution: [1280, 720], secondsAgo: 300 });
    s = await status({ project: d.dir });
    assert.equal(s.next.args.resolution, undefined, s.next.cli);
  } finally {
    d.cleanup();
  }
});

test("status and compare: under stretch mode canvas_items the window size tells runs apart, the base size is never passed as --resolution", async () => {
  const d = demo();
  try {
    setSettings(d.dir, { "display/window/stretch/mode": "canvas_items" });
    // An older report without a window size: the visible rect is the base size, so nothing can be passed on.
    fakeRun(d.dir, "baseline", { resolution: [1920, 1080], secondsAgo: 300 });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    let s = await status({ project: d.dir });
    assert.equal(s.next.args.resolution, undefined, s.next.cli);
    // With the window recorded (the probe now does): a window other than the project's is passed on ...
    fakeRun(d.dir, "baseline", { window: [2560, 1440], secondsAgo: 300 });
    s = await status({ project: d.dir });
    assert.equal(s.next.args.resolution, "2560x1440", s.next.cli);
    // ... and a run at another window with the same base size is not alike, in status and in compare.
    fakeRun(d.dir, "after-lights", { window: [1920, 1080], p50: 7, p99: 10, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_bench");
    assert.match(s.next.why, /window size 2560x1440 and 1920x1080/);
    assert.ok(s.last_compare.warnings.some((w) => /window size/.test(w)), JSON.stringify(s.last_compare.warnings));
    // A run without a window size (headless, or an older probe) is compared on the resolution only.
    fakeRun(d.dir, "after-lights", { p50: 7, p99: 10, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.doesNotMatch(s.next.why, /window size/);
  } finally {
    d.cleanup();
  }
});

// ---- scene: the one bench launched -----------------------------------------------------------------------------------

test("status: after a boot main scene the run after a fix launches the main scene again, and a run of the level is not alike", async () => {
  const d = demo();
  try {
    writeFileSync(join(d.dir, "boot.tscn"), '[gd_scene format=3]\n\n[node name="Boot" type="Node"]\n');
    setSettings(d.dir, { "application/run/main_scene": "res://boot.tscn" });
    // The probe reports the scene the game ended in (the level), in mode scene: boot.tscn has no route.
    for (const extra of [{}, { launched_scene: "boot.tscn", requested_resolution: null }]) {
      fakeRun(d.dir, "baseline", { mode: "scene", ...extra, secondsAgo: 300 });
      call("optimizer_fix", { project: d.dir, fix: "lights" });
      let s = await status({ project: d.dir });
      assert.equal(s.next.tool, "optimizer_bench");
      assert.equal(s.next.args.scene, undefined, s.next.cli);
      assert.doesNotMatch(s.next.cli, /--scene/);
      // The level run with its generated route (what the old call made) is not judged.
      fakeRun(d.dir, "after-lights", { p50: 7, p99: 10, launched_scene: "world/world.tscn", route: join(d.dir, ".gameoptimizer", "routes", "world__world.tscn.json"), secondsAgo: -5 });
      s = await status({ project: d.dir });
      assert.equal(s.next.tool, "optimizer_bench", s.next.why);
      assert.match(s.next.why, /not measured like baseline \(.*mode scene and stations/);
      assert.doesNotMatch(s.next.why, /Keep/);
      // The run the suggested call makes, through the boot scene again, is judged.
      fakeRun(d.dir, "after-lights", { mode: "scene", p50: 7, p99: 10, ...extra, secondsAgo: -5 });
      s = await status({ project: d.dir });
      assert.notEqual(s.next.tool, "optimizer_bench", s.next.why);
      call("optimizer_undo", { project: d.dir });
      rmSync(join(d.dir, ".gameoptimizer", "bench", "after-lights.json"));
    }
    // Launched the same scene, which had no route for the baseline and has one now: measuring again cannot repeat
    // the baseline, so it is not asked for (no endless loop); compare still warns.
    fakeRun(d.dir, "baseline", { mode: "scene", launched_scene: "world/world.tscn", secondsAgo: 300 });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    let s = await status({ project: d.dir });
    assert.equal(s.next.args.scene, "world/world.tscn");
    fakeRun(d.dir, "after-lights", { p50: 7, p99: 10, launched_scene: "world/world.tscn", secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.notEqual(s.next.tool, "optimizer_bench", s.next.why);
    assert.ok(s.last_compare.warnings.some((w) => /differ in mode \(scene and stations\)/.test(w)));
  } finally {
    d.cleanup();
  }
});

// ---- route and time step ------------------------------------------------------------------------------------------

test("status: the baseline's own route and real-time step are passed on and checked; the generated route and its mode copy are not passed", async () => {
  const d = demo();
  try {
    mkdirSync(join(d.dir, "bench"), { recursive: true });
    writeFileSync(join(d.dir, "bench", "my_route.json"), JSON.stringify({ mode: "stations", stations: [{ pos: [0, 2, 0] }] }));
    const generated = join(d.dir, ".gameoptimizer", "routes", "world__world.tscn.json");
    fakeRun(d.dir, "baseline", { route: join(d.dir, "bench", "my_route.json"), display: { fixed_fps: -1 }, secondsAgo: 300 });
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    let s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_bench");
    assert.equal(s.next.args.route, "bench/my_route.json");
    assert.equal(s.next.args.fixed_fps, 0);
    assert.match(s.next.cli, /--route bench\/my_route\.json --fixed-fps 0/);
    // A run on the generated route at 60 fps is not judged.
    fakeRun(d.dir, "after-lights", { route: generated, display: { fixed_fps: 60 }, p50: 7, p99: 10, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.equal(s.next.tool, "optimizer_bench", s.next.why);
    assert.match(s.next.why, /route bench\/my_route\.json and \.gameoptimizer\/routes\/world__world\.tscn\.json; time step real time and fixed 60 fps/);
    assert.doesNotMatch(s.next.why, /Keep/);
    // The run the suggested call makes is judged.
    fakeRun(d.dir, "after-lights", { route: join(d.dir, "bench", "my_route.json"), display: { fixed_fps: -1 }, p50: 7, p99: 10, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.notEqual(s.next.tool, "optimizer_bench", s.next.why);

    // The generated route (or its fly copy) and 60 fps are bench's defaults: nothing to pass on.
    rmSync(join(d.dir, ".gameoptimizer", "bench", "after-lights.json"));
    fakeRun(d.dir, "baseline", { route: generated, display: { fixed_fps: 60 }, secondsAgo: 300 });
    s = await status({ project: d.dir });
    assert.deepEqual(s.next.args, { project: s.project.root, label: "after-lights" });
    fakeRun(d.dir, "baseline", { mode: "fly", route: join(d.dir, ".gameoptimizer", "routes", "fly-world__world.tscn.json"), display: { fixed_fps: 60 }, secondsAgo: 300 });
    s = await status({ project: d.dir });
    assert.deepEqual(s.next.args, { project: s.project.root, label: "after-lights", mode: "fly" });
    // A stations run on the generated route differs from it in mode only, not in route.
    fakeRun(d.dir, "after-lights", { route: generated, display: { fixed_fps: 60 }, secondsAgo: -5 });
    s = await status({ project: d.dir });
    assert.match(s.next.why, /\(mode fly and stations\)/);
  } finally {
    d.cleanup();
  }
});

test("bench saves the scene it launched and the --resolution it asked for, which status repeats", { skip: windows }, async () => {
  const d = demo();
  const bin = mkdtempSync(join(tmpdir(), "go-bin-"));
  try {
    writeFileSync(join(d.dir, "boot.tscn"), '[gd_scene format=3]\n\n[node name="Boot" type="Node"]\n');
    setSettings(d.dir, { "application/run/main_scene": "res://boot.tscn", "display/window/size/window_width_override": 1280, "display/window/size/window_height_override": 720 });
    const canned = join(bin, "report.json");
    writeFileSync(canned, JSON.stringify({ version: 2, renderer: "forward_plus", adapter: "Test GPU", resolution: [1920, 1080], window: [1920, 1080], scene: "res://world/world.tscn", mode: "scene", frames: 300, frame_ms: { p50: 10, p95: 12, p99: 14, max: 20, mean: 10 }, hitch_count: 0, hitches: [], monitors: {}, stations: [], display: { headless: false }, warnings: [] }));
    const godot = join(bin, "godot");
    writeFileSync(godot, `#!/bin/sh\nfor a in "$@"; do\n  case "$a" in\n    --go-probe=*) out="\${a#--go-probe=}" ;;\n  esac\ndone\ncp "${canned}" "$out"\nexit 0\n`);
    chmodSync(godot, 0o755);
    mkdirSync(join(d.dir, ".godot", "imported"), { recursive: true });
    await call("optimizer_bench", { project: d.dir, label: "baseline", godot, resolution: "1920x1080", fixed_fps: 0 });
    const saved = JSON.parse(readFileSync(join(d.dir, ".gameoptimizer", "bench", "baseline.json"), "utf8"));
    assert.equal(saved.launched_scene, "boot.tscn");
    assert.equal(saved.requested_resolution, "1920x1080");
    assert.equal(saved.display.fixed_fps, -1);
    const past = new Date(Date.now() - 300_000);
    utimesSync(join(d.dir, ".gameoptimizer", "bench", "baseline.json"), past, past);
    call("optimizer_fix", { project: d.dir, fix: "lights" });
    const s = await status({ project: d.dir });
    assert.deepEqual(s.next.args, { project: s.project.root, label: "after-lights", fixed_fps: 0, resolution: "1920x1080" });
  } finally {
    d.cleanup();
    rmSync(bin, { recursive: true, force: true });
  }
});

// ---- undo <file in the project> ---------------------------------------------------------------------------------------

test("undo <project>/project.godot undoes the latest entry, like every other command that takes a file in the project", async () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "settings" });
    const before = readFileSync(join(d.dir, "project.godot"), "utf8");
    const r = await cli(["undo", join(d.dir, "project.godot"), "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.notEqual(readFileSync(join(d.dir, "project.godot"), "utf8"), before, "the settings fix was undone");
    assert.deepEqual(call("optimizer_undo", { project: d.dir, list: true }).journal, []);
    // A path that does not exist is still an id, and an error.
    const bad = await cli(["undo", join(d.dir, "nope.godot")]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /ID must be a whole number.*the project is a folder or a file in it that exists/s);
  } finally {
    d.cleanup();
  }
});
