// Measuring: runs the game with the probe on a fixed camera route, saves the report, and compares two reports
// (frame times, hitches, draw calls, memory, and the screenshots of every station pixel by pixel).
import { spawnSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, copyFileSync, statSync, accessSync, constants } from "node:fs";
import { join, delimiter, resolve, basename, isAbsolute } from "node:path";
import { Project, OptimizerError } from "./project.mjs";
import { World } from "./world.mjs";
import { buildCostMap, routeFromCostMap } from "./costmap.mjs";
import { editProjectSettings } from "./fix/settings.mjs";
import { RUNTIME_DIR } from "./fix/install.mjs";
import { decodePng } from "./png.mjs";

const WITHOUT_GODOT = "The audit, the cost map and every fix work without Godot; only measuring needs it.";
const GODOT_HINT = `Pass \`godot\` with the path of the Godot 4 binary, or set the GODOT environment variable. ${WITHOUT_GODOT}`;
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The binary inside a macOS app bundle (Godot.app/Contents/MacOS/Godot), or null. */
function appBinary(dir) {
  let name = "Godot";
  try {
    name = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(readFileSync(join(dir, "Contents", "Info.plist"), "utf8"))?.[1] ?? name;
  } catch {
    /* no Info.plist: Godot's own name */
  }
  const file = join(dir, "Contents", "MacOS", name);
  return isFile(file) ? file : null;
}

/** The Godot binary a value names: a file, a macOS .app bundle, or a bare name on PATH. Throws with the reason. */
function godotAt(value, from, env, platform) {
  const label = from === "godot" ? value : `${value} (from ${from})`;
  const hint = from === "godot" ? GODOT_HINT : `${from} is set but does not name a Godot 4 binary: fix it, or unset it to use godot on PATH. ${WITHOUT_GODOT}`;
  // A batch file cannot be started without a shell (Node refuses it since the fix of CVE-2024-27980).
  if (platform === "win32" && /\.(cmd|bat)$/i.test(value)) throw new OptimizerError(`${label} is a batch file, which cannot be started directly.`, "Give the path of the Godot .exe instead.");
  let file = null;
  if (isFile(value)) file = resolve(value);
  else if (/\.app[\/\\]?$/i.test(value) && existsSync(value)) file = appBinary(resolve(value));
  else if (!/[\/\\]/.test(value)) {
    const names = platform === "win32" && !/\.exe$/i.test(value) ? [value + ".exe", value] : [value];
    for (const dir of (env.PATH ?? "").split(platform === "win32" ? ";" : delimiter)) for (const n of names) if (!file && dir && isFile(join(dir, n))) file = join(dir, n);
  }
  if (!file) {
    const why = existsSync(value) ? `at ${label}: that is a folder, not the binary` : /[\/\\]/.test(value) ? `at ${label}` : `on PATH as ${label}`;
    throw new OptimizerError(`Godot was not found ${why}.`, hint);
  }
  if (platform !== "win32") {
    try {
      accessSync(file, constants.X_OK);
    } catch {
      throw new OptimizerError(`${label} is not executable.`, `Make it executable (chmod +x ${file}), or point to the Godot 4 binary.`);
    }
  }
  return file;
}

/**
 * The Godot binary to run: `explicit`, else GODOT, GODOT_BIN or GODOT4, else godot on PATH. The first of those that
 * is set decides: a path that is wrong is an error, never a silent fall back to another Godot on PATH.
 */
export function findGodot(explicit, env = process.env, platform = process.platform) {
  const given = (v) => typeof v === "string" && v.trim() !== "" && !v.includes("${");
  for (const [from, c] of [["godot", explicit], ["GODOT", env.GODOT], ["GODOT_BIN", env.GODOT_BIN], ["GODOT4", env.GODOT4]]) {
    if (given(c)) return godotAt(c.trim(), from, env, platform);
  }
  const names = platform === "win32" ? ["godot.exe", "godot4.exe"] : ["godot", "godot4", "godot-4"];
  for (const dir of (env.PATH ?? "").split(platform === "win32" ? ";" : delimiter)) for (const n of names) if (dir && isFile(join(dir, n))) return join(dir, n);
  throw new OptimizerError("Godot was not found.", GODOT_HINT);
}

