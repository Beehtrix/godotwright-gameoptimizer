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
    // Godot 4.3 has no RenderingServer.get_current_rendering_method() and keeps --rendering-method from the scripts'
    // OS.get_cmdline_args(): the probe and GOQuality read the method that was forced from here.
    if (options.renderer) args.push(`--go-renderer=${options.renderer}`);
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
    // What bounds the frame, per station and for the run: kept in the report, so history and the audit can read it.
    // The probe cannot see --fixed-fps (the engine keeps it from OS.get_cmdline_args()), so it is added here.
    if (report.display && typeof report.display === "object") report.display.fixed_fps = fixedFps > 0 ? fixedFps : -1;
    report.bound = frameBound(report);
    const result = { label, file: out, scene, seconds: Math.round((Date.now() - started) / 100) / 10, route: routeFile, shots: existsSync(shotsDir) ? shotsDir : null, imported, errors: [...new Set(scriptErrors)].slice(0, 15), exit_leak_messages: exitLeaks, report };
    // How the run was started, which the probe cannot see: the scene launched (a boot or loading scene can change
    // to another before the end, and the probe reports the scene it ended in) and the --resolution asked for (null:
    // the window the project opens). optimizer_status repeats them for the run after a fix.
    writeFileSync(out, JSON.stringify({ ...report, label, route: routeFile, launched_scene: scene, requested_resolution: options.resolution ?? null, errors: result.errors }, null, 1));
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

// ---- what bounds the frame ------------------------------------------------------------------------------------
//
// The probe splits every frame: script_ms (the process step), physics_ms, render_cpu_ms (Godot's own CPU render
// time of the measured viewports and the frame setup), draw_ms (RenderingServer.draw on the main thread: the CPU
// render time plus waiting for the GPU and the display), gpu_ms (the GPU timestamps of the viewports) and probe_ms
// (the probe itself). CPU and GPU work in parallel, so the frame takes about as long as the busier of the two.

export const BOUNDS = ["gpu", "cpu-render", "script", "physics", "vsync", "unknown"];

// Software rasterizers that report as a GPU. RenderingDevice.DEVICE_TYPE_CPU (4) is what Vulkan reports for them;
// the Compatibility renderer always says DEVICE_TYPE_OTHER, so the adapter name is checked too.
const SOFTWARE_ADAPTER = /llvmpipe|lavapipe|softpipe|swiftshader|swrast|microsoft basic render/i;
const DEVICE_TYPE_CPU = 4;
const PIN_TOLERANCE = 0.04; // a frame within 4% of 1 or 2 refresh intervals is pinned to the display
const PIN_BUSY = 0.85; // ... when neither the CPU nor the GPU is busy for 85% of it
const EXPLAINED = 0.5; // the busier side must cover half the frame, or the frame goes somewhere unmeasured
const CLOSE = 0.9; // the other side within 10%: both matter
const PART_FLOOR_MS = 0.25; // a part moved when it changed by more than this and the noise margin

const BOUND_TEXT = {
  gpu: { name: "GPU-bound", advice: "settings and textures matter more than nodes (resolution and upscaling, shadows, lights, texture size and compression, LODs)", fixes: ["settings", "textures", "lods", "lights", "ranges"] },
  "cpu-render": { name: "CPU-bound in rendering", advice: "the number of objects and draw calls matters more than settings (visibility ranges, instancing, partition)", fixes: ["ranges", "instancing", "partition", "policy"] },
  script: { name: "script-bound", advice: "the game's _process code costs more than drawing: the script findings (optimizer_explain) matter more than settings or nodes", fixes: [] },
  physics: { name: "physics-bound", advice: "bodies, shapes and the physics tick matter more than drawing (the physics fix, simpler collision shapes, fewer active bodies)", fixes: ["physics"] },
  vsync: { name: "pinned to the refresh rate", advice: "the display paces the frame, so frame times cannot show a fix: compare the GPU and CPU parts and the draw calls, or turn vsync off in the graphics driver", fixes: [] },
  unknown: { name: "bound unknown", advice: "trust draw calls, primitives, nodes and memory; measure on a real GPU with a display for the verdict", fixes: [] },
};
const UNKNOWN_WHY = {
  headless: "headless: nothing is drawn, so there is no GPU time",
  "software renderer": "software renderer: the GPU's work runs on the CPU, so GPU and CPU time share the same cores and say nothing about a real GPU",
  "render thread": "rendering runs on its own thread (thread_model separate): the CPU parts overlap",
  "no timing": "the report has no frame timing (made by an older probe): measure again",
  "no GPU time": "no GPU time: the renderer gave no GPU timestamps (Compatibility on OpenGL ES, or the web)",
  unexplained: "most of the frame is outside the measured parts",
  "in draw": "the largest part of the frame is in RenderingServer.draw outside the measured viewports",
};
// The CPU parts in the order that wins a tie: [bound, part, name].
const CPU_PARTS = [
  ["script", "script", "script (_process, timers, tweens)"],
  ["physics", "physics", "physics (_physics_process and the physics step)"],
  ["cpu-render", "render_cpu", "rendering on the CPU (culling and draw calls)"],
];
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const ms = (v) => `${Math.round(v * 10) / 10} ms`;
const share = (v) => `${Math.round(v * 100)}%`;

