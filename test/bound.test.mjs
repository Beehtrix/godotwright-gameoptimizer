// What bounds the frame (GPU, CPU rendering, scripts, physics, vsync, unknown), without Godot: fake reports in the
// shape the probe writes, for the verdicts of bench and the frame section of compare.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyFrame, compare, frameBound, runBound } from "../src/bench.mjs";
import { Project } from "../src/project.mjs";
import { toolByName } from "../src/tools.mjs";
import { main as cliMain } from "../src/cli.mjs";
import { demo } from "./helpers.mjs";
import { EXPLAIN } from "../src/explain.mjs";

const posix = process.platform === "win32" ? "shell scripts as fake Godot binaries need a POSIX shell" : false;
const SETTINGS = 'config_version=5\n\n[application]\n\nconfig/name="Bound test"\nrun/main_scene="res://main.tscn"\n';
const GPU = "Test GPU";

function tempProject() {
  const dir = mkdtempSync(join(tmpdir(), "go-bound-"));
  writeFileSync(join(dir, "project.godot"), SETTINGS);
  return { dir, project: new Project(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The parts of one frame, in ms (medians). */
const parts = (frame, { gpu = 0, script = 0, physics = 0, render = 0, draw, probe = 0 } = {}) => ({ frame, gpu, script, physics, render, draw: draw ?? render, probe });

const stats = (v) => ({ p50: v, p95: v, p99: v, max: v, mean: v });
const passes = ({ visible = 100, shadow = 50, canvas = 2 } = {}) => ({
  visible: { objects: visible * 2, primitives: visible * 1000, draw_calls: visible },
  shadow: { objects: shadow * 2, primitives: shadow * 1000, draw_calls: shadow },
  canvas: { objects: canvas, primitives: canvas * 2, draw_calls: canvas },
});
const runPasses = (p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([m, n]) => [m, { avg: n, max: n }]))]));

/**
 * A report in the shape the probe writes. `stations` is a list of parts (one station each); `run` the parts of
 * the whole run (default: the first station's). `display` overrides the display block.
 */
function report({ stations = [], run, display = {}, adapter = GPU, mode = "stations", pass = {} } = {}) {
  const r = run ?? stations[0] ?? parts(10);
  const timing = (p) => ({ script_ms: p.script, physics_ms: p.physics, render_cpu_ms: p.render, gpu_ms: p.gpu, draw_ms: p.draw, probe_ms: p.probe });
  return {
    version: 2,
    renderer: "forward_plus",
    adapter,
    resolution: [1920, 1080],
    mode,
    frames: 300,
    frame_ms: stats(r.frame),
    hitch_count: 0,
    monitors: { draw_calls: { avg: 150, max: 160 } },
    timing: { viewports_measured: 1, ...Object.fromEntries(Object.entries(timing(r)).map(([k, v]) => [k, stats(v)])) },
    passes: runPasses(passes(pass)),
    display: { server: "X11", headless: false, refresh_hz: 60, vsync_mode: 0, max_fps: 0, fixed_fps: 60, low_processor_mode: false, render_thread_separate: false, adapter_type: 2, ...display },
    stations: stations.map((p, i) => ({ index: i, frame_ms: stats(p.frame), draw_calls: 150, primitives: 150000, timing: timing(p), passes: passes(pass) })),
  };
}

function save(dir, label, rep) {
  mkdirSync(join(dir, ".gameoptimizer", "bench"), { recursive: true });
  writeFileSync(join(dir, ".gameoptimizer", "bench", `${label}.json`), JSON.stringify(rep));
}

const one = (p, over = {}) => frameBound(report({ stations: [p], ...over })).stations[0];