/** The processes below `roots` (children, their children, ...), from /proc on Linux and from ps elsewhere. */
function descendants(roots) {
  const parent = new Map();
  if (process.platform === "linux") {
    let entries = [];
    try {
      entries = readdirSync("/proc");
    } catch {
      /* no /proc */
    }
    for (const d of entries) {
      if (!/^\d+$/.test(d)) continue;
      try {
        // "pid (comm) state ppid ...": comm may hold spaces and parentheses, so read from the last ")".
        const stat = readFileSync(`/proc/${d}/stat`, "utf8");
        parent.set(Number(d), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
      } catch {
        /* gone meanwhile */
      }
    }
  } else {
    const r = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
    for (const line of r.status === 0 ? r.stdout.split("\n") : []) {
      const [p, pp] = line.trim().split(/\s+/).map(Number);
      if (p) parent.set(p, pp);
    }
  }
  const children = new Map();
  for (const [p, pp] of parent) children.set(pp, [...(children.get(pp) ?? []), p]);
  const out = [];
  const stack = [...roots];
  while (stack.length) {
    for (const c of children.get(stack.pop()) ?? []) {
      if (out.includes(c)) continue;
      out.push(c);
      stack.push(c);
    }
  }
  return out;
}

/**
 * Stops a child and everything it started. Under xvfb-run, Godot and Xvfb are children of the wrapper, not of this
 * process: killing the wrapper alone leaves them running (and holding the output pipes). TERM goes to the processes
 * below the child first, so a wrapper sees its command end and cleans up after itself (Xvfb, its lock and temp
 * files); after `graceMs` KILL goes to whatever is left, the child included.
 */
function killTree(child, graceMs = 1000) {
  // A child that already ended may have its pid reused: never signal it.
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const r = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    if (r.status !== 0) child.kill("SIGKILL");
    return;
  }
  const send = (list, sig) => {
    for (const p of list) {
      try {
        process.kill(p, sig);
      } catch {
        /* already gone */
      }
    }
  };
  // Freeze the tree first, so nothing in it starts another process (that would escape) while it is stopped.
  const pids = [child.pid];
  for (let round = 0, fresh = pids; round < 5 && fresh.length; round++) {
    send(fresh, "SIGSTOP");
    fresh = descendants([child.pid]).filter((p) => !pids.includes(p));
    pids.push(...fresh);
  }
  if (graceMs <= 0) return send(pids, "SIGKILL");
  send(pids.length > 1 ? pids.slice(1) : pids, "SIGTERM");
  send(pids, "SIGCONT");
  setTimeout(() => send(new Set([...pids, ...descendants(pids)]), "SIGKILL"), graceMs);
}

// The processes runProcess is waiting for, so a bench that is stopped can stop them too.
const running = new Set();
function stopRunning() {
  for (const child of running) killTree(child, 0);
}

/**
 * Runs a command and collects its output. On timeout the whole process tree is stopped and the promise resolves
 * right away. A command that cannot be started gives code -1 and `error`, never a throw.
 */
