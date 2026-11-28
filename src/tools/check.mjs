// optimizer_check: the audit, and the last benchmark when there is one, against budgets. For CI: exit code 1 when
// a budget fails. Budgets come from gameoptimizer.json and the `budgets` input; a baseline of findings lets a
// project with known debt fail only on what is new.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Project, OptimizerError } from "../project.mjs";
import { audit, worldScenes } from "../audit.mjs";
import { World, summarize } from "../world.mjs";
import { loadReport } from "../bench.mjs";
import { loadConfig, checkBudgets, BUDGETS, TARGETS } from "../config.mjs";
import { toSarif, findingKey } from "../sarif.mjs";
import { VERSION } from "../version.mjs";

const BASELINE = "audit-baseline.json";
const stateDir = (project) => join(project.root, ".gameoptimizer");
const round = (v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v);
const maxOf = (list) => {
  const nums = list.filter((v) => typeof v === "number");
  return nums.length ? Math.max(...nums) : null;
};

// Static budgets read the audit; `n` holds the finding counts they judge (only new findings with new_only).
const STATIC = {
  score_min: (a) => a.score,
  high_max: (a, n) => n.high,
  medium_max: (a, n) => n.medium,
  findings_max: (a, n) => n.high + n.medium + n.low,
  texture_vram_mb_max: (a) => a.textures?.vram_mb,
  view_triangles_max: (a) => maxOf(a.scenes.map((s) => s.costmap?.totals?.viewTrianglesMax)) ?? skip("no 3D scene with a cost map was audited"),
  view_draws_max: (a) => maxOf(a.scenes.map((s) => s.costmap?.totals?.viewDrawsMax)) ?? skip("no 3D scene with a cost map was audited"),
  scene_nodes_max: (a, n, ctx) => ctx.sceneNodes() ?? skip("no scene was audited"),
};

// Measured budgets read a benchmark report. The dummy renderer of a headless run reports 0 draw calls and 0 video
// memory: that is no measurement, so it is skipped rather than passed.
const gpu = (v, what) => (v === 0 ? skip(`the report has 0 ${what}: a headless run draws nothing`) : v);
const MEASURED = {
  frame_ms_p50_max: (r) => r.frame_ms?.p50,
  frame_ms_p99_max: (r) => r.frame_ms?.p99,
  hitches_max: (r) => r.hitch_count,
  draw_calls_max: (r) => gpu(r.monitors?.draw_calls?.max, "draw calls"),
  video_mem_mb_max: (r) => gpu(r.monitors?.video_mem_mb?.max, "video memory"),
  nodes_max: (r) => r.monitors?.nodes?.max,
};

class Skip {
  constructor(reason) {
    this.reason = reason;
  }
}
const skip = (reason) => new Skip(reason);

/** Budgets from the `budgets` input: an object, a JSON string, or "name=value,name=value" from the command line. */
function inputBudgets(v) {
  if (v === undefined) return {};
  let obj = v;
  if (typeof v === "string") {
    const s = v.trim();
    if (s.startsWith("{")) {
      try {
        obj = JSON.parse(s);
      } catch (e) {
        throw new OptimizerError(`budgets is not valid JSON: ${e.message}`);
      }
    } else {
      obj = {};
      for (const part of s.split(",").filter((x) => x.trim())) {
        const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(\S+)\s*$/.exec(part);
        if (!m) throw new OptimizerError(`budgets: cannot read "${part}".`, "Write --budgets high_max=0,score_min=80 or a JSON object.");
        const n = Number(m[2]);
        obj[m[1]] = m[2] === "null" ? null : Number.isNaN(n) ? m[2] : n; // a word stays a word, so the error shows it
      }
    }
  }
  return checkBudgets(obj, "budgets", { allowNull: true });
}

/** The report for the measured budgets: the one asked for, else "baseline", else the newest. Null when none. */
function pickReport(project, run) {
  const parse = (label) => {
    try {
      return loadReport(project, label);
    } catch (e) {
      if (e instanceof SyntaxError) throw new OptimizerError(`Benchmark report "${label}" is not valid JSON: ${e.message}`);
      throw e;
    }
  };
  if (run) return parse(run); // asked for by name: missing is an error
  const dir = join(stateDir(project), "bench");
  if (existsSync(join(dir, "baseline.json"))) return parse("baseline");
  const list = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })) : [];
  list.sort((a, b) => b.t - a.t || (a.f < b.f ? 1 : -1));
  return list.length ? parse(join(dir, list[0].f)) : null;
}