/** What in the run's setup keeps the verdict from being known (headless, a software renderer, ...), or null. */
function setupOf(report) {
  const d = report?.display && typeof report.display === "object" ? report.display : {};
  let unknown = null;
  if (d.headless === true) unknown = "headless";
  else if (SOFTWARE_ADAPTER.test(String(report?.adapter ?? "")) || d.adapter_type === DEVICE_TYPE_CPU) unknown = "software renderer";
  else if (d.render_thread_separate === true) unknown = "render thread";
  else if (!report?.timing) unknown = "no timing";
  const intervals = [];
  if (num(d.refresh_hz) > 0) intervals.push({ ms: 1000 / d.refresh_hz, what: `the refresh rate (${Math.round(d.refresh_hz * 10) / 10} Hz)` });
  // With --fixed-fps the engine never sleeps for Engine.max_fps (main/main.cpp), so the cap paces nothing then.
  // bench() writes the fixed_fps it passed: the probe cannot see it (OS.get_cmdline_args() leaves it out).
  if (num(d.max_fps) > 0 && !(num(d.fixed_fps) > 0)) intervals.push({ ms: 1000 / d.max_fps, what: `the fps cap (Engine.max_fps ${d.max_fps})` });
  return { unknown, adapter: String(report?.adapter ?? ""), intervals };
}

/**
 * The bound of one frame, from the medians of a station or a run: `t` has frame_ms and the parts the probe
 * measures. Returns {bound, label, reason (unknown only), rule (in words, with the numbers that decided), shares
 * (of the frame time), ms}. The rules, first match wins: the setup (headless, a software renderer, a render thread,
 * no timing); no GPU time; the frame pinned to one or two refresh intervals (or the fps cap) while neither side is
 * busy for 85% of it (vsync); neither the GPU nor the main thread (script, physics and the whole draw) covers half of
 * the frame (unknown, unexplained: the rest is outside the engine); the time in the draw outside the measured
 * viewports (draw_ms - render_cpu_ms) beyond what waiting for the measured GPU explains (GPU work no viewport times,
 * the GPU fence, the present) at least the GPU's and the largest CPU part's (unknown, in draw); the GPU at least as
 * busy as the CPU (gpu); else the largest CPU part (cpu-render, script, physics).
 */
