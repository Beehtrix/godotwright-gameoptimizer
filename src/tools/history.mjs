// optimizer_history: every benchmark run of a project, oldest first, with the change against the baseline.
// Also the reader of .gameoptimizer/bench that optimizer_status and optimizer_report use.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Project } from "../project.mjs";
import { loadReport } from "../bench.mjs";

export const projectProp = { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." };

/** Every .gameoptimizer/bench/*.json, oldest first by file time (bench writes the file when the run ends). */
export function benchRuns(project) {
  const dir = join(project.root, ".gameoptimizer", "bench");
  if (!existsSync(dir)) return [];
  const runs = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    const st = statSync(file);
    if (!st.isFile()) continue;
    const run = { label: name.slice(0, -5), file, mtime: st.mtimeMs, time: st.mtime.toISOString(), report: null };
    try {
      run.report = loadReport(project, file).report;
    } catch (e) {
      run.error = `unreadable report: ${e.message}`;
    }
    runs.push(run);
  }
  return runs.sort((a, b) => a.mtime - b.mtime || a.label.localeCompare(b.label));
}

const pct = (a, b) => (typeof a === "number" && typeof b === "number" && a > 0 ? Math.round(((b - a) / a) * 1000) / 10 : null);
const pick = (obj, keys) => (obj && typeof obj === "object" ? Object.fromEntries(keys.map((k) => [k, obj[k] ?? null])) : null);

// The same report fields optimizer_compare reads, under the metric names it prints.
export const DELTAS = [
  ["frame_ms p50", (r) => r.frame_ms?.p50],
  ["frame_ms p99", (r) => r.frame_ms?.p99],
  ["draw calls (avg)", (r) => r.monitors?.draw_calls?.avg],
  ["video memory MB (max)", (r) => r.monitors?.video_mem_mb?.max],
];

const setup = (r) => JSON.stringify([r.renderer, r.resolution, r.adapter]);

function row(run, base) {
  if (!run.report) return { label: run.label, time: run.time, error: run.error };
  const r = run.report;
  const m = r.monitors ?? {};
  const out = {
    label: run.label,
    time: run.time,
    scene: typeof r.scene === "string" ? r.scene.replace(/^res:\/\//, "") : null,
    mode: r.mode ?? null,
    renderer: r.renderer ?? null,
    adapter: r.adapter ?? null,
    resolution: Array.isArray(r.resolution) ? r.resolution.join("x") : (r.resolution ?? null),
    frames: r.frames ?? null,
    frame_ms: pick(r.frame_ms, ["p50", "p95", "p99", "max"]),
    hitch_count: r.hitch_count ?? null,
    monitors: {
      draw_calls: pick(m.draw_calls, ["avg", "max"]),
      primitives: pick(m.primitives, ["avg"]),
      objects: pick(m.objects, ["avg"]),
      video_mem_mb: pick(m.video_mem_mb, ["max"]),
      texture_mem_mb: pick(m.texture_mem_mb, ["max"]),
      nodes: pick(m.nodes, ["max"]),
    },
  };
  if (base === run) out.baseline = true;
  else if (base?.report) {
    out.vs_baseline = Object.fromEntries(DELTAS.map(([name, get]) => [name, pct(get(base.report), get(r))]));
    if (setup(base.report) !== setup(r)) out.comparable = false;
  }
  return out;
}

/** The history of a project's runs: one row per run, deltas against the run labelled `baseline`. */
export function history(project, { baseline = "baseline" } = {}) {
  const runs = benchRuns(project);
  const base = runs.find((r) => r.label === baseline && r.report) ?? null;
  const rows = runs.map((r) => row(r, base));
  const warnings = [];
  if (runs.length && !base) warnings.push(`No readable run labelled "${baseline}": changes against the baseline are left out.`);
  if (rows.some((r) => r.comparable === false)) warnings.push("Runs marked comparable: false differ from the baseline in renderer, resolution or GPU: their changes are not a fair comparison.");
  return { baseline: base ? baseline : null, runs: rows, ...(warnings.length ? { warnings } : {}) };
}

const sign = (v) => (v == null ? "" : `${v > 0 ? "+" : ""}${v}%`);
const cell = (v) => (v == null ? "-" : String(v));

function text(r) {
  if (!r.runs.length) return "No benchmark runs yet: gameoptimizer bench --label baseline";
  const head = ["run", "time (UTC)", "p50 ms", "p99 ms", "hitches", "draws avg", "video MB", "p50 vs base", "p99 vs base"];
  const lines = r.runs.map((x) =>
    x.error
      ? [x.label, x.time.slice(0, 16).replace("T", " "), x.error]
      : [x.label + (x.baseline ? " *" : ""), x.time.slice(0, 16).replace("T", " "), cell(x.frame_ms?.p50), cell(x.frame_ms?.p99), cell(x.hitch_count), cell(x.monitors.draw_calls?.avg), cell(x.monitors.video_mem_mb?.max), sign(x.vs_baseline?.["frame_ms p50"]), sign(x.vs_baseline?.["frame_ms p99"])],
  );
  const widths = head.map((h, i) => Math.max(h.length, ...lines.map((l) => (l.length === head.length ? String(l[i] ?? "").length : 0))));
  const fmt = (l) => (l.length === head.length ? l.map((v, i) => String(v).padEnd(widths[i])).join("  ") : l.join("  ")).trimEnd();
  return [fmt(head), ...lines.map(fmt), ...(r.baseline ? [`* baseline: ${r.baseline}`] : []), ...(r.warnings ?? []).map((w) => `note: ${w}`)].join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_history",
    title: "Every benchmark run, oldest first",
    description:
      "Lists every optimizer_bench run of the project, oldest first: label, time, scene, mode, renderer, GPU, resolution, frames, frame time percentiles (p50, p95, p99, max), hitches, draw calls (avg, max), primitives, objects drawn, video and texture memory, node count, and for each run the change in percent of p50, p99, draw calls and video memory against the baseline run. Use it to see the whole road of fixes at once; optimizer_compare judges one run in detail.",
    inputSchema: { type: "object", properties: { project: projectProp, baseline: { type: "string", description: 'Label of the run the changes are measured against (default "baseline").' } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "history", positional: ["project"], summary: "every benchmark run, oldest first, against the baseline" },
    handler(a) {
      return history(new Project(a.project ?? "."), { baseline: a.baseline ?? "baseline" });
    },
    text,
  },
];