export function runProcess(cmd, args, { timeoutMs = 600_000, env } = {}) {
  return new Promise((done) => {
    let child;
    try {
      child = spawn(cmd, args, { env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      // Thrown before a process exists, e.g. a .cmd file on Windows (EINVAL) or a NUL byte in an argument.
      done({ code: -1, out: String(e), timedOut: false, error: e.message });
      return;
    }
    running.add(child);
    let out = "";
    let timedOut = false;
    let exitCode = null;
    let grace = null;
    let finished = false;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(grace);
      running.delete(child);
      done(r);
    };
    const take = (d) => {
      out += d.toString();
      if (out.length > 400_000) out = out.slice(-200_000);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.on("error", (e) => {
      // Also emitted when a kill fails; only a process that never started ends the run here.
      if (child.pid === undefined) finish({ code: -1, out: out + String(e), timedOut: false, error: e.message });
    });
    // 'close' waits until every holder of the output pipes is gone. A process the child left behind can hold them
    // for ever, so a short while after the child itself ended its output counts as complete.
    child.on("exit", (code) => {
      exitCode = code;
      if (!timedOut) clearTimeout(timer); // its pid may be reused from now on: never signal it
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ code: exitCode ?? -1, out, timedOut });
      }, 2000);
    });
    child.on("close", (code) => finish({ code: code ?? exitCode ?? -1, out, timedOut }));
  });
}

const onPath = (name) => (process.env.PATH ?? "").split(delimiter).some((dir) => dir && isFile(join(dir, name)));

export function wrapDisplay(cmd, args, headless) {
  if (headless) return [cmd, ["--headless", ...args]];
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    if (onPath("xvfb-run")) return ["xvfb-run", ["-a", cmd, ...args]];
    return [cmd, ["--headless", ...args]];
  }
  return [cmd, args];
}

/** The last lines of a Godot run worth showing: errors first, then the end of the output. */
function outputTail(out) {
  const lines = out.split("\n").filter((l) => l.trim() && !/ALSA|snd_|audio/i.test(l));
  return [...lines.filter((l) => /^(SCRIPT ERROR|ERROR)/.test(l)).slice(0, 10), ...lines.slice(-15)].join("\n");
}

/**
 * Imports the project's assets (what the editor does on open). Godot compresses VRAM textures on the GPU by default;
 * without a real GPU (a build server, a container, an agent's sandbox) that step runs on a software Vulkan driver
 * and takes minutes per texture or never ends. So for the length of the import the CPU compressor is selected,
 * unless the project set the option itself. The imported files are the same format either way.
 */
export async function importProject(project, godot, { timeoutMs = 1_800_000, cpuCompress = true } = {}) {
  const file = join(project.root, "project.godot");
  const before = readFileSync(file, "utf8");
  const key = "rendering/textures/vram_compression/compress_with_gpu";
  const override = cpuCompress && project.setting(key) === undefined;
  if (override) writeFileSync(file, editProjectSettings(before, { [key]: false }));
  try {
    const r = await runProcess(godot, ["--headless", "--path", project.root, "--import"], { timeoutMs });
    const errors = r.out.split("\n").filter((l) => /^(ERROR|SCRIPT ERROR)/.test(l) && !/alsa|audio|pulse/i.test(l));
    // `--import` quits with exit code 0 once the first scan is done; anything else means it did not finish.
    const ok = !r.timedOut && r.code === 0;
    const limit = timeoutMs >= 120_000 ? `${Math.round(timeoutMs / 60_000)} min` : `${Math.round(timeoutMs / 1000)} s`;
    const reason = r.timedOut ? `Godot did not finish the import within ${limit}.` : r.error ? `Godot could not be started: ${r.error}.` : `Godot exited with code ${r.code}.`;
    return { ok, exit_code: r.code, timed_out: r.timedOut, errors: errors.slice(0, 20), ...(ok ? {} : { reason, output_tail: outputTail(r.out) }) };
  } finally {
    if (override) writeFileSync(file, before);
  }
}

const stateDir = (project) => join(project.root, ".gameoptimizer");

const MODES = ["stations", "fly"];
const ROUTE_SHAPE = 'A route is {"mode": "stations" or "fly", "stations": [{"pos": [x, y, z], "look_at": [x, y, z]}]}.';