export function classifyFrame(t, setup) {
  const f = num(t?.frame_ms);
  const timed = f > 0 && num(t?.gpu_ms) !== null;
  const part = timed ? { gpu: t.gpu_ms, script: num(t.script_ms) ?? 0, physics: num(t.physics_ms) ?? 0, render_cpu: num(t.render_cpu_ms) ?? 0, draw: num(t.draw_ms) ?? 0, probe: num(t.probe_ms) ?? 0 } : null;
  const cpu = timed ? part.script + part.physics + part.render_cpu : 0;
  const wait = timed ? Math.max(part.draw - part.render_cpu, 0) : 0;
  const round2 = (v) => Math.round(v * 100) / 100;
  const numbers = timed
    ? {
        shares: { gpu: round2(part.gpu / f), cpu: round2(cpu / f), script: round2(part.script / f), physics: round2(part.physics / f), render_cpu: round2(part.render_cpu / f), wait: round2(wait / f), probe: round2(part.probe / f) },
        ms: { frame: round(f), gpu: round(part.gpu), cpu: round(cpu), script: round(part.script), physics: round(part.physics), render_cpu: round(part.render_cpu), wait: round(wait) },
      }
    : {};
  const out = (bound, rule, reason) => ({ bound, label: reason ? `${bound} (${reason})` : bound, ...(reason ? { reason } : {}), rule, ...numbers });
  if (setup.unknown) return out("unknown", setup.unknown === "software renderer" && setup.adapter ? `${UNKNOWN_WHY[setup.unknown]} (${setup.adapter})` : UNKNOWN_WHY[setup.unknown], setup.unknown);
  if (!timed) return out("unknown", UNKNOWN_WHY["no timing"], "no timing");
  if (part.gpu <= 0) return out("unknown", UNKNOWN_WHY["no GPU time"], "no GPU time");
  const busy = Math.max(part.gpu, cpu);
  const both = `GPU ${ms(part.gpu)}, CPU ${ms(cpu)}`;
  for (const iv of setup.intervals) {
    for (const k of [1, 2]) {
      if (Math.abs(f - k * iv.ms) <= PIN_TOLERANCE * k * iv.ms && busy < PIN_BUSY * f) {
        return out("vsync", `the ${ms(f)} frame is ${k === 1 ? "one interval" : "two intervals"} of ${iv.what}, and neither side is busy for most of it (${both}): the frame waits for the display`);
      }
    }
  }
  // The probe's own work is no part of the game's frame. The main thread's measured time is the process step, the
  // physics step and the whole draw: `wait` (the draw outside the measured viewports) is time in the engine too.
  const game = Math.max(f - part.probe, 0.001);
  const mainThread = part.script + part.physics + part.draw;
  if (Math.max(part.gpu, mainThread) < EXPLAINED * game) {
    const outside = Math.max(game - mainThread, 0);
    return out("unknown", `${UNKNOWN_WHY.unexplained} (${both} of ${ms(f)}): ${ms(outside)} is outside the process step, the physics step and the draw, waiting outside the engine (driver, compositor, operating system)`, "unexplained");
  }
  const top = CPU_PARTS.map(([bound, key, name]) => ({ bound, name, value: part[key] })).sort((x, y) => y.value - x.value)[0];
  // Time in RenderingServer.draw that no viewport measured: particles, reflection probes and VoxelGI are updated
  // there before the viewports draw (their GPU work has no viewport timestamp), and end_frame waits for the GPU's
  // fence and the present after them. A CPU that waits for a GPU busy with what the viewports timed waits about
  // gpu - cpu per frame; what is left of the wait is time no part explains. When that is as large as the GPU's time
  // and the largest CPU part, cutting scripts or draw calls is not the answer.
  const untimed = wait - Math.max(part.gpu - cpu, 0);
  if (untimed >= top.value && untimed >= part.gpu) {
    return out("unknown", `${UNKNOWN_WHY["in draw"]} (${both} of ${ms(f)}): ${ms(untimed)} there (${share(untimed / f)}) is more than waiting for the GPU's measured ${ms(part.gpu)} explains, and as much as the GPU's time and the largest CPU part (${top.name}: ${ms(top.value)}) or more. It is GPU work no viewport times (reflection probes that update every frame, GPU particles, VoxelGI), the CPU updating them, the wait for the GPU fence, or the present`, "in draw");
  }
  if (part.gpu >= cpu) {
    const close = cpu >= CLOSE * part.gpu ? "; the CPU is close behind: both matter" : "";
    return out("gpu", `GPU ${ms(part.gpu)} of the ${ms(f)} frame (${share(part.gpu / f)}), more than the CPU's ${ms(cpu)} (script ${ms(part.script)}, physics ${ms(part.physics)}, rendering ${ms(part.render_cpu)}): the CPU waits for the GPU${close}`);
  }
  const close = part.gpu >= CLOSE * cpu ? "; the GPU is close behind: both matter" : "";
  return out(top.bound, `CPU ${ms(cpu)} of the ${ms(f)} frame (${share(cpu / f)}), more than the GPU's ${ms(part.gpu)}; the largest CPU part is ${top.name}: ${ms(top.value)} (${share(top.value / f)})${close}`);
}

const stationTiming = (s) => (s?.timing && typeof s.timing === "object" ? { frame_ms: s.frame_ms?.p50, ...s.timing } : null);
function runTiming(report) {
  const t = report?.timing;
  if (!t || typeof t !== "object") return null;
  const out = { frame_ms: report.frame_ms?.p50 };
  for (const k of ["script_ms", "physics_ms", "render_cpu_ms", "gpu_ms", "draw_ms", "probe_ms"]) out[k] = t[k]?.p50;
  return out;
}