test("bound: each part of the frame wins where it is the one the frame waits for", () => {
  // The GPU busy for 9 of 10 ms, the CPU for 4.5: the CPU waits for the GPU.
  let v = one(parts(10, { gpu: 9, script: 2, physics: 0.5, render: 2, draw: 7 }));
  assert.equal(v.bound, "gpu");
  assert.match(v.rule, /^GPU 9 ms of the 10 ms frame \(90%\), more than the CPU's 4\.5 ms/);
  assert.deepEqual([v.shares.gpu, v.shares.cpu, v.shares.script, v.shares.wait], [0.9, 0.45, 0.2, 0.5]);
  assert.equal(v.ms.wait, 5);

  v = one(parts(12, { gpu: 4, script: 9, physics: 1, render: 1.5 }));
  assert.equal(v.bound, "script");
  assert.match(v.rule, /largest CPU part is script \(_process, timers, tweens\): 9 ms \(75%\)/);

  v = one(parts(12, { gpu: 4, script: 1, physics: 8, render: 2 }));
  assert.equal(v.bound, "physics");

  v = one(parts(12, { gpu: 5, script: 2, physics: 1, render: 8 }));
  assert.equal(v.bound, "cpu-render");
  assert.match(v.rule, /rendering on the CPU \(culling and draw calls\): 8 ms/);

  // Close calls say that both matter.
  v = one(parts(10, { gpu: 9, script: 4, physics: 0.5, render: 4 }));
  assert.equal(v.bound, "gpu");
  assert.match(v.rule, /CPU is close behind: both matter/);
  v = one(parts(10, { gpu: 4, script: 7, physics: 0.5, render: 2 }));
  assert.doesNotMatch(v.rule, /close behind/);
});

test("bound: vsync only when the frame sits on the refresh interval and neither side is busy for most of it", () => {
  // 16.7 ms at 60 Hz, GPU 5 and CPU 4: the display paces it.
  let v = one(parts(16.67, { gpu: 5, script: 2, render: 2, draw: 12 }));
  assert.equal(v.bound, "vsync");
  assert.match(v.rule, /one interval of the refresh rate \(60 Hz\)/);
  // Two intervals: 20 ms of work rounded up to 33.3 ms.
  v = one(parts(33.3, { gpu: 20, script: 3, render: 3 }));
  assert.equal(v.bound, "vsync");
  assert.match(v.rule, /two intervals/);
  // On the interval but the GPU busy for 95% of it: GPU-bound, not vsync.
  v = one(parts(16.67, { gpu: 15.9, script: 2, render: 2 }));
  assert.equal(v.bound, "gpu");
  // Off the interval: not vsync.
  v = one(parts(12, { gpu: 3, script: 8, render: 1 }));
  assert.equal(v.bound, "script");
  // An unknown refresh rate (-1) pins nothing.
  v = one(parts(16.67, { gpu: 9, script: 2, render: 2 }), { display: { refresh_hz: -1 } });
  assert.equal(v.bound, "gpu");
  // The fps cap paces the frame only without --fixed-fps (the engine never sleeps for it then).
  v = one(parts(33.3, { gpu: 20, script: 3, render: 3 }), { display: { refresh_hz: 144, max_fps: 30, fixed_fps: -1 } });
  assert.equal(v.bound, "vsync");
  assert.match(v.rule, /the fps cap \(Engine\.max_fps 30\)/);
  v = one(parts(33.3, { gpu: 20, script: 3, render: 3 }), { display: { refresh_hz: 144, max_fps: 30, fixed_fps: 60 } });
  assert.equal(v.bound, "gpu");
});

test("bound: unknown, with the reason, where the run cannot tell", () => {
  const p = parts(10, { gpu: 9, script: 2, render: 2 });
  // llvmpipe and lavapipe: the honest answer is unknown, whatever the numbers say.
  for (const adapter of ["llvmpipe (LLVM 15.0.7, 256 bits)", "lavapipe", "SwiftShader Device (Subzero)", "Microsoft Basic Render Driver"]) {
    const v = one(p, { adapter });
    assert.equal(v.label, "unknown (software renderer)", adapter);
    assert.match(v.rule, /software renderer/);
    assert.equal(v.shares.gpu, 0.9, "the shares are still there, as relative numbers");
  }
  // Vulkan says DEVICE_TYPE_CPU for a software device whatever its name.
  assert.equal(one(p, { display: { adapter_type: 4 } }).label, "unknown (software renderer)");
  assert.equal(one(p, { display: { headless: true } }).label, "unknown (headless)");
  assert.equal(one(p, { display: { render_thread_separate: true } }).label, "unknown (render thread)");
  // No GPU timestamps (Compatibility on OpenGL ES, the web): GPU time 0.
  let v = one(parts(10, { gpu: 0, script: 2, render: 2 }));
  assert.equal(v.label, "unknown (no GPU time)");
  // Most of the frame in no measured part.
  v = one(parts(20, { gpu: 3, script: 2, render: 2 }));
  assert.equal(v.label, "unknown (unexplained)");
  assert.match(v.rule, /GPU 3 ms, CPU 4 ms of 20 ms/);
  // The probe's own time is not the game's: 9 of 10 ms after 4 ms of probe is well explained.
  assert.equal(one(parts(14, { gpu: 6, script: 1, render: 1, probe: 4 })).bound, "gpu");

  // A report of an older probe (no timing at all) is unknown at every station and over the run.
  const old = report({ stations: [p, p] });
  delete old.timing;
  for (const s of old.stations) delete s.timing;
  const b = frameBound(old);
  assert.deepEqual([b.bound, b.label, b.run.label, b.stations.map((s) => s.label)], ["unknown", "unknown (no timing)", "unknown (no timing)", ["unknown (no timing)", "unknown (no timing)"]]);
  assert.match(b.text, /^Bound unknown \(no timing\) at 2 of 2 stations: trust draw calls/);
  // Nothing in it at all: still a verdict, never a throw.
  assert.equal(frameBound({}).label, "unknown (no timing)");
  assert.equal(classifyFrame(null, { unknown: null, intervals: [] }).label, "unknown (no timing)");
});

test("bound: time in RenderingServer.draw outside the measured viewports is a part of the frame, not scripts or 'outside the engine'", () => {
  // 4 ms of script and 4 of CPU rendering against 6 ms of GPU, but 11 ms in the draw: 7 ms of it no viewport timed
  // (particles, reflection probes, VoxelGI, the GPU fence, the present). That is the largest part: not script-bound.
  let v = one(parts(15, { gpu: 6, script: 4, render: 4, draw: 11 }));
  assert.equal(v.label, "unknown (in draw)");
  assert.equal(v.reason, "in draw");
  assert.match(v.rule, /^the largest part of the frame is in RenderingServer\.draw outside the measured viewports \(GPU 6 ms, CPU 8 ms of 15 ms\): 7 ms there \(47%\)/);
  assert.match(v.rule, /reflection probes that update every frame, GPU particles, VoxelGI/);
  assert.deepEqual([v.ms.wait, v.shares.wait], [7, 0.47]);
  // 12 ms in the draw, 3 of them measured: time in the engine, not "waiting outside the engine".
  v = one(parts(15, { gpu: 6, script: 2, render: 3, draw: 12 }));
  assert.equal(v.label, "unknown (in draw)");
  assert.match(v.rule, /: 8 ms there \(53%\) is more than waiting for the GPU's measured 6 ms explains/);
  assert.doesNotMatch(v.rule, /outside the engine/);
  // A CPU that waits for a GPU busy with work the viewports timed: the wait is the GPU's, so GPU-bound.
  v = one(parts(10, { gpu: 9, script: 0.5, render: 0.5, draw: 9.5 }));
  assert.equal(v.bound, "gpu");
  // A small wait changes nothing.
  assert.equal(one(parts(12, { gpu: 4, script: 9, physics: 1, render: 1.5, draw: 2 })).bound, "script");
  assert.equal(one(parts(12, { gpu: 5, script: 2, physics: 1, render: 8, draw: 8.5 })).bound, "cpu-render");
  assert.equal(one(parts(12, { gpu: 4, script: 1, physics: 8, render: 2, draw: 2.5 })).bound, "physics");
  // Pinned to the display, the CPU waits in the draw for the present: still vsync.
  assert.equal(one(parts(16.67, { gpu: 5, script: 2, render: 2, draw: 13 })).bound, "vsync");
  // Time outside the process step, the physics step and the draw is still unexplained, and the rule says how much.
  v = one(parts(20, { gpu: 3, script: 2, render: 2, draw: 3 }));
  assert.equal(v.label, "unknown (unexplained)");
  assert.match(v.rule, /: 15 ms is outside the process step, the physics step and the draw, waiting outside the engine \(driver, compositor, operating system\)$/);
  // Over the stations: the reason is named in the summary.
  const draw = parts(15, { gpu: 6, script: 4, render: 4, draw: 11 });
  const b = frameBound(report({ stations: [draw, draw] }));
  assert.deepEqual([b.bound, b.label, b.reasons], ["unknown", "unknown (in draw)", ["in draw"]]);
  assert.match(b.text, /^Bound unknown \(in draw\) at 2 of 2 stations/);
});

test("bound: the summary over the stations names the bound, its share of the stations and what matters for it", () => {
  const gpu = parts(10, { gpu: 9, script: 2, render: 2 });
  const script = parts(12, { gpu: 4, script: 9, render: 1 });
  const render = parts(12, { gpu: 5, script: 2, render: 8 });
  let b = frameBound(report({ stations: [gpu, gpu, gpu, script, gpu, gpu, render, gpu] }));
  assert.equal(b.bound, "gpu");
  assert.deepEqual(b.counts, { gpu: 6, "cpu-render": 1, script: 1 });
  assert.match(b.text, /^GPU-bound at 6 of 8 stations: settings and textures matter more than nodes/);
  assert.ok(b.fixes.includes("settings") && b.fixes.includes("textures"));

  b = frameBound(report({ stations: [script, script, script, gpu] }));
  assert.equal(b.bound, "script");
  assert.match(b.text, /^Script-bound at 3 of 4 stations: the game's _process code/);
  assert.deepEqual(b.fixes, []);

  // No majority: mixed, with every bound counted.
  b = frameBound(report({ stations: [gpu, script, render, gpu, script, render, gpu, script] }));
  assert.equal(b.bound, "mixed");
  assert.equal(b.main, "gpu", "a tie goes to the first bound in order");
  assert.match(b.text, /^No single bound: GPU-bound at 3, script-bound at 3 and CPU-bound in rendering at 2 of 8 stations\. The most common, GPU-bound:/);

  // Software renderer: unknown, and the summary says so in the words of the verdict.
  b = frameBound(report({ stations: [gpu, script], adapter: "llvmpipe (LLVM 15.0.7, 256 bits)" }));
  assert.equal(b.label, "unknown (software renderer)");
  assert.match(b.text, /^Bound unknown \(software renderer\) at 2 of 2 stations/);

  // Fly mode has no stations: the verdict is over the run.
  b = frameBound(report({ run: render, mode: "fly" }));
  assert.equal(b.bound, "cpu-render");
  assert.deepEqual(b.stations, []);
  assert.match(b.text, /^CPU-bound in rendering over the run: the number of objects and draw calls matters/);
});

test("compare: the part of the frame a fix moved, and whether it was the part that limits the frame", () => {
  const t = tempProject();
  try {
    const before = parts(10, { gpu: 9, script: 3, physics: 0.5, render: 2, draw: 6 });
    save(t.dir, "baseline", report({ stations: [before, before] }));

    // The fix cut the GPU part (fewer shadow draws): the frame follows.
    const faster = parts(7, { gpu: 6, script: 3, physics: 0.5, render: 1.8, draw: 3.5 });
    save(t.dir, "shadows", report({ stations: [faster, faster], pass: { shadow: 10 } }));
    let c = compare(t.project, "baseline", "shadows");
    assert.equal(c.frame.moved, "gpu");
    assert.match(c.frame.text, /^The GPU part moved most: 9 -> 6 ms \(-33\.3%\)\. Still GPU-bound at 2 of 2 stations\.$/);
    assert.equal(c.metrics.find((m) => m.metric === "GPU ms (p50)").verdict, "better");
    assert.equal(c.metrics.find((m) => m.metric === "draw calls shadow (avg)").verdict, "better");
    assert.equal(c.metrics.find((m) => m.metric === "draw calls visible (avg)").verdict, "same");
    assert.deepEqual(c.stations.map((s) => s.bound), [["gpu", "gpu"], ["gpu", "gpu"]]);
    const gpuShare = c.frame.shares.find((s) => s.share === "gpu");
    assert.deepEqual([gpuShare.before, gpuShare.after], [0.9, 0.86]);
    assert.equal(c.verdict, "faster, but the picture was not compared (neither run has screenshots (headless, no display, or shots turned off)): check the picture before keeping the last step");

    // The fix cut scripts, but the frame waits for the GPU: frame times stay, and compare says what to cut next.
    const scripts = parts(10, { gpu: 9, script: 1, physics: 0.5, render: 2, draw: 6 });
    save(t.dir, "scripts", report({ stations: [scripts, scripts] }));
    c = compare(t.project, "baseline", "scripts");
    assert.equal(c.performance, "same");
    assert.equal(c.frame.moved, "script");
    assert.match(c.frame.text, /^Scripts moved most: 3 -> 1 ms \(-66\.7%\)\. Still GPU-bound at 2 of 2 stations\. That part did not limit the frame, so the frame time did not follow: the next fix should cut the GPU part\.$/);

    // The bound moved: from the GPU to scripts.
    const now = parts(8, { gpu: 3, script: 6, physics: 0.5, render: 1, draw: 1.5 });
    save(t.dir, "lighter", report({ stations: [now, now] }));
    c = compare(t.project, "baseline", "lighter");
    assert.equal(c.frame.moved, "gpu");
    assert.match(c.frame.text, /The frame was GPU-bound at 2 of 2 stations and is now script-bound at 2 of 2 stations\./);
    assert.deepEqual([c.frame.before.bound, c.frame.after.bound], ["gpu", "script"]);

    // The limiting part got worse: undo.
    const worse = parts(13, { gpu: 12, script: 3, physics: 0.5, render: 2, draw: 9 });
    save(t.dir, "worse", report({ stations: [worse, worse] }));
    c = compare(t.project, "baseline", "worse");
    assert.match(c.frame.text, /That is the part that limits the frame: undo or tune the last step\./);
  } finally {
    t.cleanup();
  }
});

test("compare: quiet when nothing moved, small changes in ms are the same, and old reports add no rows", () => {
  const t = tempProject();
  try {
    const p = parts(10, { gpu: 9, script: 2, physics: 0.1, render: 2, draw: 6 });
    save(t.dir, "baseline", report({ stations: [p] }));
    // physics 0.1 -> 0.2 ms is +100%, but 0.1 ms is no change worth a verdict.
    save(t.dir, "again", report({ stations: [parts(10, { gpu: 9.1, script: 2.05, physics: 0.2, render: 2, draw: 6 })] }));
    let c = compare(t.project, "baseline", "again");
    assert.equal(c.frame.moved, null);
    assert.match(c.frame.text, /^No part of the frame moved by more than 5% and 0\.25 ms\. Still GPU-bound at 1 of 1 stations\.$/);
    for (const name of ["GPU ms (p50)", "CPU render ms (p50)", "script ms (p50)", "physics ms (p50)"]) assert.equal(c.metrics.find((m) => m.metric === name).verdict, "same", name);
    assert.ok(c.frame.parts.every((x) => x.verdict === "same"));
    assert.equal(c.verdict, "no measurable change; the picture was not compared (neither run has screenshots (headless, no display, or shots turned off))");

    // Reports of a probe without frame timing: no part or pass rows, and the frame section says why.
    const old = (label) => {
      const r = report({ stations: [p] });
      delete r.timing;
      delete r.passes;
      delete r.display;
      for (const s of r.stations) delete s.timing;
      save(t.dir, label, r);
    };
    old("old-a");
    old("old-b");
    c = compare(t.project, "old-a", "old-b");
    assert.ok(!c.metrics.some((m) => /ms \(p50\)$| (visible|shadow|canvas) \(avg\)$/.test(m.metric)), JSON.stringify(c.metrics.map((m) => m.metric)));
    assert.equal(c.frame.moved, null);
    assert.match(c.frame.text, /^One of the runs has no frame timing \(an older probe\): measure both again/);
    assert.doesNotMatch(c.frame.text, /relative/, "an older report is no reason to doubt the milliseconds");

    // Software renderer: the parts are compared, and the text says the milliseconds are relative.
    save(t.dir, "soft-a", report({ stations: [p], adapter: "llvmpipe (LLVM 15.0.7, 256 bits)" }));
    save(t.dir, "soft-b", report({ stations: [parts(8, { gpu: 7, script: 2, physics: 0.1, render: 2, draw: 4 })], adapter: "llvmpipe (LLVM 15.0.7, 256 bits)" }));
    c = compare(t.project, "soft-a", "soft-b");
    assert.equal(c.frame.moved, "gpu");
    assert.equal(c.frame.before.label, "unknown (software renderer)");
    assert.match(c.frame.text, /Still bound unknown \(software renderer\) at 1 of 1 stations\. The bound is unknown \(software renderer\) in at least one run: treat the milliseconds as relative\.$/);

    // runBound reads a saved run for the plan, and is null without one.
    assert.equal(runBound(t.project, "baseline").bound, "gpu");
    assert.equal(runBound(t.project, "nothing-here"), null);
  } finally {
    t.cleanup();
  }
});

test("optimizer_bench: the verdict is in the output, per station and in next, and kept in the report", { skip: posix }, async () => {
  const t = tempProject();
  const bin = mkdtempSync(join(tmpdir(), "go-bin-"));
  try {
    const gpu = parts(10, { gpu: 9, script: 2, render: 2, draw: 6 });
    const script = parts(12, { gpu: 4, script: 9, render: 1 });
    const canned = join(bin, "report.json");
    writeFileSync(canned, JSON.stringify({ ...report({ stations: [gpu, gpu, script] }), warnings: [] }));
    const godot = join(bin, "godot");
    writeFileSync(godot, `#!/bin/sh\nfor a in "$@"; do\n  case "$a" in\n    --go-probe=*) out="\${a#--go-probe=}" ;;\n  esac\ndone\ncp "${canned}" "$out"\nexit 0\n`);
    chmodSync(godot, 0o755);
    mkdirSync(join(t.dir, ".godot", "imported"), { recursive: true });
    writeFileSync(join(t.dir, "route.json"), JSON.stringify({ mode: "stations", stations: [{ pos: [0, 2, 0] }, { pos: [10, 2, 0] }, { pos: [20, 2, 0] }] }));
    const r = await toolByName.get("optimizer_bench").handler({ project: t.dir, label: "baseline", godot, headless: true, route: "route.json" });
    assert.equal(r.bound.bound, "gpu");
    assert.equal(r.bound.label, "gpu");
    assert.deepEqual(r.bound.counts, { gpu: 2, script: 1 });
    assert.match(r.next, /^GPU-bound at 2 of 3 stations: settings and textures matter more than nodes .*\. Apply a fix/);
    assert.deepEqual(r.stations.map((s) => s.bound), ["gpu", "gpu", "script"]);
    assert.match(r.stations[2].rule, /largest CPU part is script/);
    assert.equal(r.stations[0].shares.gpu, 0.9);
    assert.equal(r.stations[0].passes.shadow.draw_calls, 50);
    // The parts of each station's frame (medians), which the explain texts send agents to.
    assert.deepEqual([r.stations[0].timing.script_ms, r.stations[0].timing.physics_ms, r.stations[2].timing.script_ms], [2, 0, 9]);
    assert.equal(r.timing.gpu_ms.p50, 9);
    const saved = JSON.parse(readFileSync(join(t.dir, ".gameoptimizer", "bench", "baseline.json"), "utf8"));
    assert.equal(saved.bound.text, r.bound.text);
    assert.deepEqual(saved.bound.stations.map((s) => s.label), ["gpu", "gpu", "script"]);
  } finally {
    t.cleanup();
    rmSync(bin, { recursive: true, force: true });
  }
});

/** What a CLI command prints on stdout, and its exit code. */
async function cli(argv) {
  const write = process.stdout.write;
  let out = "";
  process.stdout.write = (chunk) => {
    out += chunk;
    return true;
  };
  let code;
  try {
    code = await cliMain(argv);
  } finally {
    process.stdout.write = write;
  }
  return { code, out };
}

test("audit: the plan carries the baseline's frame-bound verdict and marks the steps that act on it; the CLI prints it before the plan", async () => {
  const d = demo();
  try {
    const run = () => toolByName.get("optimizer_audit").handler({ project: d.dir });
    const marked = (a) => a.plan.steps.filter((x) => x.matters).map((x) => x.args.fix);
    let a = run();
    assert.equal(a.plan.measured, undefined, "no baseline run: no verdict");
    assert.ok(a.plan.steps.every((x) => !("matters" in x)));
    const fixes = a.plan.steps.map((x) => x.args.fix);
    assert.ok(["settings", "textures", "lights", "ranges", "instancing", "partition"].every((f) => fixes.includes(f)), fixes.join(", "));

    // GPU-bound: settings, textures, LODs, lights and ranges matter; the rest of the plan is still there, unmarked.
    const gpu = parts(10, { gpu: 9, script: 2, render: 2, draw: 6 });
    const base = report({ stations: [gpu, gpu, gpu] });
    save(d.dir, "baseline", base);
    a = run();
    const want = frameBound(base);
    assert.deepEqual(a.plan.measured, { bound: "gpu", text: want.text, fixes: ["settings", "textures", "lods", "lights", "ranges"] });
    assert.deepEqual(marked(a), fixes.filter((f) => want.fixes.includes(f)));
    assert.ok(marked(a).includes("settings") && marked(a).includes("ranges"));
    assert.deepEqual(a.plan.steps.map((x) => x.args.fix), fixes, "the verdict marks steps, it does not reorder or drop them");

    // CPU-bound in rendering: the steps that cut objects and draw calls matter instead.
    const render = parts(12, { gpu: 5, script: 2, render: 8 });
    save(d.dir, "baseline", report({ stations: [render, render] }));
    a = run();
    assert.equal(a.plan.measured.bound, "cpu-render");
    assert.deepEqual(marked(a), fixes.filter((f) => ["ranges", "instancing", "partition", "policy"].includes(f)));

    // Unknown (a software renderer) and mixed: the verdict is there, no step is marked.
    save(d.dir, "baseline", report({ stations: [gpu, gpu], adapter: "llvmpipe (LLVM 15.0.7, 256 bits)" }));
    a = run();
    assert.equal(a.plan.measured.bound, "unknown");
    assert.match(a.plan.measured.text, /software renderer/);
    assert.deepEqual(marked(a), []);
    const script = parts(12, { gpu: 4, script: 9, render: 1 });
    save(d.dir, "baseline", report({ stations: [gpu, render, script] }));
    a = run();
    assert.equal(a.plan.measured.bound, "mixed");
    assert.deepEqual(marked(a), []);

    // The CLI: the verdict line, then the plan with the marked steps.
    save(d.dir, "baseline", base);
    const { code, out } = await cli(["audit", d.dir]);
    assert.equal(code, 0);
    const verdict = out.indexOf(`Measured (baseline run): ${want.text}`);
    assert.ok(verdict > 0 && verdict < out.indexOf("\nPlan:"), out.slice(-2000));
    assert.match(out, /\n {2}\d+\. \(matters for the measured bound\) Write the recommended project settings\n/);
    assert.doesNotMatch(out, /\(matters for the measured bound\) Install the runtime kit/);
  } finally {
    d.cleanup();
  }
});

test("compare: the CLI text has the frame line (what moved, and what bounds the frame)", async () => {
  const t = tempProject();
  try {
    const before = parts(10, { gpu: 9, script: 3, physics: 0.5, render: 2, draw: 6 });
    const faster = parts(7, { gpu: 6, script: 3, physics: 0.5, render: 1.8, draw: 3.5 });
    save(t.dir, "baseline", report({ stations: [before, before] }));
    save(t.dir, "shadows", report({ stations: [faster, faster] }));
    const { out } = await cli(["compare", "shadows", t.dir]);
    const lines = out.split("\n");
    assert.match(lines[0], /^shadows against baseline: /);
    assert.match(lines[1], /^performance: better/);
    assert.equal(lines[2], "frame: The GPU part moved most: 9 -> 6 ms (-33.3%). Still GPU-bound at 2 of 2 stations.");
    assert.equal(lines[3], "");
    assert.match(lines[4], /^ {2}frame_ms p50/);
  } finally {
    t.cleanup();
  }
});

test("explain: the texts that send agents to the bench read timing.script_ms and timing.physics_ms, not process_ms", () => {
  // process_ms is Performance.TIME_PROCESS: the slowest frame of the last second, rendering included.
  for (const topic of ["scripts", "physics", "physics-at-scale"]) {
    const all = `${EXPLAIN[topic].text} ${EXPLAIN[topic].check}`;
    assert.match(all, /timing\.physics_ms/, topic);
    assert.match(all, /stations\[\]\.timing/, topic);
  }
  for (const topic of ["scripts", "physics-at-scale"]) assert.match(EXPLAIN[topic].check, /timing\.script_ms/, topic);
  // Anywhere else the report's top-level process_ms or physics_ms is named, it is named as what not to read.
  for (const [topic, e] of Object.entries(EXPLAIN)) {
    for (const sentence of `${e.text} ${e.check ?? ""}`.split(/(?<=\.) /)) {
      if (/(?<!timing\.)\b(?:process_ms|physics_ms)\b/.test(sentence)) assert.match(sentence, /^Not the report's top-level/, `${topic}: ${sentence}`);
    }
  }
});

test("bench and census pass the method they force as --go-renderer, for Godot 4.3's probe (it cannot see --rendering-method)", { skip: posix }, async () => {
  const { census } = await import("../src/census.mjs");
  const t = tempProject();
  const bin = mkdtempSync(join(tmpdir(), "go-bin-"));
  try {
    const log = join(bin, "args.log");
    const canned = join(bin, "report.json");
    writeFileSync(canned, JSON.stringify(report({ stations: [parts(10, { gpu: 9, script: 2, render: 2 })] })));
    const godot = join(bin, "godot");
    writeFileSync(godot, `#!/bin/sh\n: > "${log}"\nfor a in "$@"; do\n  echo "$a" >> "${log}"\n  case "$a" in\n    --go-probe=*) cp "${canned}" "\${a#--go-probe=}" ;;\n    --go-census=*) printf '{"version":1,"nodes":1}' > "\${a#--go-census=}" ;;\n  esac\ndone\nexit 0\n`);
    chmodSync(godot, 0o755);
    mkdirSync(join(t.dir, ".godot", "imported"), { recursive: true });
    writeFileSync(join(t.dir, "main.tscn"), '[gd_scene format=3]\n\n[node name="Main" type="Node3D"]\n');
    writeFileSync(join(t.dir, "route.json"), JSON.stringify({ mode: "stations", stations: [{ pos: [0, 2, 0] }] }));
    const args = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
    const user = (list) => list.slice(list.indexOf("--") + 1);

    await toolByName.get("optimizer_bench").handler({ project: t.dir, label: "mobile", godot, headless: true, route: "route.json", renderer: "mobile" });
    let a = args();
    assert.deepEqual(a.slice(a.indexOf("--rendering-method"), a.indexOf("--rendering-method") + 2), ["--rendering-method", "mobile"]);
    assert.ok(a.indexOf("--rendering-method") < a.indexOf("--"), "the engine's option comes before --");
    assert.ok(user(a).includes("--go-renderer=mobile"), "and the probe's copy after it");
    await toolByName.get("optimizer_bench").handler({ project: t.dir, label: "plain", godot, headless: true, route: "route.json" });
    a = args();
    assert.ok(!a.includes("--rendering-method") && !a.some((x) => x.startsWith("--go-renderer")), "no method forced: none passed");

    await census({ project: t.dir, godot, headless: true, seconds: 0, frames: 1, renderer: "gl_compatibility" });
    a = args();
    assert.ok(a.indexOf("--rendering-method") < a.indexOf("--") && a[a.indexOf("--rendering-method") + 1] === "gl_compatibility");
    assert.ok(user(a).includes("--go-renderer=gl_compatibility"));
  } finally {
    t.cleanup();
    rmSync(bin, { recursive: true, force: true });
  }
});
