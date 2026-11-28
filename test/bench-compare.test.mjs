// Bench, compare and import without Godot: fake reports for the verdicts, fake Godot scripts for the processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bench, compare, findGodot, importProject, routeFor, runProcess } from "../src/bench.mjs";
import { OptimizerError, Project } from "../src/project.mjs";
import { encodePng } from "../src/png.mjs";
import { demo } from "./helpers.mjs";

const posix = process.platform === "win32" ? "shell scripts as fake Godot binaries need a POSIX shell" : false;
const SETTINGS = 'config_version=5\n\n[application]\n\nconfig/name="Bench test"\nrun/main_scene="res://main.tscn"\n';

function tempProject() {
  const dir = mkdtempSync(join(tmpdir(), "go-bench-"));
  writeFileSync(join(dir, "project.godot"), SETTINGS);
  return { dir, project: new Project(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A report in the shape the probe writes, with one station per entry of `shades` (a flat screenshot each). */
function fakeRun(dir, label, { frame_ms = { p50: 10, p95: 12, p99: 14, max: 20 }, hitches = 0, draws = 1000, mode = "stations", shades = [], size = 16, stations } = {}) {
  const bench = join(dir, ".gameoptimizer", "bench");
  mkdirSync(join(bench, label), { recursive: true });
  const report = { version: 1, renderer: "forward_plus", adapter: "Test GPU", resolution: [1920, 1080], mode, frames: 300, frame_ms, hitch_count: hitches, monitors: { draw_calls: { avg: draws, max: draws * 1.5 }, nodes: { avg: 3000, max: 3100 } }, stations: stations ?? [] };
  shades.forEach((shade, i) => {
    const shot = `station_00${i}.png`;
    writeFileSync(join(bench, label, shot), encodePng(size, size, Buffer.alloc(size * size * 4, shade)));
    report.stations.push({ index: i, frame_ms: { p50: frame_ms.p50 }, draw_calls: draws, primitives: 1000, shot });
  });
  writeFileSync(join(bench, `${label}.json`), JSON.stringify(report));
}

const metric = (c, name) => c.metrics.find((m) => m.metric === name);

test("compare: a change from 0 is a change, with no percentage; 0 to 0 stays the same", () => {
  const t = tempProject();
  try {
    fakeRun(t.dir, "baseline", { hitches: 0, draws: 0, shades: [100] });
    fakeRun(t.dir, "hitchy", { hitches: 25, draws: 1000, shades: [100] });
    let c = compare(t.project, "baseline", "hitchy");
    assert.deepEqual(metric(c, "hitches"), { metric: "hitches", before: 0, after: 25, change_percent: null, verdict: "worse" });
    assert.deepEqual([metric(c, "draw calls (avg)").change_percent, metric(c, "draw calls (avg)").verdict], [null, "worse"]);
    // The frame times are the same; the verdict still names the new hitches and does not say "keep it".
    assert.equal(c.performance, "same");
    assert.match(c.verdict, /more hitches \(0 -> 25\)/);
    assert.doesNotMatch(c.verdict, /no measurable change|improvement/);

    fakeRun(t.dir, "calm", { hitches: 0, draws: 0, shades: [100] });
    c = compare(t.project, "baseline", "calm");
    assert.deepEqual(metric(c, "hitches"), { metric: "hitches", before: 0, after: 0, change_percent: 0, verdict: "same" });
    assert.equal(c.verdict, "no measurable change");

    // Down from a baseline above 0 keeps its percentage.
    fakeRun(t.dir, "base3", { hitches: 4, shades: [100] });
    c = compare(t.project, "base3", "calm");
    assert.deepEqual([metric(c, "hitches").change_percent, metric(c, "hitches").verdict], [-100, "better"]);
  } finally {
    t.cleanup();
  }
});

test("compare: p50 better but p99 much worse is 'mixed', never 'no measurable change' or 'faster or equal'", () => {
  const t = tempProject();
  try {
    fakeRun(t.dir, "baseline", { frame_ms: { p50: 10, p95: 12, p99: 14, max: 20 }, shades: [100] });
    fakeRun(t.dir, "mixed", { frame_ms: { p50: 8, p95: 11.9, p99: 30, max: 60 }, shades: [100] });
    let c = compare(t.project, "baseline", "mixed");
    assert.equal(c.performance, "mixed");
    assert.match(c.verdict, /^mixed: faster at p50 but slower at p99/);
    assert.match(c.verdict, /undo/);
    assert.doesNotMatch(c.verdict, /no measurable change|improvement|faster or equal/);

    // Mixed with a changed picture says both, and still not "faster or equal".
    fakeRun(t.dir, "mixed-look", { frame_ms: { p50: 8, p95: 11.9, p99: 30, max: 60 }, shades: [250] });
    c = compare(t.project, "baseline", "mixed-look");
    assert.equal(c.visual, "changed");
    assert.match(c.verdict, /^mixed: .*the picture changed/);
    assert.doesNotMatch(c.verdict, /faster or equal/);
  } finally {
    t.cleanup();
  }
});

test("compare: without pictures to compare the verdict says so and a warning gives the reason", () => {
  const t = tempProject();
  try {
    const fast = { p50: 7, p95: 8, p99: 10, max: 14 };
    // Stations without screenshots (a headless run, or no display).
    fakeRun(t.dir, "baseline", { stations: [{ index: 0, frame_ms: { p50: 10 }, draw_calls: 1000, primitives: 1000 }] });
    fakeRun(t.dir, "headless-after", { frame_ms: fast, stations: [{ index: 0, frame_ms: { p50: 7 }, draw_calls: 1000, primitives: 1000 }] });
    let c = compare(t.project, "baseline", "headless-after");
    assert.equal(c.performance, "better");
    assert.equal(c.visual, "not compared");
    assert.doesNotMatch(c.verdict, /picture unchanged|improvement/);
    assert.match(c.verdict, /^faster, but the picture was not compared \(neither run has screenshots/);
    assert.equal(c.warnings.filter((w) => /^Picture not compared/.test(w)).length, 1);

    // Fly mode takes no screenshots.
    fakeRun(t.dir, "fly-base", { mode: "fly" });
    fakeRun(t.dir, "fly-after", { mode: "fly", frame_ms: fast });
    c = compare(t.project, "fly-base", "fly-after");
    assert.match(c.verdict, /not compared \(both runs are in fly mode/);
    assert.ok(c.warnings.some((w) => /fly mode, which takes no screenshots/.test(w)));

    // Only the baseline has screenshots: the run without them is named.
    fakeRun(t.dir, "shots", { shades: [100] });
    c = compare(t.project, "shots", "headless-after");
    assert.match(c.verdict, /headless-after has no screenshots/);

    // Screenshots of different sizes cannot be compared.
    fakeRun(t.dir, "small", { frame_ms: fast, shades: [100], size: 8 });
    c = compare(t.project, "shots", "small");
    assert.match(c.verdict, /cannot be compared: sizes differ/);

    // No change in frame times: still not a silent "no measurable change".
    fakeRun(t.dir, "same-headless", { stations: [{ index: 0, frame_ms: { p50: 10 }, draw_calls: 1000, primitives: 1000 }] });
    c = compare(t.project, "baseline", "same-headless");
    assert.match(c.verdict, /^no measurable change; the picture was not compared/);

    // A baseline in another mode than the run is not comparable at all.
    c = compare(t.project, "fly-base", "shots");
    assert.ok(c.warnings.some((w) => /differ in mode \(fly and stations\)/.test(w)));
  } finally {
    t.cleanup();
  }
});

test("compare: quiet when it is right (an improvement with the picture compared, a plain regression)", () => {
  const t = tempProject();
  try {
    fakeRun(t.dir, "baseline", { hitches: 3, shades: [100, 120] });
    fakeRun(t.dir, "better", { frame_ms: { p50: 7, p95: 8, p99: 10, max: 14 }, hitches: 1, shades: [100, 121] });
    let c = compare(t.project, "baseline", "better");
    assert.equal(c.verdict, "improvement, picture unchanged");
    assert.deepEqual(c.warnings, []);
    fakeRun(t.dir, "slower", { frame_ms: { p50: 14, p95: 16, p99: 20, max: 30 }, hitches: 3, shades: [100, 120] });
    c = compare(t.project, "baseline", "slower");
    assert.equal(c.verdict, "regression: undo the last step or tune it");
    fakeRun(t.dir, "look", { frame_ms: { p50: 7, p95: 8, p99: 10, max: 14 }, hitches: 3, shades: [100, 250] });
    c = compare(t.project, "baseline", "look");
    assert.equal(c.verdict, "faster or equal, but the picture changed: look at the screenshots of the stations listed");
    assert.deepEqual(c.warnings, []);
  } finally {
    t.cleanup();
  }
});

// ---- processes ------------------------------------------------------------------------------------------------

function script(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** Live (not zombie) processes whose command line contains `marker`. */
function alive(marker) {
  const r = spawnSync("ps", ["-A", "-o", "pid=,stat=,args="], { encoding: "utf8" });
  return r.stdout.split("\n").filter((l) => l.includes(marker) && !/^\s*\d+\s+Z/.test(l) && !l.includes("ps -A"));
}

/** A shell line that hangs for 30 s as a process whose command line carries `marker`, so `alive` can see it. */
const hangAs = (marker) => `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)" ${marker}-godot`;

/** Kills what a test left behind: the processes with `marker` and their children. */
function reap(marker) {
  const pids = alive(marker).map((l) => Number(l.trim().split(/\s+/)[0]));
  const table = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  for (const [pid, ppid] of table) if (pids.includes(ppid)) pids.push(pid);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

test("runProcess: a timeout stops the command and everything it started, and resolves right away", { skip: posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "go-proc-"));
  const marker = `hang-${process.pid}-${Date.now()}`;
  try {
    // Like xvfb-run: a wrapper that runs Godot as its own child and waits for it. Godot is two levels down.
    const wrapper = script(dir, "wrapper.sh", '"$@" 2>&1\nexit $?');
    const hang = script(dir, `${marker}.sh`, `echo started\n${hangAs(marker)}\necho finished`);
    const t0 = Date.now();
    const r = await runProcess(wrapper, [hang], { timeoutMs: 500 });
    const took = Date.now() - t0;
    assert.equal(r.timedOut, true);
    assert.ok(took < 4000, `resolved after ${took} ms`);
    assert.match(r.out, /started/);
    assert.doesNotMatch(r.out, /finished/);
    await new Promise((ok) => setTimeout(ok, 1500));
    assert.deepEqual(alive(marker), [], "neither the script nor the process it started is left behind");
  } finally {
    reap(marker);
    rmSync(dir, { recursive: true, force: true });
  }
});

const xvfb = process.platform === "linux" && spawnSync("sh", ["-c", "command -v xvfb-run"]).status === 0 ? false : "needs xvfb-run on Linux";

test("runProcess: under the real xvfb-run a timeout stops Godot and Xvfb", { skip: xvfb, timeout: 30_000 }, async () => {
  // The marker is in the folder name: the hanging script and this run's Xvfb (-auth <folder>/Xauthority) carry it.
  const marker = `go-xvfb-${process.pid}-${Date.now()}`;
  const dir = join(tmpdir(), marker);
  mkdirSync(dir);
  try {
    const hang = script(dir, "godot-hang.sh", `echo started\n${hangAs(marker)}\necho finished`);
    const t0 = Date.now();
    const r = await runProcess("xvfb-run", ["-a", "-f", join(dir, "Xauthority"), hang], { timeoutMs: 1500 });
    assert.equal(r.timedOut, true);
    assert.ok(Date.now() - t0 < 6000, `resolved after ${Date.now() - t0} ms`);
    assert.match(r.out, /started/);
    await new Promise((ok) => setTimeout(ok, 1500));
    assert.deepEqual(alive(marker), [], "neither the script nor Xvfb is left behind");
  } finally {
    reap(marker);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runProcess: output held open by a process the command left behind does not hang it", { skip: posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "go-proc-"));
  const marker = `linger-${process.pid}-${Date.now()}`;
  try {
    const linger = script(dir, `${marker}.sh`, "sleep 30");
    const cmd = script(dir, "leaves.sh", `"${linger}" &\necho done\nexit 0`);
    const t0 = Date.now();
    const r = await runProcess(cmd, [], { timeoutMs: 20_000 });
    assert.ok(Date.now() - t0 < 6000, `resolved after ${Date.now() - t0} ms`);
    assert.deepEqual([r.code, r.timedOut, r.out.trim()], [0, false, "done"]);
  } finally {
    reap(marker);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runProcess: a command that cannot start resolves with code -1 and the error, it never throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "go-proc-"));
  try {
    for (const [cmd, args] of [[join(dir, "missing-godot"), []], [dir, []], [process.execPath, ["-e", "1", "a\0b"]]]) {
      const r = await runProcess(cmd, args, { timeoutMs: 5000 });
      assert.equal(r.code, -1, cmd);
      assert.equal(r.timedOut, false);
      assert.ok(r.error, `${cmd}: ${r.out}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- import ---------------------------------------------------------------------------------------------------

test("importProject: ok only when Godot ran and exited 0; the project settings are put back", { skip: posix }, async () => {
  const t = tempProject();
  const bin = mkdtempSync(join(tmpdir(), "go-bin-"));
  try {
    const fail = script(bin, "godot-fail", 'echo "Error: unknown option --headless" >&2\nexit 255');
    let r = await importProject(t.project, fail);
    assert.equal(r.ok, false);
    assert.equal(r.exit_code, 255);
    assert.match(r.reason, /exited with code 255/);
    assert.match(r.output_tail, /unknown option --headless/);
    assert.equal(readFileSync(join(t.dir, "project.godot"), "utf8"), SETTINGS);

    r = await importProject(t.project, join(bin, "not-there"));
    assert.equal(r.ok, false);
    assert.match(r.reason, /could not be started/);

    r = await importProject(t.project, script(bin, "godot-slow", "sleep 20"), { timeoutMs: 300 });
    assert.deepEqual([r.ok, r.timed_out], [false, true]);
    assert.match(r.reason, /did not finish the import/);

    r = await importProject(t.project, script(bin, "godot-ok", 'echo "Importing..."\nexit 0'));
    assert.deepEqual(r, { ok: true, exit_code: 0, timed_out: false, errors: [] });
    assert.equal(readFileSync(join(t.dir, "project.godot"), "utf8"), SETTINGS);
  } finally {
    t.cleanup();
    rmSync(bin, { recursive: true, force: true });
  }
});

// ---- finding Godot --------------------------------------------------------------------------------------------

test("findGodot: a given path that is wrong is an error, never a silent fall back to PATH", { skip: posix }, () => {
  const bin = mkdtempSync(join(tmpdir(), "go-bin-"));
  try {
    const onPath = script(bin, "godot", "exit 0");
    const env = { PATH: bin };
    assert.equal(findGodot(undefined, env), onPath);
    assert.equal(findGodot("godot", env), onPath, "a bare name is looked up on PATH");
    const err = (fn, re) => assert.throws(fn, (e) => e instanceof OptimizerError && re.test(e.message));
    err(() => findGodot("/opt/godot-4.5/godot", env), /not found at \/opt\/godot-4\.5\/godot\./);
    err(() => findGodot(bin, env), /that is a folder, not the binary/);
    err(() => findGodot("godot9", env), /not found on PATH as godot9/);
    err(() => findGodot(undefined, { ...env, GODOT: "/nope/godot" }), /\/nope\/godot \(from GODOT\)/);
    assert.throws(() => findGodot(undefined, { ...env, GODOT_BIN: "/nope/godot" }), (e) => /GODOT_BIN is set but does not name a Godot 4 binary/.test(e.hint));
    // A plugin setting left blank is not a path.
    assert.equal(findGodot(undefined, { ...env, GODOT: "${user_config.godot}" }), onPath);
    assert.equal(findGodot("  ", env), onPath);
    const plain = join(bin, "godot-plain");
    writeFileSync(plain, "#!/bin/sh\n");
    chmodSync(plain, 0o644);
    err(() => findGodot(plain, env), /is not executable/);
    // A macOS app bundle names the binary inside it.
    const app = join(bin, "Godot.app");
    mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
    err(() => findGodot(app, env), /folder/);
    const inside = script(join(app, "Contents", "MacOS"), "Godot", "exit 0");
    assert.equal(findGodot(app, env), inside);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("findGodot on Windows: never a .cmd, which Node cannot start without a shell", () => {
  const bin = mkdtempSync(join(tmpdir(), "go-bin-"));
  try {
    writeFileSync(join(bin, "godot.cmd"), "@echo off\r\n");
    assert.throws(() => findGodot(undefined, { PATH: bin }, "win32"), /Godot was not found\./);
    assert.throws(() => findGodot(join(bin, "godot.cmd"), { PATH: bin }, "win32"), /batch file/);
    writeFileSync(join(bin, "godot.exe"), "");
    assert.equal(findGodot(undefined, { PATH: bin }, "win32"), join(bin, "godot.exe"));
    assert.equal(findGodot("godot", { PATH: bin }, "win32"), join(bin, "godot.exe"));
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

// ---- routes and mode ------------------------------------------------------------------------------------------

test("routeFor: one fly run does not make fly the default; the shared route stays in stations mode", () => {
  const d = demo({ trees: 30, rocks: 20, houses: 4, lamps: 2, fences: 10, extent: 300, textureSize: 16 });
  try {
    const p = new Project(d.dir);
    const fly = routeFor(p, p.mainScene, { mode: "fly" });
    assert.equal(fly.route.mode, "fly");
    assert.equal(JSON.parse(readFileSync(fly.file, "utf8")).mode, "fly");
    const again = routeFor(p, p.mainScene, {});
    assert.equal(again.route.mode, "stations");
    assert.equal(JSON.parse(readFileSync(again.file, "utf8")).mode, "stations");
    assert.notEqual(again.file, fly.file);
    assert.deepEqual(again.route.stations, fly.route.stations, "the same views in both modes");
    // A cached route that an older version wrote in fly mode is measured in the mode asked for.
    writeFileSync(again.file, JSON.stringify({ ...again.route, mode: "fly" }));
    assert.equal(routeFor(p, p.mainScene, {}).route.mode, "stations");
  } finally {
    d.cleanup();
  }
});

/** A fake Godot for bench: keeps a copy of the route it was given and writes a minimal report. */
function benchGodot(bin, { importExit = 0 } = {}) {
  return script(
    bin,
    "godot",
    `for a in "$@"; do
  case "$a" in
    --import) exit ${importExit} ;;
    --go-probe=*) out="\${a#--go-probe=}" ;;
    --go-route=*) route="\${a#--go-route=}" ;;
  esac
done
echo run >> "${join(bin, "runs.log")}"
[ -n "$route" ] && cp "$route" "${join(bin, "route-seen.json")}"
printf '{"version":1,"mode":"stations","frames":1,"frame_ms":{"p50":1,"p95":1,"p99":1,"max":1},"hitch_count":0,"stations":[],"warnings":[]}' > "$out"
exit 0`,
  );
}

test("bench: a given route is checked first, resolved against the project, and measured in the mode asked for", { skip: posix }, async () => {
  const t = tempProject();
  const bin = mkdtempSync(join(tmpdir(), "go-bin-"));
  try {
    const godot = benchGodot(bin);
    mkdirSync(join(t.dir, ".godot", "imported"), { recursive: true });
    mkdirSync(join(t.dir, "routes"));
    const stations = [{ pos: [0, 2, 0], look_at: [10, 2, 0] }, { pos: [50, 2, 0], look_at: [60, 2, 0] }];
    writeFileSync(join(t.dir, "routes", "mine.json"), JSON.stringify({ stations }));
    writeFileSync(join(t.dir, "routes", "flown.json"), JSON.stringify({ mode: "fly", stations }));
    const seen = () => JSON.parse(readFileSync(join(bin, "route-seen.json"), "utf8"));
    const run = (o) => bench(t.dir, { godot, headless: true, frames: 1, warmup: 0, ...o });

    // A route that names no mode is measured in the default, stations (the probe itself would fly it).
    await run({ label: "r1", route: "routes/mine.json" });
    assert.equal(seen().mode, "stations");
    await run({ label: "r2", route: "routes/mine.json", mode: "fly" });
    assert.equal(seen().mode, "fly");
    await run({ label: "r3", route: "routes/flown.json" });
    assert.equal(seen().mode, "fly");
    await run({ label: "r4", route: "res://routes/flown.json", mode: "stations" });
    assert.equal(seen().mode, "stations");
    assert.deepEqual(seen().stations, stations);
    // The user's files are left as they were.
    assert.deepEqual(JSON.parse(readFileSync(join(t.dir, "routes", "mine.json"), "utf8")), { stations });
    assert.equal(readFileSync(join(t.dir, "project.godot"), "utf8"), SETTINGS);

    // A wrong route fails before Godot starts, and the report of that label is kept.
    const runs = readFileSync(join(bin, "runs.log"), "utf8");
    const kept = readFileSync(join(t.dir, ".gameoptimizer", "bench", "r1.json"), "utf8");
    await assert.rejects(run({ label: "r1", route: "routes/typo.json" }), (e) => e instanceof OptimizerError && /route file routes\/typo\.json was not found/.test(e.message));
    writeFileSync(join(t.dir, "routes", "empty.json"), JSON.stringify({ mode: "stations", stations: [] }));
    await assert.rejects(run({ label: "r1", route: "routes/empty.json" }), /has no stations/);
    writeFileSync(join(t.dir, "routes", "broken.json"), "{ not json");
    await assert.rejects(run({ label: "r1", route: "routes/broken.json" }), /cannot be read/);
    await assert.rejects(run({ label: "r1", route: "routes/mine.json", mode: "orbit" }), /mode must be one of stations, fly/);
    assert.equal(readFileSync(join(bin, "runs.log"), "utf8"), runs, "Godot was not started");
    assert.equal(readFileSync(join(t.dir, ".gameoptimizer", "bench", "r1.json"), "utf8"), kept);
  } finally {
    t.cleanup();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("bench: an import that fails before the run is a warning of the run, not silence", { skip: posix }, async () => {
  const t = tempProject();
  const bin = mkdtempSync(join(tmpdir(), "go-bin-"));
  try {
    const godot = benchGodot(bin, { importExit: 3 });
    mkdirSync(join(t.dir, "routes"));
    writeFileSync(join(t.dir, "routes", "one.json"), JSON.stringify({ stations: [{ pos: [0, 2, 0] }] }));
    const r = await bench(t.dir, { godot, headless: true, frames: 1, warmup: 0, label: "after-textures", route: "routes/one.json", reimport: true });
    assert.equal(r.imported.ok, false);
    assert.equal(r.imported.exit_code, 3);
    assert.ok(r.report.warnings.some((w) => /import before the run failed \(Godot exited with code 3\)/.test(w)), JSON.stringify(r.report.warnings));
    assert.ok(JSON.parse(readFileSync(r.file, "utf8")).warnings.some((w) => /import before the run failed/.test(w)));
    assert.ok(existsSync(join(bin, "route-seen.json")), "the run itself still ran");
  } finally {
    t.cleanup();
    rmSync(bin, { recursive: true, force: true });
  }
});