/** The bounds of a list of verdicts, as counts, the most common one and a sentence. */
function summarizeBounds(list, unit) {
  const counts = {};
  for (const b of BOUNDS) {
    const n = list.filter((v) => v.bound === b).length;
    if (n) counts[b] = n;
  }
  const n = list.length;
  const main = BOUNDS.reduce((best, b) => ((counts[b] ?? 0) > (counts[best] ?? 0) ? b : best), BOUNDS[0]);
  const majority = (counts[main] ?? 0) * 2 > n;
  const at = (b) => (unit === "run" ? "over the run" : `at ${counts[b]} of ${n} stations`);
  const reasons = [...new Set(list.filter((v) => v.bound === "unknown").map((v) => v.reason))];
  const name = (b) => (b === "unknown" ? `bound unknown (${reasons.join(", ")})` : BOUND_TEXT[b].name);
  let short;
  let text;
  if (majority) {
    short = `${name(main)} ${at(main)}`;
    text = `${cap(short)}: ${BOUND_TEXT[main].advice}`;
  } else {
    const parts = BOUNDS.filter((b) => counts[b]).sort((a, b) => counts[b] - counts[a]).map((b) => `${name(b)} at ${counts[b]}`);
    short = `mixed (${parts.slice(0, -1).join(", ")} and ${parts.at(-1)} of ${n} stations)`;
    text = `No single bound: ${parts.slice(0, -1).join(", ")} and ${parts.at(-1)} of ${n} stations. The most common, ${name(main)}: ${BOUND_TEXT[main].advice}`;
  }
  const label = !majority ? "mixed" : main === "unknown" ? `unknown (${reasons.join(", ")})` : main;
  return { bound: majority ? main : "mixed", label, main, counts, ...(reasons.length ? { reasons } : {}), short, text, fixes: BOUND_TEXT[main].fixes };
}

/**
 * What bounds the frame of a run: a verdict per station (stations mode) and for the whole run (the medians of every
 * measured frame), and a summary over the stations, or over the run when it has none (fly mode). A report from a
 * probe without frame timing, or of a run that cannot tell (headless, a software renderer), gives "unknown" with
 * the reason.
 */
export function frameBound(report) {
  const setup = setupOf(report);
  const run = classifyFrame(runTiming(report), setup);
  const stations = (Array.isArray(report?.stations) ? report.stations : []).map((s, i) => ({ index: s?.index ?? i, ...classifyFrame(stationTiming(s), setup) }));
  return { ...summarizeBounds(stations.length ? stations : [run], stations.length ? "stations" : "run"), run, stations };
}

/** The bound of a saved benchmark run (default the baseline), for the plan of the audit; null without a report. */
export function runBound(project, label = "baseline") {
  try {
    return frameBound(loadReport(project, label).report);
  } catch {
    return null;
  }
}

// The parts compare follows: [key in report.timing, the part's bound, its name].
const FRAME_PARTS = [
  ["gpu_ms", "gpu", "the GPU part"],
  ["render_cpu_ms", "cpu-render", "rendering on the CPU"],
  ["script_ms", "script", "scripts"],
  ["physics_ms", "physics", "physics"],
];
const PASS_ROWS = ["visible", "shadow", "canvas"];

