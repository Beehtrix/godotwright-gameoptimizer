// optimizer_status: where a project stands in the loop (audit, baseline, fix, measure, keep or undo) and the one
// call to make next. Reads files only; with probe_godot it also asks the Godot binary for its version.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, dirname, relative, resolve, basename } from "node:path";
import { Project } from "../project.mjs";
import { findGodot, runProcess, compare } from "../bench.mjs";
import { journalEntries, Transaction } from "../journal.mjs";
import { fixInstall, RUNTIME_DIR } from "../fix/install.mjs";
import { loadConfig, gitRoot, BASELINE_FILE, LEGACY_BASELINE_FILE } from "../config.mjs";
import { benchRuns, projectProp } from "./history.mjs";

const KIT = "addons/gameoptimizer/";
const POLICY_SCRIPT = `${KIT}go_world_policy.gd`;
// Fixes that change .import files: the next run has to import first.
const REIMPORT = new Set(["textures", "lods", "audio"]);

/** The kit as fix install sees it: a dry run lists every file and autoload it would write. */
export function kitState(project) {
  const tx = new Transaction(project, "install", { dryRun: true });
  const r = fixInstall(project, tx);
  const files = [...tx.writes.keys()].filter((p) => p.startsWith(KIT)).map((p) => p.slice(KIT.length)).sort();
  const installed = project.exists(`${KIT}go_quality.gd`);
  return {
    installed,
    up_to_date: installed && files.length === 0 && r.autoloads_added.length === 0,
    stale: files.filter((f) => project.exists(KIT + f)),
    missing: files.filter((f) => !project.exists(KIT + f)),
    ...(r.autoloads_added.length ? { autoloads_missing: r.autoloads_added } : {}),
  };
}

function policyState(project) {
  if (project.setting("autoload/GOWorldPolicy") === undefined) return { registered: false };
  const out = { registered: true };
  if (!project.exists(POLICY_SCRIPT)) out.script_missing = true;
  else if (!readFileSync(project.abs(POLICY_SCRIPT)).equals(readFileSync(join(RUNTIME_DIR, "go_world_policy.gd")))) out.stale = true;
  try {
    const p = JSON.parse(project.text(`${KIT}world_policy.json`) ?? "null");
    if (p) Object.assign(out, { enabled: p.enabled !== false, pixels: p.pixels });
  } catch {
    out.settings_unreadable = true;
  }
  return out;
}

const reEscape = (c) => c.replace(/[.+^${}()|[\]\\*?]/g, "\\$&");

/** A gitignore glob as a regular expression: * and ? stay inside a folder, ** crosses folders, [a-z] and [!a-z]. */
function gitGlob(p) {
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "\\" && i + 1 < p.length) re += reEscape(p[++i]);
    else if (c === "?") re += "[^/]";
    else if (c === "*") {
      let n = 1;
      while (p[i + n] === "*") n++;
      const whole = n > 1 && (i === 0 || p[i - 1] === "/");
      if (whole && p[i + n] === "/") (re += "(?:.*/)?"), (i += n); // "**/": zero or more folders
      else if (whole && i + n === p.length) (re += ".*"), (i += n - 1); // a trailing "/**": everything inside
      else (re += "[^/]*"), (i += n - 1); // any other run of * is one *
    } else if (c === "[") {
      let j = i + 1;
      if (p[j] === "!" || p[j] === "^") j++;
      if (p[j] === "]") j++;
      const end = p.indexOf("]", j);
      if (end < 0) re += "\\[";
      else {
        const body = p.slice(i + 1, end).replace(/^[!^]/, "^").replace(/\\/g, "\\\\");
        re += `[${body}]`;
        i = end;
      }
    } else re += reEscape(c);
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return /(?!)/; // a class git would refuse too ([z-a]): it matches nothing
  }
}