function readBaseline(project) {
  const file = join(stateDir(project), BASELINE);
  if (!existsSync(file)) throw new OptimizerError(`No audit baseline at ${file}.`, "Run check with save_baseline (--save-baseline) once on the accepted state, then use new_only.");
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return { file, keys: new Set(data.findings.map((f) => f.key)) };
  } catch (e) {
    throw new OptimizerError(`${file} is not an audit baseline: ${e.message}`, "Save it again with save_baseline.");
  }
}

function writeBaseline(project, findings) {
  const dir = stateDir(project);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, ".gdignore"))) writeFileSync(join(dir, ".gdignore"), "");
  // Sorted and without a timestamp, so a committed baseline only changes when the findings do.
  const list = findings.map((f) => ({ key: findingKey(f), id: f.id, severity: f.severity, title: f.title })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const file = join(dir, BASELINE);
  writeFileSync(file, JSON.stringify({ tool: "godotwright-gameoptimizer", version: VERSION, findings: list }, null, 1) + "\n");
  return file;
}

const countOf = (list) => {
  const c = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of list) if (f.severity in c) c[f.severity]++;
  return c;
};

export function check(a = {}) {
  const project = new Project(a.project ?? ".");
  const config = loadConfig(project);
  const budgets = { ...(config.budgets ?? {}), ...inputBudgets(a.budgets) };
  for (const k of Object.keys(budgets)) if (budgets[k] === null) delete budgets[k];
  const baseline = a.new_only ? readBaseline(project) : null;

  const r = audit(project, { target: a.target });
  const fresh = baseline ? r.findings.filter((f) => !baseline.keys.has(findingKey(f))) : null;
  const counts = countOf(fresh ?? r.findings);
  const ctx = {
    sceneNodes() {
      // Every scene the audit looked at, also the ones without 3D content that its scene reports leave out.
      const nodes = new Map(r.scenes.map((s) => [s.scene, s.summary.nodes]));
      const world = new World(project);
      for (const s of worldScenes(project, world, {})) if (!nodes.has(s) && project.exists(s)) nodes.set(s, summarize(world.flatten(s)).nodes);
      return maxOf([...nodes.values()]);
    },
  };

  const names = Object.keys(BUDGETS).filter((k) => k in budgets);
  const measured = names.some((k) => k in MEASURED);
  const report = measured ? pickReport(project, a.run) : null;
  const rows = names.map((name) => {
    const limit = budgets[name];
    let value;
    if (name in STATIC) value = STATIC[name](r, counts, ctx);
    else if (!report) value = skip("no benchmark report: run optimizer_bench (--label baseline) first, or pass run");
    else if (!(report.report.frames > 0)) value = skip(`the report ${basename(report.file)} measured no frames`);
    else value = MEASURED[name](report.report);
    if (value instanceof Skip) return { budget: name, value: null, limit, skipped: true, reason: value.reason };
    if (typeof value !== "number") return { budget: name, value: null, limit, skipped: true, reason: report && name in MEASURED ? `the report ${basename(report.file)} has no value for it` : "the audit has no value for it" };
    const passed = name.endsWith("_min") ? value >= limit : value <= limit;
    return { budget: name, value: round(value), limit, passed };
  });

  const out = {
    passed: !rows.some((x) => x.passed === false),
    target: r.project.target,
    score: r.score,
    budgets: rows,
    findings: r.counts,
  };
  if (report) out.run = report.report.label ?? basename(report.file, ".json");
  if (fresh) {
    out.new_findings = fresh.map((f) => ({ id: f.id, severity: f.severity, title: f.title, ...(f.scene ? { scene: f.scene } : {}) }));
    out.baseline_file = baseline.file;
  }
  if (r.ignored) out.ignored = r.ignored.length;
  if (a.sarif) {
    const file = resolve(a.sarif);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(toSarif(r, { version: VERSION, known: baseline?.keys }), null, 1) + "\n");
    out.sarif_file = file;
  }
  if (a.save_baseline) out.baseline_file = writeBaseline(project, r.findings);
  if (!rows.length) out.note = 'No budgets set: add "budgets" to gameoptimizer.json or pass budgets.';
  return out;
}

const fmt = (v) => (v === null || v === undefined ? "-" : typeof v === "number" ? v.toLocaleString("en-US") : String(v));
const sev = { high: "HIGH  ", medium: "MEDIUM", low: "LOW   ", info: "INFO  " };