/** Reads a route file and checks what the probe needs: at least one station with a position. */
function readRoute(file) {
  let route;
  try {
    route = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new OptimizerError(`The route ${file} cannot be read: ${e.message}`, ROUTE_SHAPE);
  }
  const station = (s) => Array.isArray(s?.pos) && s.pos.length >= 3 && s.pos.slice(0, 3).every((n) => typeof n === "number" && Number.isFinite(n));
  if (!route || typeof route !== "object" || !Array.isArray(route.stations) || !route.stations.some(station)) throw new OptimizerError(`The route ${file} has no stations with a position.`, ROUTE_SHAPE);
  if (route.mode !== undefined && !MODES.includes(route.mode)) throw new OptimizerError(`The route ${file} has mode ${JSON.stringify(route.mode)}.`, ROUTE_SHAPE);
  return route;
}

/**
 * The route in the mode asked for. The stations are the same in every mode; a route in another mode is copied with
 * the mode set (the probe flies a route that names no mode), so the file it came from keeps its own.
 */
function inMode(dir, file, route, mode) {
  if (route.mode === mode) return { file, route };
  const copy = join(dir, "routes", `${mode}-${basename(file)}`);
  const moded = { ...route, mode };
  mkdirSync(join(dir, "routes"), { recursive: true });
  writeFileSync(copy, JSON.stringify(moded, null, 1));
  return { file: copy, route: moded };
}

/**
 * The benchmark route of a scene: made once from the cost map and then reused, so every run sees the same views.
 * The shared file is written in stations mode; a run in another mode gets a copy, so it never changes the default.
 */
export function routeFor(project, scene, { regenerate = false, mode = "stations", viewDistance } = {}) {
  const dir = stateDir(project);
  const file = join(dir, "routes", scene.replace(/[\/\\]/g, "__") + ".json");
  if (existsSync(file) && !regenerate) return { ...inMode(dir, file, readRoute(file), mode), reused: true };
  const world = new World(project);
  const flat = world.flatten(scene);
  const map = buildCostMap(flat.objects, { viewDistance });
  const route = routeFromCostMap(map, { mode: "stations" });
  if (!route) return { file: null, route: null, reused: false };
  mkdirSync(join(dir, "routes"), { recursive: true });
  if (!existsSync(join(dir, ".gdignore"))) writeFileSync(join(dir, ".gdignore"), "");
  writeFileSync(file, JSON.stringify(route, null, 1));
  return { ...inMode(dir, file, route, mode), reused: false };
}

/** A route file the caller gave: res://, absolute, or relative to the project (else to the current folder). */
function givenRoute(project, value) {
  const candidates = value.startsWith("res://") ? [project.abs(value)] : isAbsolute(value) ? [value] : [join(project.root, value), resolve(value)];
  const file = candidates.find(isFile);
  if (!file) throw new OptimizerError(`The route file ${value} was not found.`, `Looked for ${[...new Set(candidates)].join(" and ")}. ${ROUTE_SHAPE}`);
  return { file: resolve(file), route: readRoute(file) };
}

/**
 * Runs the game with the probe and returns its report. Options: scene, label, frames, warmup, tier, route (a file),
 * mode ("stations" or "fly"), headless, resolution "WxH", renderer, godot, shots (default true), importFirst.
 */