/** The rules of an ignore file: {re, negate, dirOnly, anchored}, in order. */
function ignoreRules(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    let p = raw.replace(/(?<!\\)\s+$/, "");
    if (!p || p.startsWith("#")) continue;
    const negate = p.startsWith("!");
    if (negate) p = p.slice(1);
    const dirOnly = p.endsWith("/");
    p = p.replace(/\/+$/, "");
    if (!p) continue;
    // A slash at the start or in the middle ties the pattern to the folder of its file; without one it matches
    // the name at any depth below it.
    const anchored = p.includes("/");
    rules.push({ re: gitGlob(p.replace(/^\//, "")), negate, dirOnly, anchored });
  }
  return rules;
}

/**
 * Whether git ignores <root>/<name> (`dir`: whether it is a folder): .git/info/exclude, then the .gitignore files
 * from the repository root down, the last matching rule wins; a folder above it that is ignored ignores it too, as
 * git does not look inside an ignored folder. Without a repository every .gitignore above the project counts.
 */
export function gitignored(root, name = ".gameoptimizer", dir = true) {
  const repo = gitRoot(root);
  let top = root;
  while (!repo && dirname(top) !== top) top = dirname(top);
  const base = repo ?? top;
  const parts = relative(base, join(root, name)).replace(/\\/g, "/").split("/").filter(Boolean);
  const files = new Map(); // folder (relative to base) -> rules of its .gitignore
  const rulesOf = (folder) => {
    if (!files.has(folder)) files.set(folder, ignoreRules(join(base, folder, ".gitignore")));
    return files.get(folder);
  };
  let exclude = [];
  if (repo) {
    try {
      if (statSync(join(repo, ".git")).isDirectory()) exclude = ignoreRules(join(repo, ".git", "info", "exclude"));
    } catch {
      /* no exclude file */
    }
  }
  for (let k = 1; k <= parts.length; k++) {
    const path = parts.slice(0, k);
    const isDir = k < parts.length || dir;
    let ignored = false;
    const apply = (rules, from) => {
      const rel = path.slice(from).join("/");
      for (const r of rules) {
        if (r.dirOnly && !isDir) continue;
        if (r.re.test(r.anchored ? rel : path[path.length - 1])) ignored = !r.negate;
      }
    };
    apply(exclude, 0);
    for (let j = 0; j < k; j++) apply(rulesOf(path.slice(0, j).join("/")), j);
    if (ignored) return true;
  }
  return false;
}

/** The findings baseline of optimizer_check, when there is one: its file, and whether git would leave it out. */
function findingsBaseline(project) {
  if (existsSync(join(project.root, BASELINE_FILE))) return { file: BASELINE_FILE, gitignored: gitignored(project.root, BASELINE_FILE, false) };
  if (existsSync(join(project.root, LEGACY_BASELINE_FILE))) return { file: LEGACY_BASELINE_FILE, legacy: true };
  return null;
}

async function godotState(explicit, probe) {
  let path;
  try {
    path = findGodot(explicit);
  } catch (e) {
    return { path: null, hint: e.hint ?? e.message };
  }
  if (!probe) return { path };
  // `godot --version` prints the full version string (e.g. 4.4.1.stable.official.49a5bc7b6) and exits.
  const r = await runProcess(path, ["--version"], { timeoutMs: 15_000 });
  const version = r.out.split(/\r?\n/).map((l) => l.trim()).find((l) => /^\d+\.\d+(\.\d+)?\.\w/.test(l)) ?? null;
  return { path, version, ...(version ? {} : { error: r.timedOut ? "--version timed out after 15 s" : `--version gave no version (exit code ${r.code})` }) };
}

const CMD = { optimizer_audit: ["audit"], optimizer_bench: ["bench"], optimizer_compare: ["compare", "run"], optimizer_fix: ["fix", "fix"], optimizer_undo: ["undo", "id"] };
const quote = (v) => (/[\s"']/.test(String(v)) ? JSON.stringify(String(v)) : String(v));

/** The command line of a tool call, so a person can paste it. */
function cliLine(tool, args) {
  const [cmd, positional] = CMD[tool];
  const parts = ["gameoptimizer", cmd];
  if (positional && args[positional] !== undefined) parts.push(quote(args[positional]));
  parts.push(quote(args.project));
  for (const [k, v] of Object.entries(args)) {
    if (k === "project" || k === positional) continue;
    const flag = `--${k.replace(/_/g, "-")}`;
    parts.push(v === true ? flag : v === false ? `--no-${k.replace(/_/g, "-")}` : `${flag} ${quote(v)}`);
  }
  return parts.join(" ");
}

function freeLabel(runs, base) {
  const have = new Set(runs.map((r) => r.label));
  if (!have.has(base)) return base;
  for (let i = 2; ; i++) if (!have.has(`${base}-${i}`)) return `${base}-${i}`;
}

const RENDERERS = ["forward_plus", "mobile", "gl_compatibility"];
const sceneOf = (project, r) => (typeof r?.scene === "string" && r.scene ? project.rel(r.scene) : null);
const routeMode = (r) => r?.mode === "stations" || r?.mode === "fly";
/**
 * The scene a run launched. Bench saves it (launched_scene); the probe's scene is the one the game ended in, which
 * after a boot or loading scene is another. An older report without it: the probe's scene when the run had a route
 * (a scene with no route of its own, such as a boot scene, cannot tell), else unknown (null).
 */
const launchedOf = (project, r) => (typeof r?.launched_scene === "string" && r.launched_scene ? project.rel(r.launched_scene) : routeMode(r) ? sceneOf(project, r) : null);
const sizeOf = (v) => (Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n > 0) ? `${v[0]}x${v[1]}` : null);
/** The game time per frame of a run as bench ran it: a frame rate, 0 for real time (60 when not recorded). */
const fixedFpsOf = (r) => {
  const f = r?.display?.fixed_fps;
  return typeof f === "number" ? (f > 0 ? f : 0) : 60;
};
const stateDir = (project) => join(project.root, ".gameoptimizer");
/**
 * A run's route as a path relative to the project, with the <mode>- copy bench makes in .gameoptimizer/routes
 * named as its source there (the stations are the same; the mode is compared on its own). Null without one.
 */
function routeKey(project, file) {
  if (typeof file !== "string" || !file) return null;
  const abs = resolve(project.root, file);
  const routes = join(stateDir(project), "routes");
  const name = dirname(abs) === routes ? basename(abs).replace(/^(stations|fly)-/, "") : null;
  return relative(project.root, name ? join(routes, name) : abs).replace(/\\/g, "/");
}

/** The size of the window Godot opens without --resolution (main.cpp): window_*_override when above 0, else viewport_*. */
function defaultWindow(project) {
  const axis = (a, dflt) => {
    const o = Number(project.setting(`display/window/size/window_${a}_override`) ?? 0);
    return o > 0 ? o : Number(project.setting(`display/window/size/viewport_${a}`) ?? dflt);
  };
  return `${axis("width", 1152)}x${axis("height", 648)}`;
}

/**
 * The optimizer_bench inputs that measure like a baseline run: the scene it launched (when not the main scene),
 * mode, route (when not the generated one of that scene), time step (when not 60 fps), renderer (when not the
 * project's), the --resolution it asked for, quality tier and headless, as its report records them. A run made
 * with them is compared with the baseline like for like.
 */
function likeBaseline(project, r = {}) {
  const out = {};
  const scene = launchedOf(project, r);
  if (scene && scene !== project.mainScene) out.scene = scene;
  if (r.mode === "fly") out.mode = "fly";
  const route = routeKey(project, r.route);
  if (route && route !== routeKey(project, join(stateDir(project), "routes", String(scene ?? sceneOf(project, r) ?? "").replace(/[\/\\]/g, "__") + ".json"))) out.route = route;
  if (fixedFpsOf(r) !== 60) out.fixed_fps = fixedFpsOf(r);
  if (RENDERERS.includes(r.renderer) && r.renderer !== project.renderer) out.renderer = r.renderer;
  if ("requested_resolution" in r) {
    // Bench saved what it asked for: repeat exactly that.
    if (typeof r.requested_resolution === "string" && /^\d+x\d+$/.test(r.requested_resolution)) out.resolution = r.requested_resolution;
  } else {
    // An older report: the window it measured (the visible rect when the probe had no window size and nothing
    // stretches it, so it is the window), passed on when Godot would not open that size by itself.
    const stretched = ["canvas_items", "viewport"].includes(String(project.setting("display/window/stretch/mode") ?? "disabled"));
    const size = sizeOf(r.window) ?? (stretched ? null : sizeOf(r.resolution));
    if (size && size !== defaultWindow(project)) out.resolution = size;
  }
  if (typeof r.tier === "string" && r.tier) out.tier = r.tier;
  if (r.display?.headless === true) out.headless = true;
  return out;
}

/**
 * How a run was set up differently from the baseline, in words (empty when alike): what optimizer_bench can set
 * (scene, mode, route, time step, renderer, resolution and window size, tier, headless). A tier only counts when
 * both runs had one: the install fix brings GOQuality, and with it a tier, into a game that had none.
 */
function setupDiff(project, a, b) {
  const out = [];
  const pair = (what, x, y) => out.push(`${what} ${x} and ${y}`);
  const [la, lb] = [launchedOf(project, a), launchedOf(project, b)];
  const [sa, sb] = la && lb ? [la, lb] : [sceneOf(project, a), sceneOf(project, b)];
  if (sa && sb && sa !== sb) pair("scene", sa, sb);
  // A run with a route against one without measured different things (compare warns too). One exception: both
  // launched the same scene, which had no route for the baseline and has one now. Measuring again cannot repeat
  // that, so it is not asked for; compare's own warning still says so.
  const sameLaunch = typeof a.launched_scene === "string" && typeof b.launched_scene === "string" && la === lb;
  if (a.mode && b.mode && a.mode !== b.mode && !(a.mode === "scene" && sameLaunch)) pair("mode", a.mode, b.mode);
  const [ra, rb] = [routeKey(project, a.route), routeKey(project, b.route)];
  if (ra && rb && ra !== rb) pair("route", ra, rb);
  const [fa, fb] = [fixedFpsOf(a), fixedFpsOf(b)];
  const step = (f) => (f > 0 ? `fixed ${f} fps` : "real time");
  if (fa !== fb) pair("time step", step(fa), step(fb));
  if (a.renderer && b.renderer && a.renderer !== b.renderer) pair("renderer", a.renderer, b.renderer);
  if (Array.isArray(a.resolution) && Array.isArray(b.resolution) && a.resolution.join("x") !== b.resolution.join("x")) pair("resolution", a.resolution.join("x"), b.resolution.join("x"));
  // Under stretch mode canvas_items or viewport the resolution is the base size at any window size.
  const [wa, wb] = [sizeOf(a.window), sizeOf(b.window)];
  if (wa && wb && wa !== wb) pair("window size", wa, wb);
  if (a.tier && b.tier && a.tier !== b.tier) pair("tier", a.tier, b.tier);
  if (!!a.display?.headless !== !!b.display?.headless) out.push(a.display?.headless ? "the baseline ran headless" : "the run ran headless");
  return out;
}

// What can be tuned when a fix helps in one place and hurts in another (the optimizer_fix inputs it reads).
const TUNE = { ranges: "pixels", instancing: "pixels, cell_size, min_count", partition: "load_radius, far_radius, cell_size, pixels", policy: "pixels", textures: "size_limit", audio: "min_seconds", physics: "max_steps", origin: "threshold" };
const undoText = (e) => `optimizer_undo {"id": ${e.id}}`;

/** The single next step, from the state: a ready tool call with the reason. */
function nextStep(s, project, runs, journal, { baseLabel = "baseline", godot } = {}) {
  const call = (tool, args, why, then) => {
    // A bench call carries the Godot binary status was given, so the call runs where status found Godot.
    const full = { project: project.root, ...args, ...(tool === "optimizer_bench" && godot ? { godot } : {}) };
    return { tool, args: full, why, cli: cliLine(tool, full), ...(then ? { then: { tool: then.tool, args: { project: project.root, ...then.args } } } : {}) };
  };
  const noGodot = s.godot.path ? "" : " It needs Godot 4: pass `godot` or set GODOT.";
  if (s.kit.installed && !s.kit.up_to_date) {
    const what = [s.kit.stale.length && `${s.kit.stale.length} changed`, s.kit.missing.length && `${s.kit.missing.length} missing`, s.kit.autoloads_missing && `autoloads ${s.kit.autoloads_missing.join(", ")} not registered`].filter(Boolean).join(", ");
    return call("optimizer_fix", { fix: "install" }, `The runtime kit in addons/gameoptimizer is not this optimizer's (${what}). Update it before measuring: the probe is part of it. quality_tiers.json is kept.`);
  }
  if (s.policy.stale || s.policy.script_missing) return call("optimizer_fix", { fix: "policy", ...(typeof s.policy.pixels === "number" ? { pixels: s.policy.pixels } : {}) }, "GOWorldPolicy is registered but its script is missing or older than this optimizer's.");
  const base = runs.find((r) => r.label === baseLabel && r.report);
  if (!base) {
    if (!s.godot.path) return call("optimizer_audit", {}, journal.length ? "Fixes are applied but nothing was measured. The audit says what is left; a baseline run needs Godot 4: pass `godot` or set GODOT." : "Start here: findings and a plan, no Godot needed. Measuring needs Godot 4: pass `godot` or set GODOT.");
    const why = journal.length ? "No baseline run, and fixes are already applied: this baseline includes them (undo them first to measure what they gain)." : "No baseline yet: measure the game before the first fix, so every fix can be judged (optimizer_audit first if you have not read its plan).";
    return call("optimizer_bench", { label: baseLabel }, why);
  }
  const like = likeBaseline(project, base.report);
  const last = runs[runs.length - 1];
  const pending = journal.filter((e) => Date.parse(e.time) > last.mtime);
  if (pending.length) {
    const label = freeLabel(runs, `after-${pending[pending.length - 1].fix}`);
    const args = { label, ...like, ...(pending.some((e) => REIMPORT.has(e.fix)) ? { reimport: true } : {}) };
    return call("optimizer_bench", args, `${pending.map((e) => e.fix).join(", ")} applied after the last run: measure like ${baseLabel} (its scene, route, mode and settings), then compare.${noGodot}`, { tool: "optimizer_compare", args: { baseline: baseLabel, run: label } });
  }
  if (last === base) return call("optimizer_audit", {}, `${baseLabel} is measured and nothing changed since: take the next step of the audit's plan, one optimizer_fix at a time.`);
  // The fixes the last run is the first to see: those after the run before it that can be judged (the baseline, or
  // a run measured like it). None left means they were undone (or the run only repeated one).
  const alike = (r) => r === base || (r.report && !setupDiff(project, base.report, r.report).length);
  const prev = runs.slice(0, -1).reverse().find(alike) ?? base;
  const measured = journal.filter((e) => Date.parse(e.time) > prev.mtime);
  if (!measured.length) return call("optimizer_audit", {}, `No fix is applied since the run before ${last.label} (undone, or a repeated run): take the next step of the audit's plan.`);
  const fix = measured[measured.length - 1];
  const names = measured.map((e) => e.fix).join(", ");
  const tune = TUNE[fix.fix] ? ` (${TUNE[fix.fix]})` : "";
  const remeasure = (why) => {
    const label = freeLabel(runs, `after-${fix.fix}`);
    return call("optimizer_bench", { label, ...like }, `${why} Measure again like ${baseLabel}, then compare before keeping ${names}.${noGodot}`, { tool: "optimizer_compare", args: { baseline: baseLabel, run: label } });
  };
  // A run that cannot be judged, or was not measured like the baseline, says nothing about the fix yet.
  if (!last.report) return remeasure(`${last.label} has no readable report.`);
  const diff = setupDiff(project, base.report, last.report);
  if (diff.length) return remeasure(`${last.label} was not measured like ${baseLabel} (${diff.join("; ")}): the numbers are not comparable.`);
  const c = s.last_compare;
  if (!c) return call("optimizer_compare", { baseline: baseLabel, run: last.label }, `${last.label} could not be judged against ${baseLabel} (see notes): compare them before keeping ${names}.`);
  const verdict = `${c.run} against ${baseLabel}: ${c.verdict}.`;
  if (c.adapter_differs) return call("optimizer_compare", { baseline: baseLabel, run: c.run }, `${verdict} The two runs used different GPUs, so the numbers are not comparable: measure ${baseLabel} again on this machine (undo ${names} first, then apply it again and measure) before keeping it.`);
  if (c.performance === "worse") return call("optimizer_undo", { id: fix.id }, `${c.run} is slower than ${baseLabel} (${c.verdict}): undo ${fix.fix} (journal ${fix.id}), or tune it${tune} and measure again.`);
  // Faster in one place and slower in another, or more hitches: not a keep. Look, then tune or undo.
  if (c.performance === "mixed" || c.hitches === "worse") return call("optimizer_compare", { baseline: baseLabel, run: c.run }, `${verdict} Do not keep ${fix.fix} yet: the hitches are listed in ${relative(project.root, last.file).replace(/\\/g, "/")} (where, and what was loading). ${tune ? `Tune it${tune} and measure again, or undo it` : "Undo it"}: ${undoText(fix)}.`);
  if (c.visual === "changed") return call("optimizer_compare", { baseline: baseLabel, run: c.run }, `${c.run} is not slower, but the picture changed at some stations: look at their screenshots before keeping ${fix.fix}.`);
  if (c.performance === "same") {
    const also = c.improved?.length ? ` Better without the frame times: ${c.improved.join(", ")}; keep ${fix.fix} only when that is the goal.` : "";
    return call("optimizer_undo", { id: fix.id }, `${verdict} ${names} bought nothing the frame times show: undo it (journal ${fix.id}), or keep it only for a reason they do not show.${also}`);
  }
  if (c.visual !== "same") return call("optimizer_compare", { baseline: baseLabel, run: c.run }, `${verdict} Only the frame times are judged. Before keeping ${fix.fix}, check the picture: measure ${baseLabel} and a run after the fix in stations mode with a display (${undoText(fix)} to measure without it, then apply it again), or look at the game.`);
  return call("optimizer_audit", {}, `${verdict} Keep ${names} and take the next step of the audit's plan.`);
}

/**
 * The baseline run of status: `asked` when given. Else one of the runs whose label is or ends in "baseline" (the
 * fix-stutter and optimize-for-mobile prompts measure fly-baseline and mobile-baseline): the newest run when it is
 * one, else the newest that the newest run was measured like, else "baseline", else the newest of them.
 */
function pickBaseline(project, runs, asked) {
  if (asked) return asked;
  const bases = runs.filter((r) => r.report && /(^|[-_.])baseline$/.test(r.label));
  if (!bases.length) return "baseline";
  const last = runs[runs.length - 1];
  if (bases.includes(last)) return last.label;
  const like = last?.report ? [...bases].reverse().find((b) => !setupDiff(project, b.report, last.report).length) : null;
  return (like ?? bases.find((b) => b.label === "baseline") ?? bases[bases.length - 1]).label;
}

export async function status(a = {}) {
  const project = new Project(a.project ?? ".");
  const notes = [];
  let target = "desktop";
  try {
    target = loadConfig(project)?.target ?? target;
  } catch (e) {
    notes.push(`${e.message}${e.hint ? ` ${e.hint}` : ""} The target is taken as desktop.`);
  }
  const godot = await godotState(a.godot, !!a.probe_godot);
  const journal = journalEntries(project);
  const runs = benchRuns(project);
  const baseLabel = pickBaseline(project, runs, typeof a.baseline === "string" && a.baseline.trim() ? a.baseline.trim() : undefined);
  const base = runs.find((r) => r.label === baseLabel && r.report);
  const s = {
    project: { root: project.root, name: project.name, engine: project.engineVersion, renderer: project.renderer, main_scene: project.mainScene, target },
    godot,
    kit: kitState(project),
    policy: policyState(project),
    journal: journal.map((e) => ({ id: e.id, fix: e.fix, time: e.time })),
    bench: runs.map((r) => (r.report ? { label: r.label, time: r.time, p50: r.report.frame_ms?.p50 ?? null, p99: r.report.frame_ms?.p99 ?? null, hitches: r.report.hitch_count ?? null } : { label: r.label, time: r.time, error: r.error })),
    baseline: !!base,
    baseline_label: base ? baseLabel : null,
    gitignored: gitignored(project.root),
    findings_baseline: findingsBaseline(project),
  };
  // The newest run judged against the baseline, when nothing changed since it ran.
  const last = runs[runs.length - 1];
  if (base && last !== base && last.report && !journal.some((e) => Date.parse(e.time) > last.mtime)) {
    try {
      const c = compare(project, baseLabel, last.label);
      const row = (name) => c.metrics.find((m) => m.metric === name);
      // Metrics besides the frame times that got better (memory, draw calls, nodes), for a "no measurable change".
      const improved = c.metrics.filter((m) => !m.metric.startsWith("frame_ms") && m.metric !== "hitches" && m.verdict === "better" && !/ (visible|shadow|canvas) /.test(m.metric)).map((m) => `${m.metric} ${m.before} -> ${m.after}`);
      s.last_compare = {
        run: last.label,
        baseline: baseLabel,
        performance: c.performance,
        visual: c.visual,
        hitches: row("hitches")?.verdict ?? null,
        verdict: c.verdict,
        ...(c.performance === "same" && improved.length ? { improved } : {}),
        ...(c.warnings?.length ? { warnings: c.warnings } : {}),
        ...(base.report.adapter && last.report.adapter && base.report.adapter !== last.report.adapter ? { adapter_differs: true } : {}),
      };
    } catch (e) {
      notes.push(`compare ${last.label}: ${e.message}`);
    }
  }
  const engine = /^(\d+)\.(\d+)/.exec(godot.version ?? "");
  const want = /^(\d+)\.(\d+)/.exec(project.engineVersion ?? "");
  if (engine && want && Number(engine[1]) * 1000 + Number(engine[2]) < Number(want[1]) * 1000 + Number(want[2])) notes.push(`Godot ${engine[1]}.${engine[2]} is older than the ${project.engineVersion} the project was saved with: runs may fail on newer features.`);
  if (!s.gitignored && (runs.length || journal.length)) notes.push(`Add .gameoptimizer/ to .gitignore: it holds journal backups, routes, reports and screenshots. Commit gameoptimizer.json and ${BASELINE_FILE} instead, at the project root.`);
  const fb = s.findings_baseline;
  if (fb?.gitignored) notes.push(`${BASELINE_FILE} is ignored by git, so CI does not get it and new_only fails there: add !${BASELINE_FILE} to .gitignore and commit it.`);
  if (fb?.legacy) notes.push(`The findings baseline is in ${LEGACY_BASELINE_FILE}, inside the state folder that git leaves out: optimizer_check with save_baseline writes it to ${BASELINE_FILE} at the project root; commit that file.`);
  s.next = nextStep(s, project, runs, journal, { baseLabel, godot: typeof a.godot === "string" && a.godot.trim() && !a.godot.includes("${") && godot.path ? godot.path : undefined });
  if (notes.length) s.notes = notes;
  return s;
}

function text(r) {
  const p = r.project;
  const k = r.kit;
  const L = [`${p.name || p.root}  (Godot ${p.engine ?? "?"}, ${p.renderer}, main scene ${p.main_scene ?? "none"}, target ${p.target})`];
  L.push(`  godot:    ${r.godot.path ? `${r.godot.path}${r.godot.version ? ` (${r.godot.version})` : ""}${r.godot.error ? ` (${r.godot.error})` : ""}` : "not found"}`);
  L.push(`  kit:      ${!k.installed ? "not installed" : k.up_to_date ? "installed, up to date" : `installed, out of date${k.stale.length ? `; changed: ${k.stale.join(", ")}` : ""}${k.missing.length ? `; missing: ${k.missing.join(", ")}` : ""}${k.autoloads_missing ? `; autoloads missing: ${k.autoloads_missing.join(", ")}` : ""}`}`);
  L.push(`  policy:   ${r.policy.registered ? `registered${r.policy.enabled === false ? ", disabled" : ""}${r.policy.pixels != null ? `, ${r.policy.pixels} px` : ""}${r.policy.stale ? ", script out of date" : ""}${r.policy.script_missing ? ", script missing" : ""}` : "not registered"}`);
  L.push(`  journal:  ${r.journal.length ? r.journal.map((e) => `${e.id} ${e.fix}`).join(", ") : "no fixes applied"}`);
  const runs = r.bench.slice(-5).map((b) => (b.error ? `${b.label} (unreadable)` : `${b.label} p50 ${b.p50} ms, p99 ${b.p99} ms, ${b.hitches} hitches`));
  L.push(`  bench:    ${r.bench.length ? `${r.bench.length} run${r.bench.length === 1 ? "" : "s"}${r.bench.length > 5 ? ", the last 5" : ""}: ${runs.join("; ")}` : "no runs"}${r.baseline ? "" : "; no baseline"}`);
  if (r.last_compare) L.push(`  compare:  ${r.last_compare.run} against ${r.last_compare.baseline ?? "baseline"}: ${r.last_compare.verdict}`, ...(r.last_compare.warnings ?? []).map((w) => `            ${w}`));
  const fb = r.findings_baseline;
  L.push(`  git:      .gameoptimizer ${r.gitignored ? "is" : "is not"} in .gitignore${fb ? `; findings baseline ${fb.file}${fb.legacy ? " (the old place)" : fb.gitignored ? " is ignored too" : ""}` : ""}`);
  for (const n of r.notes ?? []) L.push(`note: ${n}`);
  L.push("", `next: ${r.next.tool} ${JSON.stringify(Object.fromEntries(Object.entries(r.next.args).filter(([key]) => key !== "project")))}`, `  ${r.next.why}`, `  ${r.next.cli}`);
  if (r.next.then) L.push(`  then: ${r.next.then.tool} ${JSON.stringify(Object.fromEntries(Object.entries(r.next.then.args).filter(([key]) => key !== "project")))}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_status",
    title: "Where the project stands in the loop",
    description:
      "Where am I: the project (name, engine, renderer, main scene, target), whether Godot is found (probe_godot also runs it for its version), whether the runtime kit in addons/gameoptimizer is installed and the same as this optimizer's (files changed or missing, autoloads not registered), the GOWorldPolicy state, the fixes in the journal, the benchmark runs with p50, p99 and hitches, whether a baseline exists (the run labelled baseline or one whose label ends in it, such as fly-baseline: the one the newest run was measured like), whether .gameoptimizer is in .gitignore and the findings baseline (gameoptimizer.baseline.json) is not. Ends with next: the one call to make now, as a ready tool call with the reason: optimizer_bench baseline; after a fix optimizer_bench with the baseline's launched scene, mode, route, time step, renderer, resolution, tier and headless, then optimizer_compare; it says keep only on improvement, picture unchanged; optimizer_undo on a regression or no measurable change, a look at the hitches (tune or undo) on mixed or more hitches, a check of the picture when it was not compared, and a new run when the last one was not measured like the baseline; optimizer_fix install for an old kit. Reads files only; call it at the start of a session or when unsure what comes next.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectProp,
        godot: { type: "string", description: "Path of the Godot 4 binary (default: $GODOT, then PATH)." },
        probe_godot: { type: "boolean", description: "Also run `godot --version` (15 s at most) and report the version." },
        baseline: { type: "string", description: 'Label of the baseline run. Default: "baseline" or a run whose label ends in "baseline" (fly-baseline, mobile-baseline): the newest run when it is one, else the one the newest run was measured like, else "baseline".' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "status", positional: ["project"], summary: "where the project stands in the loop, and the next call" },
    handler: status,
    text,
  },
];