/** Which part of the frame changed between two runs, and what that means for the next step. */
function frameMoves(a, b, boundA, boundB, { noise, frameVerdict }) {
  const parts = [];
  for (const [key, bound, name] of FRAME_PARTS) {
    const x = num(a.timing?.[key]?.p50);
    const y = num(b.timing?.[key]?.p50);
    if (x === null || y === null) continue;
    const change = pct(x, y);
    const moved = Math.abs(y - x) > PART_FLOOR_MS && (change === null || Math.abs(change) > noise);
    parts.push({ part: key.replace(/_ms$/, ""), bound, name, before: round(x), after: round(y), change_ms: round(y - x), change_percent: change, verdict: !moved ? "same" : y < x ? "better" : "worse" });
  }
  const shares = [];
  if (boundA.run.shares && boundB.run.shares) {
    for (const k of Object.keys(boundA.run.shares)) shares.push({ share: k, before: boundA.run.shares[k], after: boundB.run.shares[k], change: Math.round((boundB.run.shares[k] - boundA.run.shares[k]) * 100) / 100 });
  }
  const moved = parts.filter((p) => p.verdict !== "same").sort((p, q) => Math.abs(q.change_ms) - Math.abs(p.change_ms))[0] ?? null;
  const said = [];
  if (!parts.length) said.push("One of the runs has no frame timing (an older probe): measure both again to see which part of the frame moved.");
  else if (!moved) said.push(`No part of the frame moved by more than ${noise}% and ${PART_FLOOR_MS} ms.`);
  else said.push(`${cap(moved.name)} moved most: ${moved.before} -> ${moved.after} ms (${moved.change_percent === null ? "from 0" : `${moved.change_percent > 0 ? "+" : ""}${moved.change_percent}%`}).`);
  if (boundA.main !== boundB.main || boundA.bound !== boundB.bound) said.push(`The frame was ${boundA.short} and is now ${boundB.short}.`);
  else said.push(`Still ${boundB.short}.`);
  const limiting = boundA.main;
  if (moved && moved.verdict === "better" && frameVerdict !== "better" && limiting !== moved.bound && FRAME_PARTS.some((p) => p[1] === limiting)) {
    said.push(`That part did not limit the frame, so the frame time did not follow: the next fix should cut ${FRAME_PARTS.find((p) => p[1] === limiting)[2]}.`);
  } else if (moved && moved.verdict === "worse" && limiting === moved.bound) {
    said.push(`That is the part that limits the frame: undo or tune the last step.`);
  }
  // Unknown for a reason of the setup (not an older report, which the first sentence already covers).
  const why = [...new Set([...(boundA.reasons ?? []), ...(boundB.reasons ?? [])])].filter((r) => r !== "no timing");
  if (why.length && (boundA.main === "unknown" || boundB.main === "unknown")) said.push(`The bound is unknown (${why.join(", ")}) in at least one run: treat the milliseconds as relative.`);
  const brief = (x) => ({ bound: x.bound, label: x.label, main: x.main, counts: x.counts, text: x.text });
  return { before: brief(boundA), after: brief(boundB), moved: moved ? moved.part : null, parts, shares, text: said.join(" ") };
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
  // `floor`: a change of at most this much (in the metric's unit) is the same, whatever its percentage.
  const row = (name, x, y, lowerIsBetter = true, floor = 0) => {
    if (typeof x !== "number" || typeof y !== "number") return null;
    const change = pct(x, y);
    const moved = Math.abs(y - x) > floor && (change === null || Math.abs(change) > noise);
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
    // The parts of the frame (medians of every measured frame) and the draws of each pass, from a probe that
    // measures them; a report without them adds no row.
    row("GPU ms (p50)", a.timing?.gpu_ms?.p50, b.timing?.gpu_ms?.p50, true, PART_FLOOR_MS),
    row("CPU render ms (p50)", a.timing?.render_cpu_ms?.p50, b.timing?.render_cpu_ms?.p50, true, PART_FLOOR_MS),
    row("script ms (p50)", a.timing?.script_ms?.p50, b.timing?.script_ms?.p50, true, PART_FLOOR_MS),
    row("physics ms (p50)", a.timing?.physics_ms?.p50, b.timing?.physics_ms?.p50, true, PART_FLOOR_MS),
    ...PASS_ROWS.flatMap((pass) => [
      row(`draw calls ${pass} (avg)`, a.passes?.[pass]?.draw_calls?.avg, b.passes?.[pass]?.draw_calls?.avg, true, 1),
      row(`primitives ${pass} (avg)`, a.passes?.[pass]?.primitives?.avg, b.passes?.[pass]?.primitives?.avg, true, 1),
      row(`objects ${pass} (avg)`, a.passes?.[pass]?.objects?.avg, b.passes?.[pass]?.objects?.avg, true, 1),
    ]),
  ].filter(Boolean);
  const boundA = frameBound(a);
  const boundB = frameBound(b);
  // Stations: frame time and the picture.
  const stations = [];
  const dirA = A.file.replace(/\.json$/, "");
  const dirB = B.file.replace(/\.json$/, "");
  let worstVisual = 0;
  const count = Math.min(a.stations?.length ?? 0, b.stations?.length ?? 0);
  for (let i = 0; i < count; i++) {
    const sa = a.stations[i];
    const sb = b.stations[i];
    const st = { station: i, frame_ms_p50: [round(sa.frame_ms?.p50), round(sb.frame_ms?.p50)], draw_calls: [sa.draw_calls, sb.draw_calls], primitives: [sa.primitives, sb.primitives], bound: [boundA.stations[i]?.label, boundB.stations[i]?.label] };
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
  // The window size is compared too when both runs have one: under stretch mode canvas_items or viewport the
  // resolution (the visible rect) is the base size at any window size.
  const win = (r) => (Array.isArray(r.window) && r.window.length === 2 && r.window.every((v) => Number.isInteger(v) && v > 0) ? r.window.join("x") : null);
  const sameWindow = !win(a) || !win(b) || win(a) === win(b);
  const sameSetup = a.renderer === b.renderer && JSON.stringify(a.resolution) === JSON.stringify(b.resolution) && sameWindow && a.adapter === b.adapter;
  const warnings = [];
  if (!sameSetup) warnings.push("The two runs differ in renderer, resolution, window size or GPU: the numbers are not comparable.");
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
    frame: frameMoves(a, b, boundA, boundB, { noise, frameVerdict: speed.find((r) => r.metric === "frame_ms p50")?.verdict }),
    metrics: rows,
    stations,
    warnings,
    shots: hasPictures ? { before: dirA, after: dirB } : null,
  };
}

const round = (v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v);
