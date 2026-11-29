// optimizer_report: one Markdown page for a pull request or a person: the audit, the fixes applied, every
// benchmark run and the latest run judged against the baseline.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Project } from "../project.mjs";
import { audit } from "../audit.mjs";
import { compare } from "../bench.mjs";
import { journalEntries } from "../journal.mjs";
import { VERSION } from "../version.mjs";
import { history, projectProp } from "./history.mjs";

// A table cell: one line, no column breaks.
const md = (v) => (v == null || v === "" ? "-" : String(v).replace(/\r?\n/g, " ").replace(/\|/g, "\\|"));
const code = (v) => `\`${String(v).replace(/`/g, "'")}\``;
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(md).join(" | ")} |`)];
const when = (iso) => iso.slice(0, 16).replace("T", " ");
const signed = (v) => (v == null ? "-" : `${v > 0 ? "+" : ""}${v}%`);

function auditSection(a, top) {
  const c = a.counts;
  const L = ["## Audit", "", `Score **${a.score}**/100: ${c.high} high, ${c.medium} medium, ${c.low} low, ${c.info} info.`, ""];
  if (a.findings.length) {
    L.push(...table(["#", "id", "severity", "title"], a.findings.slice(0, top).map((f) => [f.n, code(f.id), f.severity, f.title])));
    if (a.findings.length > top) L.push("", `And ${a.findings.length - top} more: \`gameoptimizer audit\` lists them all.`);
  } else L.push("No findings.");
  if (a.plan.steps.length) {
    L.push("", "### Plan", "");
    // The plan's commands name the project folder; a report for a pull request must not carry a local path.
    const local = (cli) => (a.project?.root ? cli.split(`'${a.project.root}'`).join(".").split(`"${a.project.root}"`).join(".").split(a.project.root).join(".") : cli);
    for (const s of a.plan.steps) L.push(`${s.step}. ${s.optional ? "(optional) " : ""}${s.title}: ${code(local(s.cli))} (${s.risk})`);
  }
  if (a.plan.manual.length) L.push("", `Changes by hand (\`gameoptimizer explain <id>\` says what to change): ${a.plan.manual.map(code).join(", ")}.`);
  return L;
}

function journalSection(entries) {
  const L = ["## Fixes applied", ""];
  if (!entries.length) return [...L, "No fixes applied yet."];
  return [...L, ...table(["#", "fix", "time (UTC)", "files changed", "files created", "files deleted"], entries.map((e) => [e.id, code(e.fix), when(e.time), e.changed?.length ?? 0, e.created?.length ?? 0, e.deleted?.length ?? 0]))];
}

function benchSection(h) {
  const L = ["## Benchmarks", ""];
  if (!h.runs.length) return [...L, "No benchmark runs yet."];
  const rows = h.runs.map((r) =>
    r.error
      ? [code(r.label), when(r.time), r.error, "-", "-", "-", "-", "-", "-", "-", "-"]
      : [code(r.label) + (r.baseline ? " (baseline)" : ""), when(r.time), r.scene, [r.renderer, r.resolution].filter(Boolean).join(", "), r.frame_ms?.p50, r.frame_ms?.p99, r.hitch_count, r.monitors.draw_calls?.avg, r.monitors.video_mem_mb?.max, signed(r.vs_baseline?.["frame_ms p50"]), signed(r.vs_baseline?.["draw calls (avg)"])],
  );
  L.push(...table(["run", "time (UTC)", "scene", "renderer", "p50 ms", "p99 ms", "hitches", "draw calls", "video MB", "p50 vs baseline", "draws vs baseline"], rows));
  const adapters = [...new Set(h.runs.map((r) => r.adapter).filter(Boolean))];
  if (adapters.length) L.push("", `GPU: ${adapters.join("; ")}.`);
  for (const w of h.warnings ?? []) L.push("", `> ${w}`);
  return L;
}

function compareSection(c) {
  const L = ["## Latest run against the baseline", "", `${code(c.run)} against ${code(c.baseline)}: **${c.verdict}** (performance ${c.performance}, picture ${c.visual}${c.worst_picture_change_percent != null ? `, worst station ${c.worst_picture_change_percent}% of pixels changed` : ""}).`, ""];
  L.push(...table(["metric", "before", "after", "change", "verdict"], c.metrics.map((m) => [m.metric, m.before, m.after, signed(m.change_percent), m.verdict])));
  for (const w of c.warnings) L.push("", `> ${w}`);
  return L;
}

/** The report as Markdown. No absolute paths: it is meant to be pasted where others read it. */
export function buildReport(project, { top = 10, withAudit = true, baseline = "baseline" } = {}) {
  const L = [`# Performance report: ${project.name || "Godot project"}`, ""];
  const facts = [project.engineVersion && `Godot ${project.engineVersion}`, project.renderer, project.mainScene && `main scene ${code(project.mainScene)}`].filter(Boolean);
  const a = withAudit ? audit(project) : null;
  if (a) facts.push(`target ${a.project.target}`);
  L.push(`${facts.join(", ")}. Made with gameoptimizer ${VERSION}.`, "");
  if (a) L.push(...auditSection(a, top), "");
  L.push(...journalSection(journalEntries(project)), "");
  const h = history(project, { baseline });
  L.push(...benchSection(h), "");
  const latest = [...h.runs].reverse().find((r) => !r.error && !r.baseline);
  if (h.baseline && latest) L.push(...compareSection(compare(project, baseline, latest.label)), "");
  return L.join("\n").replace(/\n+$/, "\n");
}

export const TOOLS = [
  {
    name: "optimizer_report",
    title: "Markdown report for a pull request",
    description:
      "One Markdown page for a pull request or a person: the project, the audit (score, counts, the top findings as a table, the plan), the fixes applied from the journal, every benchmark run as a table with the change against the baseline, and the latest run compared with the baseline (metrics, verdict, picture). With write it is also saved as .gameoptimizer/report.md. Contains no absolute paths.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectProp,
        write: { type: "boolean", description: "Also write the report to .gameoptimizer/report.md." },
        top: { type: "number", description: "How many findings the audit table lists (default 10)." },
        audit: { type: "boolean", description: "Include the audit (default true). false: only the journal and the benchmarks, which takes no time on a large project." },
        baseline: { type: "string", description: 'Label of the baseline run (default "baseline").' },
      },
    },
    // With write it saves .gameoptimizer/report.md, replacing its own earlier copy; the project is not touched.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "report", positional: ["project"], summary: "Markdown report: audit, fixes, benchmarks (--write saves it)" },
    handler(a) {
      const project = new Project(a.project ?? ".");
      const top = Number.isFinite(a.top) && a.top >= 0 ? Math.floor(a.top) : 10;
      const markdown = buildReport(project, { top, withAudit: a.audit !== false, baseline: a.baseline ?? "baseline" });
      if (!a.write) return { markdown };
      // Like bench: the state folder carries a .gdignore so Godot never imports it.
      const dir = join(project.root, ".gameoptimizer");
      mkdirSync(dir, { recursive: true });
      if (!existsSync(join(dir, ".gdignore"))) writeFileSync(join(dir, ".gdignore"), "");
      const file = join(dir, "report.md");
      writeFileSync(file, markdown);
      return { markdown, file };
    },
    text: (r) => r.markdown.replace(/\n$/, ""),
  },
];
