// gameoptimizer.json at the project root: the target hardware, findings to ignore and the budgets of
// optimizer_check. A mistake in it is an error, never a silent default: a CI check must not pass on a budget it
// did not read. gameoptimizer.schema.json in this package's root describes the same file for editors; a test
// keeps the two in step.
import { readFileSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { OptimizerError } from "./project.mjs";

export const TARGETS = ["desktop", "mobile", "web", "steamdeck", "vr"];
export const CONFIG_FILE = "gameoptimizer.json";
/** The findings baseline of optimizer_check: next to gameoptimizer.json, committed with it. */
export const BASELINE_FILE = "gameoptimizer.baseline.json";
/** Where the baseline was kept before (inside the git-ignored state folder): still read, never written. */
export const LEGACY_BASELINE_FILE = ".gameoptimizer/audit-baseline.json";
export const SCHEMA_URL = "https://raw.githubusercontent.com/laaielichter/godotwright-gameoptimizer/main/gameoptimizer.schema.json";

/** Every budget optimizer_check knows. A `_min` budget fails below its limit, a `_max` budget above it. */
export const BUDGETS = {
  score_min: "lowest audit score (0 to 100)",
  high_max: "most high findings",
  medium_max: "most medium findings",
  findings_max: "most findings of any severity but info",
  texture_vram_mb_max: "most estimated texture memory, in MB",
  view_triangles_max: "most triangles in range of the camera, at the worst cell of any audited scene",
  view_draws_max: "most mesh surfaces (draw calls per pass) in range of the camera, at the worst cell",
  scene_nodes_max: "most nodes in one audited scene",
  frame_ms_p50_max: "measured: median frame time in ms",
  frame_ms_p99_max: "measured: 99th percentile frame time in ms",
  hitches_max: "measured: most hitches in the run",
  draw_calls_max: "measured: most draw calls in a frame",
  video_mem_mb_max: "measured: most video memory in MB",
  nodes_max: "measured: most nodes in the tree",
};

/** The JSON Schema of one budget: a number of 0 or more (score_min at most 100), described by BUDGETS. */
export function budgetSchema(name) {
  return { type: "number", minimum: 0, ...(name === "score_min" ? { maximum: 100 } : {}), description: BUDGETS[name] };
}

/** The keys gameoptimizer.json may hold, and the keys of an object in its "ignore" list. */
export const CONFIG_KEYS = ["$schema", "target", "ignore", "budgets"];
export const IGNORE_KEYS = ["id", "file", "reason"];
const cache = new WeakMap();

/**
 * The git repository a folder is in: the nearest folder at or above it that holds a .git folder, or a .git file
 * (a worktree or a submodule). Null when there is none.
 */
export function gitRoot(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

/** The project's gameoptimizer.json, checked; {} when there is none. Read once per Project. */
export function loadConfig(project) {
  if (cache.has(project)) return cache.get(project);
  const file = join(project.root, CONFIG_FILE);
  let config = {};
  if (existsSync(file)) {
    let raw;
    try {
      raw = readFileSync(file, "utf8").replace(/^﻿/, "");
    } catch (e) {
      throw new OptimizerError(`Cannot read ${file}: ${e.message}`);
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      throw new OptimizerError(`${file} is not valid JSON: ${e.message}`, "Fix the file, or remove it to use the defaults.");
    }
    config = checkConfig(data, CONFIG_FILE);
  }
  cache.set(project, config);
  return config;
}

const fail = (where, message, hint) => {
  throw new OptimizerError(`${where}: ${message}`, hint);
};
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const show = (v) => (v === undefined ? "nothing" : JSON.stringify(v));

/** Checks a parsed config and returns it with known keys only. `where` names it in errors. */
export function checkConfig(data, where = CONFIG_FILE) {
  if (!isObject(data)) fail(where, `must hold a JSON object, got ${show(data)}.`);
  for (const k of Object.keys(data)) if (!CONFIG_KEYS.includes(k)) fail(where, `unknown key "${k}".`, `Keys: ${CONFIG_KEYS.slice(1).join(", ")}.`);
  if (data.$schema !== undefined && typeof data.$schema !== "string") fail(where, `"$schema" must be a string (the URL or path of gameoptimizer.schema.json), got ${show(data.$schema)}.`, `Use "$schema": "${SCHEMA_URL}".`);
  const out = {};
  if (data.target !== undefined) {
    if (!TARGETS.includes(data.target)) fail(where, `"target" must be one of ${TARGETS.join(", ")}, got ${show(data.target)}.`);
    out.target = data.target;
  }
  if (data.ignore !== undefined) {
    if (!Array.isArray(data.ignore)) fail(where, `"ignore" must be an array, got ${show(data.ignore)}.`);
    out.ignore = data.ignore.map((entry, i) => checkIgnore(entry, `${where}: ignore[${i}]`));
  }
  if (data.budgets !== undefined) out.budgets = checkBudgets(data.budgets, `${where}: budgets`);
  return out;
}

function checkIgnore(entry, where) {
  const e = typeof entry === "string" ? { id: entry } : entry;
  if (!isObject(e)) throw new OptimizerError(`${where} must be a finding id or {"id", "file", "reason"}, got ${show(entry)}.`);
  for (const k of Object.keys(e)) if (!IGNORE_KEYS.includes(k)) throw new OptimizerError(`${where}: unknown key "${k}".`, `Keys: ${IGNORE_KEYS.join(", ")}.`);
  for (const k of IGNORE_KEYS) {
    if (e[k] !== undefined && (typeof e[k] !== "string" || !e[k].trim())) throw new OptimizerError(`${where}.${k} must be a non-empty string, got ${show(e[k])}.`);
  }
  if (e.id === undefined) throw new OptimizerError(`${where} needs an "id".`);
  // Only a trailing * is a pattern: anything else would match nothing, silently.
  if (e.id.slice(0, -1).includes("*")) throw new OptimizerError(`${where}.id: "*" may only end a pattern ("script/*"), got ${show(e.id)}.`);
  return e;
}

/** Checks a budgets object: known names, numbers of 0 or more. With allowNull a null drops a budget. */
export function checkBudgets(budgets, where = "budgets", { allowNull = false } = {}) {
  if (!isObject(budgets)) throw new OptimizerError(`${where} must be an object of budgets, got ${show(budgets)}.`, `Budgets: ${Object.keys(BUDGETS).join(", ")}.`);
  const out = {};
  for (const [k, v] of Object.entries(budgets)) {
    if (!Object.hasOwn(BUDGETS, k)) throw new OptimizerError(`${where}: unknown budget "${k}".`, `Budgets: ${Object.keys(BUDGETS).join(", ")}.`);
    if (v === null && allowNull) {
      out[k] = null;
      continue;
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new OptimizerError(`${where}.${k} must be a number of 0 or more, got ${show(v)}.`);
    if (k === "score_min" && v > 100) throw new OptimizerError(`${where}.score_min must be 100 or less (the score runs from 0 to 100), got ${v}.`);
    out[k] = v;
  }
  return out;
}

// ---- ignores ------------------------------------------------------------------------------------------------

const clean = (p) => (typeof p === "string" && p ? p.replace(/\\/g, "/").replace(/^res:\/\//, "").replace(/^\.?\//, "") : null);

/** A file glob as a regular expression: * stays inside a folder, ** crosses folders, a trailing / means all below. */
export function globToRegExp(glob) {
  let g = clean(glob) ?? "";
  if (g.endsWith("/")) g += "**";
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c !== "*") re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    else if (g[i + 1] !== "*") re += "[^/]*";
    else if (g[i + 2] === "/") {
      re += "(?:.*/)?"; // "**/": zero or more folders
      i += 2;
    } else {
      re += ".*";
      i += 1;
    }
  }
  return new RegExp(`^${re}$`);
}

function compile(ignore) {
  return ignore.map((entry, i) => {
    const e = checkIgnore(entry, `ignore[${i}]`);
    const prefix = e.id.endsWith("*") ? e.id.slice(0, -1) : null;
    return { id: e.id, reason: e.reason, file: e.file ? globToRegExp(e.file) : null, matches: (id) => (prefix !== null ? id.startsWith(prefix) : id === e.id) };
  });
}

/** The paths an evidence entry is about: its file, its scene, and the scene of its finding. */
const pathsOf = (e, f) => [e && typeof e === "object" ? clean(e.file) : null, e && typeof e === "object" ? clean(e.scene) : null, clean(f.scene)].filter(Boolean);

/**
 * Leaves out what the config ignores. A rule without `file` drops every finding its id pattern matches; a rule
 * with `file` removes only the evidence about matching files (a finding without evidence goes by its scene), and
 * drops the finding when no evidence is left. Returns new arrays; the findings passed in are not changed.
 */
export function applyIgnores(findings, config) {
  const rules = compile(config?.ignore ?? []);
  if (!rules.length) return { findings: [...findings], ignored: [] };
  const kept = [];
  const ignored = [];
  const note = (f, used, extra = {}) => {
    const reasons = [...new Set(used.map((r) => r.reason).filter(Boolean))];
    ignored.push({ id: f.id, ...(f.scene ? { scene: f.scene } : {}), ...(reasons.length ? { reason: reasons.join("; ") } : {}), ...extra });
  };
  for (const f of findings) {
    const hits = rules.filter((r) => r.matches(f.id));
    if (!hits.length) {
      kept.push(f);
      continue;
    }
    const whole = hits.find((r) => !r.file);
    if (whole) {
      note(f, [whole]);
      continue;
    }
    const evidence = Array.isArray(f.evidence) ? f.evidence : [];
    if (!evidence.length) {
      const scene = clean(f.scene);
      const r = scene && hits.find((h) => h.file.test(scene));
      if (r) note(f, [r]);
      else kept.push(f);
      continue;
    }
    const used = new Set();
    const left = evidence.filter((e) => {
      const paths = pathsOf(e, f);
      const r = hits.find((h) => paths.some((p) => h.file.test(p)));
      if (r) used.add(r);
      return !r;
    });
    if (left.length === evidence.length) kept.push(f);
    else if (!left.length) note(f, [...used]);
    else {
      kept.push({ ...f, evidence: left });
      note(f, [...used], { evidence_removed: evidence.length - left.length });
    }
  }
  return { findings: kept, ignored };
}
