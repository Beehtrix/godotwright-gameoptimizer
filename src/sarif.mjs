// SARIF 2.1.0 from an audit, for code scanning (GitHub, GitLab, Azure DevOps): one rule per finding id, one
// result per place a finding names, and a fingerprint per result that stays the same while the finding does.
// Code scanning reads a relative URI from the root of the repository, so when the Godot project is a folder of the
// repository its path goes in front of every URI (`prefix`). Fingerprints stay project-relative: moving the
// project inside the repository, or another prefix, keeps every result's identity.
import { createHash } from "node:crypto";
import { VERSION } from "./version.mjs";

export const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
const REPO = "https://github.com/laaielichter/godotwright-gameoptimizer";
const HELP_URI = `${REPO}#what-the-audit-looks-at`;
const LEVEL = { high: "error", medium: "warning", low: "note", info: "note" };
const RANK = { high: 0, medium: 1, low: 2, info: 3 };
const MAX_PLACES = 10;

const clean = (p) => (typeof p === "string" && p ? p.replace(/\\/g, "/").replace(/^res:\/\//, "").replace(/^\.?\//, "") : null);
const entries = (f) => (Array.isArray(f.evidence) ? f.evidence.filter((e) => e && typeof e === "object") : []);

/** The identity of a finding across runs: its id, its scene and the files its evidence names, sorted. */
export function findingKey(f) {
  const files = [...new Set(entries(f).map((e) => clean(e.file) ?? clean(e.scene)).filter(Boolean))].sort();
  return [f.id, clean(f.scene) ?? "", files.join(",")].join("|");
}

const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32);
const uriOf = (path) => path.split("/").map(encodeURIComponent).join("/");

/** A folder path as a URI prefix: forward slashes, no "./" or "/" around it, "" for none. */
export function uriPrefix(prefix) {
  if (prefix === undefined || prefix === null) return "";
  return String(prefix).replace(/\\/g, "/").split("/").filter((s) => s && s !== ".").join("/");
}

/** "key: value" for the plain fields of an evidence entry other than where it is. */
function describe(e) {
  const parts = Object.entries(e).filter(([k, v]) => k !== "file" && k !== "line" && v !== undefined && v !== null && typeof v !== "object").map(([k, v]) => `${k}: ${v}`);
  const s = parts.join(", ");
  return s.length > 160 ? s.slice(0, 157) + "..." : s;
}

/** What identifies an evidence entry when its line moves: the code, node, function or asset it names. */
const identity = (e) => String(e.code ?? e.node ?? e.func ?? e.setting ?? e.mesh ?? e.scene ?? e.texture ?? e.script ?? e.path ?? "");

/** The places of a finding: its evidence grouped by file and line, else its scene, else project.godot. */
function places(f) {
  const groups = new Map();
  for (const e of entries(f)) {
    const path = clean(e.file) ?? clean(f.scene);
    if (!path) continue;
    const line = Number.isInteger(e.line) && e.line >= 1 ? e.line : null;
    const k = `${path}:${line ?? ""}`;
    if (!groups.has(k)) groups.set(k, { path, line, notes: [], ids: [] });
    const g = groups.get(k);
    const d = describe(e);
    if (d) g.notes.push(d);
    g.ids.push(identity(e));
  }
  if (!groups.size) {
    const list = entries(f);
    groups.set("", { path: clean(f.scene) ?? "project.godot", line: null, notes: list.map(describe).filter(Boolean), ids: list.map(identity) });
  }
  return [...groups.values()].slice(0, MAX_PLACES);
}

function message(f, notes) {
  let text = f.title.endsWith(".") ? f.title : `${f.title}.`;
  if (notes.length) text += ` ${notes.slice(0, 3).join("; ")}${notes.length > 3 ? `; and ${notes.length - 3} more` : ""}.`;
  if (f.fix?.fix) text += ` Fix: gameoptimizer fix ${f.fix.fix}${f.fix.scene ? ` --scene ${f.fix.scene}` : ""}.`;
  return text;
}

/**
 * The SARIF log of an audit result. Options: version (of this tool), known: a Set of findingKey values from an
 * earlier run, which sets each result's baselineState to "new" or "unchanged", and prefix: the project's folder
 * from the root that code scanning resolves URIs against ("game", or "" when the project is that root).
 */
export function toSarif(audit, { version = VERSION, known, prefix } = {}) {
  const findings = audit.findings ?? [];
  const pre = uriPrefix(prefix);
  const at = (path) => uriOf(pre ? `${pre}/${path}` : path);
  const byId = new Map();
  for (const f of findings) {
    const r = byId.get(f.id);
    if (!r || RANK[f.severity] < RANK[r.severity]) byId.set(f.id, f);
  }
  const ids = [...byId.keys()].sort();
  const rules = ids.map((id) => {
    const f = byId.get(id);
    return {
      id,
      shortDescription: { text: f.title },
      fullDescription: { text: f.detail ?? f.title },
      defaultConfiguration: { level: LEVEL[f.severity] ?? "note" },
      helpUri: HELP_URI,
      help: { text: `What it costs and what to change: gameoptimizer explain ${id}` },
      properties: { tags: ["performance", ...(f.category ? [f.category] : [])], ...(f.category ? { category: f.category } : {}) },
    };
  });
  const index = new Map(ids.map((id, i) => [id, i]));
  const results = [];
  const seen = new Map();
  for (const f of findings) {
    const key = findingKey(f);
    for (const p of places(f)) {
      // Fingerprints leave the line out, so a result keeps its identity when code above it moves.
      let print = hash([f.id, clean(f.scene) ?? "", p.path, [...new Set(p.ids)].sort().join("\n")].join("|"));
      const n = (seen.get(print) ?? 0) + 1;
      seen.set(print, n);
      if (n > 1) print += `-${n}`;
      results.push({
        ruleId: f.id,
        ruleIndex: index.get(f.id),
        level: LEVEL[f.severity] ?? "note",
        message: { text: message(f, p.notes) },
        locations: [{ physicalLocation: { artifactLocation: { uri: at(p.path), uriBaseId: "%SRCROOT%" }, ...(p.line ? { region: { startLine: p.line } } : {}) } }],
        partialFingerprints: { "gameoptimizer/v1": print },
        ...(known ? { baselineState: known.has(key) ? "unchanged" : "new" } : {}),
        properties: { severity: f.severity, ...(f.scene ? { scene: f.scene } : {}) },
      });
    }
  }
  return {
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [
      {
        tool: { driver: { name: "godotwright-gameoptimizer", version, semanticVersion: version, informationUri: REPO, rules } },
        results,
        properties: { ...(audit.project?.target ? { target: audit.project.target } : {}), ...(typeof audit.score === "number" ? { score: audit.score } : {}), ...(audit.counts ? { counts: audit.counts } : {}) },
      },
    ],
  };
}