export async function bench(root, options = {}) {
  const project = root instanceof Project ? root : new Project(root);
  if (options.mode !== undefined && !MODES.includes(options.mode)) throw new OptimizerError(`mode must be one of ${MODES.join(", ")}, got ${JSON.stringify(options.mode)}.`);
  const godot = findGodot(options.godot);
  const scene = options.scene ? project.rel(options.scene) : project.mainScene;
  if (!scene) throw new OptimizerError("No scene to measure.", "Pass `scene`, or set a main scene in the project.");
  const dir = stateDir(project);
  // The route first, so a wrong route file fails before a report is replaced or Godot is started. The mode applies
  // to every run: a given route that names no mode is measured in the default (stations), and `mode` overrides it.
  let routeFile = null;
  if (typeof options.route === "string" && options.route.trim()) {
    const given = givenRoute(project, options.route.trim());
    routeFile = inMode(dir, given.file, given.route, options.mode ?? given.route.mode ?? "stations").file;
  } else if (options.route !== false) {
    routeFile = routeFor(project, scene, { mode: options.mode ?? "stations", regenerate: options.newRoute }).file;
  }
  mkdirSync(join(dir, "bench"), { recursive: true });
  if (!existsSync(join(dir, ".gdignore"))) writeFileSync(join(dir, ".gdignore"), "");
  const label = (options.label ?? `run-${readdirSync(join(dir, "bench")).filter((f) => f.endsWith(".json")).length + 1}`).replace(/[^A-Za-z0-9_.-]/g, "_");
  const out = join(dir, "bench", `${label}.json`);
  const shotsDir = join(dir, "bench", label);
  rmSync(out, { force: true });
  rmSync(shotsDir, { recursive: true, force: true });

  // The probe is an autoload. A project without the runtime kit gets it for the length of the run only.
  const probeTarget = join(project.root, "addons", "gameoptimizer", "go_probe.gd");
  // "Has the kit" means the whole kit: a lone probe file is a leftover of an interrupted run and is replaced.
  const hadProbe = existsSync(probeTarget) && existsSync(join(project.root, "addons", "gameoptimizer", "go_quality.gd"));
  const hadFolder = existsSync(join(project.root, "addons", "gameoptimizer"));
  const settingsFile = join(project.root, "project.godot");
  const settingsBefore = readFileSync(settingsFile, "utf8");
  const needAutoload = project.setting("autoload/GOProbe") === undefined;
  const staleAutoload = !needAutoload && !hadProbe; // left behind by an interrupted run
  const cleanup = [];
  const runCleanup = () => {
    for (const c of cleanup.splice(0).reverse()) {
      try {
        c();
      } catch {
        /* best effort */
      }
    }
  };
  // Also put the project back when this process is stopped mid-run.
  const onSignal = () => {
    stopRunning();
    runCleanup();
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    if (!hadProbe) {
      mkdirSync(join(project.root, "addons", "gameoptimizer"), { recursive: true });
      copyFileSync(join(RUNTIME_DIR, "go_probe.gd"), probeTarget);
      cleanup.push(() => rmSync(probeTarget, { force: true }), () => rmSync(probeTarget + ".uid", { force: true }));
      if (!hadFolder) cleanup.push(() => rmSync(join(project.root, "addons", "gameoptimizer"), { recursive: true, force: true }));
    }
    if (needAutoload) {
      writeFileSync(settingsFile, editProjectSettings(settingsBefore, { "autoload/GOProbe": "*res://addons/gameoptimizer/go_probe.gd" }));
      cleanup.push(() => writeFileSync(settingsFile, settingsBefore));
    } else if (staleAutoload) {
      cleanup.push(() => writeFileSync(settingsFile, editProjectSettings(settingsBefore, { "autoload/GOProbe": undefined })));
    }
    let imported = null;
    const notes = [];
    if (options.importFirst ?? (!existsSync(join(project.root, ".godot", "imported")) || options.reimport)) imported = await importProject(project, godot);
    if (imported && !imported.ok) {
      if (/could not be started/.test(imported.reason)) throw new OptimizerError(imported.reason, GODOT_HINT);
      notes.push(`The import before the run failed (${imported.reason.replace(/\.$/, "")}): this run may measure the assets as they were imported before. optimizer_import shows Godot's output.`);
    }
    const args = ["--path", project.root];
    if (options.renderer) args.push("--rendering-method", options.renderer);
    if (options.resolution) args.push("--resolution", options.resolution);
    // A fixed time step: every frame advances the game by the same amount whatever the machine's speed, so two
    // runs see the same animation, sun and physics state at the same frame. Frame times are still wall-clock.
    const fixedFps = options.fixedFps ?? 60;
    if (fixedFps > 0) args.push("--fixed-fps", String(fixedFps));
    args.push(`res://${scene}`, "--");
    args.push(`--go-probe=${out}`, `--go-frames=${options.frames ?? 300}`, `--go-warmup=${options.warmup ?? 30}`, "--go-wait-settled=1");
    if (routeFile) args.push(`--go-route=${routeFile}`);
    if (options.shots !== false && !options.headless) {
      mkdirSync(shotsDir, { recursive: true });
      args.push(`--go-shots=${shotsDir}`);
    }
    if (options.tier) args.push(`--go-tier=${options.tier}`);
    const [cmd, full] = wrapDisplay(godot, args, options.headless);
    if (!options.headless && cmd === godot && full[0] === "--headless") notes.push("No display and no xvfb-run: Godot ran headless, so this run has no screenshots and no GPU numbers. Install xvfb (xvfb-run) or run where there is a display.");
    const started = Date.now();
    const r = await runProcess(cmd, full, { timeoutMs: options.timeoutMs ?? 900_000 });
    if (!existsSync(out)) {
      throw new OptimizerError(`The run wrote no report${r.timedOut ? " (timed out)" : ` (exit code ${r.code})`}.`, `${notes.length ? notes.join("\n") + "\n" : ""}Last output of Godot:\n${outputTail(r.out)}`);
    }
    const report = JSON.parse(readFileSync(out, "utf8"));
    if (notes.length) report.warnings = [...(Array.isArray(report.warnings) ? report.warnings : []), ...notes];
    const all = r.out.split("\n").filter((l) => /^(SCRIPT ERROR|ERROR)/.test(l) && !/alsa|audio|pulse|status < 0/i.test(l));
    // What the engine reports while it shuts down is kept apart from errors of the run itself.
    const atExit = (l) => /at exit|never freed|leaked at exit|still in use/.test(l);
    const scriptErrors = all.filter((l) => !atExit(l));
    const exitLeaks = all.filter(atExit).length;
    const result = { label, file: out, scene, seconds: Math.round((Date.now() - started) / 100) / 10, route: routeFile, shots: existsSync(shotsDir) ? shotsDir : null, imported, errors: [...new Set(scriptErrors)].slice(0, 15), exit_leak_messages: exitLeaks, report };
    writeFileSync(out, JSON.stringify({ ...report, label, route: routeFile, errors: result.errors }, null, 1));
    return result;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    runCleanup();
  }
}