/** A pass/fail table for the terminal and CI logs. */
export function checkText(r) {
  const failed = r.budgets.filter((b) => b.passed === false).length;
  const skipped = r.budgets.filter((b) => b.skipped).length;
  const summary = r.budgets.length ? `${failed} of ${r.budgets.length} budgets failed${skipped ? `, ${skipped} skipped` : ""}` : "no budgets";
  const L = [`check ${r.passed ? "PASSED" : "FAILED"}: ${summary}   (target ${r.target}, score ${r.score}/100${r.run ? `, run ${r.run}` : ""})`];
  if (r.budgets.length) {
    const rows = r.budgets.map((b) => [b.budget, fmt(b.value), `${b.budget.endsWith("_min") ? ">=" : "<="} ${fmt(b.limit)}`, b.skipped ? `skipped: ${b.reason}` : b.passed ? "pass" : "FAIL"]);
    const w = [0, 1, 2].map((i) => Math.max(["budget", "value", "limit"][i].length, ...rows.map((x) => x[i].length)));
    L.push("", `  ${"budget".padEnd(w[0])}  ${"value".padStart(w[1])}  ${"limit".padEnd(w[2])}  result`);
    for (const x of rows) L.push(`  ${x[0].padEnd(w[0])}  ${x[1].padStart(w[1])}  ${x[2].padEnd(w[2])}  ${x[3]}`);
  }
  const c = r.findings;
  L.push("", `findings: ${c.high} high, ${c.medium} medium, ${c.low} low, ${c.info} info${r.ignored ? ` (${r.ignored} ignored by gameoptimizer.json)` : ""}`);
  if (r.new_findings) {
    L.push(`new since the baseline: ${r.new_findings.length}`);
    for (const f of r.new_findings) L.push(`  ${sev[f.severity] ?? f.severity} ${f.title}   [${f.id}]${f.scene ? ` ${f.scene}` : ""}`);
  }
  if (r.sarif_file) L.push(`sarif: ${r.sarif_file}`);
  if (r.baseline_file) L.push(`baseline: ${r.baseline_file}`);
  if (r.note) L.push("", r.note);
  return L.join("\n");
}

const budgetProps = Object.fromEntries(Object.entries(BUDGETS).map(([k, d]) => [k, { type: ["number", "null"], description: d }]));

export const TOOLS = [
  {
    name: "optimizer_check",
    title: "Check the project against budgets (CI)",
    description:
      "For CI and pull requests: runs the audit (and reads the last benchmark report, when budgets need measured numbers) and judges each budget pass or fail. Budgets come from gameoptimizer.json at the project root (\"budgets\", \"ignore\", \"target\"), overridden by the budgets input. Static budgets need no Godot: score_min, high_max, medium_max, findings_max, texture_vram_mb_max, view_triangles_max, view_draws_max, scene_nodes_max. Measured budgets read an optimizer_bench report: frame_ms_p50_max, frame_ms_p99_max, hitches_max, draw_calls_max, video_mem_mb_max, nodes_max; without a report they are skipped, never passed. save_baseline records today's findings so new_only fails only on new ones; sarif writes a SARIF 2.1.0 file for code scanning. The command exits 1 when a budget fails.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
        target: { type: "string", enum: TARGETS, description: "Hardware the game ships on (desktop, mobile, web, steamdeck, vr). Default: `target` in gameoptimizer.json, else desktop." },
        budgets: { type: "object", properties: budgetProps, additionalProperties: false, description: 'Budgets that override gameoptimizer.json; null drops one. On the command line: --budgets high_max=0,score_min=80 or a JSON object.' },
        run: { type: "string", description: 'Benchmark report for the measured budgets: a label or a .json file. Default: "baseline" if it exists, else the newest report.' },
        save_baseline: { type: "boolean", description: "Write the current findings to .gameoptimizer/audit-baseline.json (commit it to share it with CI)." },
        new_only: { type: "boolean", description: "The findings budgets (high_max, medium_max, findings_max) count only findings that are not in the saved baseline; they are listed as new_findings." },
        sarif: { type: "string", description: "Also write the findings as SARIF 2.1.0 to this file (relative to the current folder)." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: check,
    cli: { command: "check", positional: ["project"], summary: "audit and benchmark against budgets, for CI (exit 1 on a fail)" },
    text: checkText,
    exitCode: (r) => (r.passed ? 0 : 1),
  },
];