export function loadReport(project, labelOrFile) {
  const candidates = [labelOrFile, join(stateDir(project), "bench", `${labelOrFile}.json`), join(stateDir(project), "bench", labelOrFile)];
  for (const c of candidates) if (c && existsSync(c) && c.endsWith(".json")) return { file: resolve(c), report: JSON.parse(readFileSync(c, "utf8")) };
  const have = existsSync(join(stateDir(project), "bench")) ? readdirSync(join(stateDir(project), "bench")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
  throw new OptimizerError(`No benchmark report "${labelOrFile}".`, have.length ? `Reports here: ${have.join(", ")}.` : "Run optimizer_bench first.");
}

/** Pixel comparison of two screenshots: the share of pixels that changed and the mean difference. */
export function diffShots(fileA, fileB, { tolerance = 24 } = {}) {
  const a = decodePng(readFileSync(fileA));
  const b = decodePng(readFileSync(fileB));
  if (a.width !== b.width || a.height !== b.height) return { comparable: false, reason: `sizes differ (${a.width}x${a.height} and ${b.width}x${b.height})` };
  let changed = 0;
  let sum = 0;
  const n = a.width * a.height;
  for (let i = 0; i < n; i++) {
    const k = i * 4;
    const d = Math.abs(a.data[k] - b.data[k]) + Math.abs(a.data[k + 1] - b.data[k + 1]) + Math.abs(a.data[k + 2] - b.data[k + 2]);
    sum += d;
    if (d > tolerance * 3) changed++;
  }
  return { comparable: true, changed_percent: Math.round((changed / n) * 10000) / 100, mean_difference: Math.round((sum / n / 3) * 100) / 100 };
}

// A change from 0 has no percentage (null); its verdict comes from the direction of the change.
const pct = (a, b) => (a > 0 ? Math.round(((b - a) / a) * 1000) / 10 : round(a) === round(b) ? 0 : null);

/** Why two runs have no pictures to compare, in words an agent can act on. */
function whyNoPictures(a, b, baseLabel, newLabel, stations) {
  if (a.mode === "fly" || b.mode === "fly") return `${a.mode === "fly" && b.mode === "fly" ? "both runs are" : `${a.mode === "fly" ? baseLabel : newLabel} is`} in fly mode, which takes no screenshots`;
  if (!stations.length) {
    const none = (r) => !(r.stations?.length > 0);
    return `${none(a) && none(b) ? "neither run has" : `${none(a) ? baseLabel : newLabel} has no`} stations`;
  }
  const unfit = stations.find((s) => s.picture && !s.picture.comparable);
  if (unfit) return `the screenshots cannot be compared: ${unfit.picture.reason}`;
  const shots = (r) => (r.stations ?? []).some((s) => s.shot);
  if (!shots(a) || !shots(b)) return `${!shots(a) && !shots(b) ? "neither run has" : `${!shots(a) ? baseLabel : newLabel} has no`} screenshots (headless, no display, or shots turned off)`;
  return "the screenshot files are missing";
}

/**
 * The verdict in words. Only "improvement, picture unchanged" means keep it: frame times better, nothing slower,
 * no more hitches, and the screenshots compared and the same.
 */
function verdictOf({ performance, visual, speed, hitches, unseen }) {
  if (performance === "worse") return "regression: undo the last step or tune it";
  const at = (v) => speed.filter((r) => r.verdict === v).map((r) => r.metric.replace("frame_ms ", "")).join(", ");
  const picture = visual === "changed" ? "the picture changed: look at the screenshots of the stations listed" : visual === "not compared" ? `the picture was not compared (${unseen})` : null;
  const also = picture ? `; ${picture}` : "";
  if (performance === "mixed") return `mixed: faster at ${at("better")} but slower at ${at("worse")}: look at the hitches and the slowest frames, then tune the last step or undo it${also}`;
  if (hitches?.verdict === "worse") return `${performance === "better" ? "faster" : "frame times the same"}, but more hitches (${hitches.before} -> ${hitches.after}): look at the hitches (where, and what was loading) before keeping the last step${also}`;
  if (visual === "changed") return "faster or equal, but the picture changed: look at the screenshots of the stations listed";
  if (visual === "not compared") return performance === "better" ? `faster, but ${picture}: check the picture before keeping the last step` : `no measurable change; ${picture}`;
  return performance === "better" ? "improvement, picture unchanged" : "no measurable change";
}

/**
 * Compares a run with a baseline. `performance` judges the frame time percentiles (better, same, worse, or mixed
 * when some got better and others worse); the verdict also weighs the hitches and whether the picture was compared.
 */
export function compare(project, baseLabel, newLabel, { noise = 5, visualLimit = 2.0 } = {}) {
  const A = loadReport(project, baseLabel);
  const B = loadReport(project, newLabel);
  const a = A.report;
  const b = B.report;
  const row = (name, x, y, lowerIsBetter = true) => {
    if (typeof x !== "number" || typeof y !== "number") return null;
    const change = pct(x, y);
    const moved = change === null || Math.abs(change) > noise;
    const verdict = !moved ? "same" : (y < x) === lowerIsBetter ? "better" : "worse";
    return { metric: name, before: round(x), after: round(y), change_percent: change, verdict };
  };
  const rows = [
    row("frame_ms p50", a.frame_ms?.p50, b.frame_ms?.p50),
    row("frame_ms p95", a.frame_ms?.p95, b.frame_ms?.p95),
    row("frame_ms p99", a.frame_ms?.p99, b.frame_ms?.p99),
    row("frame_ms max", a.frame_ms?.max, b.frame_ms?.max),
    row("hitches", a.hitch_count, b.hitch_count),
    row("draw calls (avg)", a.monitors?.draw_calls?.avg, b.monitors?.draw_calls?.avg),
    row("draw calls (max)", a.monitors?.draw_calls?.max, b.monitors?.draw_calls?.max),
    row("primitives (avg)", a.monitors?.primitives?.avg, b.monitors?.primitives?.avg),
    row("objects drawn (avg)", a.monitors?.objects?.avg, b.monitors?.objects?.avg),
    row("video memory MB (max)", a.monitors?.video_mem_mb?.max, b.monitors?.video_mem_mb?.max),
    row("texture memory MB (max)", a.monitors?.texture_mem_mb?.max, b.monitors?.texture_mem_mb?.max),
    row("nodes (max)", a.monitors?.nodes?.max, b.monitors?.nodes?.max),
    row("static memory MB (max)", a.monitors?.static_mem_mb?.max, b.monitors?.static_mem_mb?.max),
  ].filter(Boolean);
  // Stations: frame time and the picture.
  const stations = [];
  const dirA = A.file.replace(/\.json$/, "");
  const dirB = B.file.replace(/\.json$/, "");
  let worstVisual = 0;
  const count = Math.min(a.stations?.length ?? 0, b.stations?.length ?? 0);
  for (let i = 0; i < count; i++) {
    const sa = a.stations[i];
    const sb = b.stations[i];
    const st = { station: i, frame_ms_p50: [round(sa.frame_ms?.p50), round(sb.frame_ms?.p50)], draw_calls: [sa.draw_calls, sb.draw_calls], primitives: [sa.primitives, sb.primitives] };
    const fa = sa.shot && join(dirA, sa.shot);
    const fb = sb.shot && join(dirB, sb.shot);
    if (fa && fb && existsSync(fa) && existsSync(fb)) {
      try {
        st.picture = diffShots(fa, fb);
        if (st.picture.comparable) worstVisual = Math.max(worstVisual, st.picture.changed_percent);
      } catch (e) {
        st.picture = { comparable: false, reason: String(e.message ?? e) };
      }
    }
    stations.push(st);
  }
  const hasPictures = stations.some((s) => s.picture?.comparable);
  const speed = rows.filter((r) => r.metric.startsWith("frame_ms p"));
  const worse = speed.filter((r) => r.verdict === "worse").length;
  const better = speed.filter((r) => r.verdict === "better").length;
  const performance = worse > 0 && better === 0 ? "worse" : better > 0 && worse === 0 ? "better" : worse > 0 ? "mixed" : "same";
  const visual = !hasPictures ? "not compared" : worstVisual <= visualLimit ? "same" : "changed";
  const unseen = hasPictures ? null : whyNoPictures(a, b, baseLabel, newLabel, stations);
  const sameSetup = a.renderer === b.renderer && JSON.stringify(a.resolution) === JSON.stringify(b.resolution) && a.adapter === b.adapter;
  const warnings = [];
  if (!sameSetup) warnings.push("The two runs differ in renderer, resolution or GPU: the numbers are not comparable.");
  if (a.mode && b.mode && a.mode !== b.mode) warnings.push(`The two runs differ in mode (${a.mode} and ${b.mode}): they measured different things, so the numbers are not comparable. Measure again in the baseline's mode.`);
  if (/llvmpipe|lavapipe|swiftshader/i.test(String(b.adapter))) warnings.push("Software renderer: frame times show CPU-side and relative cost, not what a GPU will do. Draw calls, primitives, nodes and memory are exact.");
  if (unseen) warnings.push(`Picture not compared: ${unseen}. To check that the picture stayed the same, measure both runs in stations mode with a display (not headless).`);
  return {
    baseline: baseLabel,
    run: newLabel,
    performance,
    visual,
    worst_picture_change_percent: hasPictures ? worstVisual : null,
    verdict: verdictOf({ performance, visual, speed, hitches: rows.find((r) => r.metric === "hitches"), unseen }),
    metrics: rows,
    stations,
    warnings,
    shots: hasPictures ? { before: dirA, after: dirB } : null,
  };
}

const round = (v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v);
