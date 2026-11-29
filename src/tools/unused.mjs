// optimizer_unused: files that nothing in the project refers to, grouped by folder. Read-only: it never deletes.
import { posix } from "node:path";
import { Project } from "../project.mjs";
import { buildDeps, findUnused } from "../deps.mjs";

const mb = (b) => Math.round((b / 1048576) * 100) / 100;
const kb = (b) => Math.round(b / 102.4) / 10;
const folderOf = (f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/") + 1) : "./");

/** Folders whose every file is unused and that hold nothing the game reaches: one filter entry covers them. */
function deadFolders(graph, unused, reached) {
  const files = new Set(unused.map((u) => u.file));
  const live = new Set();
  for (const f of graph.nodes) {
    if (files.has(f)) continue;
    // A folder stays when anything in it is reached or packed for another reason.
    for (let i = f.indexOf("/"); i > 0; i = f.indexOf("/", i + 1)) live.add(f.slice(0, i + 1));
  }
  const dead = new Set();
  for (const u of unused) for (let i = u.file.indexOf("/"); i > 0; i = u.file.indexOf("/", i + 1)) if (!live.has(u.file.slice(0, i + 1))) dead.add(u.file.slice(0, i + 1));
  // Only the topmost dead folder of each branch.
  return [...dead].filter((d) => ![...dead].some((o) => o !== d && d.startsWith(o))).sort();
}

export function unusedReport(project, { folder, limit = 100, excludeFilter = false } = {}) {
  const graph = buildDeps(project);
  const u = findUnused(project, graph);
  // The folder as a project-relative prefix; "res://", "./", "." and the project root itself are the whole project.
  const rel = folder ? posix.normalize(project.rel(folder)).replace(/\/+$/, "") : "";
  const prefix = rel && rel !== "." ? `${rel}/` : "";
  const list = u.unused.filter((x) => x.file.startsWith(prefix));
  const dead = deadFolders(graph, u.unused, u.reached);
  const deadOf = (f) => dead.find((d) => f.startsWith(d));
  const groups = new Map();
  for (const x of list) {
    const k = folderOf(x.file);
    const g = groups.get(k) ?? { folder: k, files: 0, bytes: 0, list: [] };
    g.files++;
    g.bytes += x.bytes;
    g.list.push(x);
    groups.set(k, g);
  }
  const sorted = [...groups.values()].sort((a, b) => b.bytes - a.bytes || a.folder.localeCompare(b.folder));
  let room = Math.max(0, limit);
  const folders = sorted.map((g) => {
    g.list.sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file));
    const shown = g.list.slice(0, room);
    room -= shown.length;
    return {
      folder: g.folder,
      files: g.files,
      mb: mb(g.bytes),
      ...(g.folder !== "./" && dead.some((d) => g.folder.startsWith(d)) ? { whole_folder: true } : {}),
      list: shown.map((x) => ({ file: x.file, kb: kb(x.bytes), ...(x.shipped ? {} : { excluded: true }) })),
      ...(shown.length < g.list.length ? { more: g.list.length - shown.length } : {}),
    };
  });
  const bytes = list.reduce((a, x) => a + x.bytes, 0);
  const shipped = list.filter((x) => x.shipped);
  const caveats = ["Only paths that appear in the project's files are seen. Names read from save data, the network or user input, or paths built over several variables, are not: check a file before deleting it, delete through git, and run the game after."];
  if (!graph.mainScene) caveats.push("No main scene: application/run/main_scene is not set or names a file that is not there, so nothing is reached from it and the list holds everything the other roots do not reach.");
  for (const b of u.broad.slice(0, 5)) caveats.push(`${b.from}${b.line ? `:${b.line}` : ""} builds paths from res:// itself ("res://" + ...): any file could be loaded that way, so this list cannot rule it out.`);
  if (graph.compressed) caveats.push(`${graph.compressed} binary resources are saved compressed: what they refer to is not seen, and may be listed here.`);
  if (graph.unresolvedUids) caveats.push(`${graph.unresolvedUids} uid:// references could not be resolved (no .uid file, .import file or resource header holds them): the files they point at may be listed here.`);
  if (graph.nodes.some((f) => f.endsWith(".cs"))) caveats.push("C# scripts are all kept: the build compiles every .cs file into the game's assembly.");
  const result = {
    project: project.root,
    checked: u.checked,
    ...(prefix ? { folder: prefix } : {}),
    unused: { files: list.length, mb: mb(bytes), shipped_files: shipped.length, shipped_mb: mb(shipped.reduce((a, x) => a + x.bytes, 0)) },
    folders,
    dynamic_prefixes: u.honoured.map((d) => ({ prefix: d.prefix, from: d.from, ...(d.line ? { line: d.line } : {}), ...(d.via ? { via: d.via } : {}) })),
    skipped: { addons: u.addons, companions: u.companionFiles, not_exported: u.notExported, orphan_companions: u.orphanCompanions },
    ...(graph.missing.length ? { broken_references: { count: graph.missing.length, first: graph.missing.slice(0, 5) } } : {}),
    caveats,
  };
  if (excludeFilter && list.length) {
    // Whole folders as "folder/*", the rest as paths; Godot splits the filter on commas.
    const entries = [...new Set(list.filter((x) => x.shipped).map((x) => (deadOf(x.file) ? `${deadOf(x.file)}*` : x.file)))].filter((e) => !e.includes(","));
    result.exclude_filter = {
      add: entries.join(", "),
      presets: graph.presets.map((p) => ({ name: p.name, current: p.excludeText, set: [p.excludeText, entries.join(", ")].filter(Boolean).join(", ") })),
      note: graph.presets.length ? "Set exclude_filter of each [preset.N] in export_presets.cfg to `set` (or in the editor: Export, Resources, Filters to exclude)." : "No export_presets.cfg yet: add the line as exclude_filter to each preset once you create them.",
    };
  }
  result.next = list.length ? "Review the list, then delete with git (git rm) or add exclude_filter to the export presets; run the game and optimizer_audit after." : "Nothing unused.";
  return result;
}

function text(r) {
  const L = [r.unused.files ? `${r.unused.files} unused file${r.unused.files === 1 ? "" : "s"}, ${r.unused.mb} MB (of ${r.checked} checked; nothing refers to them)` : r.folder ? `Nothing unused under ${r.folder} (of the ${r.checked} files an export packs).` : `Nothing unused: every one of the ${r.checked} files an export packs is referred to.`];
  if (r.unused.shipped_files !== r.unused.files) L.push(`  ${r.unused.shipped_files} of them (${r.unused.shipped_mb} MB) ship in an export; the rest the presets already leave out`);
  for (const g of r.folders) {
    L.push(`  ${g.folder}  ${g.files} file${g.files === 1 ? "" : "s"}, ${g.mb} MB${g.whole_folder ? "  (whole folder)" : ""}`);
    for (const x of g.list) L.push(`    ${x.file}  ${x.kb} KB${x.excluded ? "  (excluded from export)" : ""}`);
    if (g.more) L.push(`    ... ${g.more} more`);
  }
  if (r.dynamic_prefixes.length) L.push("", `Kept, paths built at run time: ${r.dynamic_prefixes.map((d) => `${d.prefix} (${d.from}${d.line ? `:${d.line}` : ""})`).join(", ")}`);
  const s = r.skipped;
  const skipped = [s.addons.files && `${s.addons.files} files in addons/ (${s.addons.unreached} not reached)`, s.companions && `${s.companions} .import/.uid companions (counted with their asset)`, s.not_exported && `${s.not_exported} files an export does not pack (text, docs, source art)`].filter(Boolean);
  if (skipped.length) L.push("", `Not checked: ${skipped.join(", ")}`);
  if (r.broken_references) L.push(`Broken references: ${r.broken_references.count}, e.g. ${r.broken_references.first.map((m) => `${m.from} -> ${m.to}`).join(", ")}`);
  for (const c of r.caveats) L.push(`note: ${c}`);
  if (r.exclude_filter) L.push("", `exclude_filter: ${r.exclude_filter.add}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_unused",
    title: "Find files nothing refers to",
    description:
      "Lists the files no part of the game reaches, grouped by folder with their size: the roots are the main scene, autoloads, project settings that name files, export presets (picked files, include_filter), GDExtensions and C# scripts; it follows ext_resource, preload, extends, load, change_scene_to_file, every res:// and uid:// string, bare file names in strings, class_name uses and asset imports. A path built at run time (\"res://levels/\" + name, \"res://enemies/%s.tscn\" % id) keeps its whole folder; the result lists the prefixes it kept and the caveats. Skips addons/ (counted only), .import and .uid companions, hidden and .gdignore'd folders. Read-only: it never deletes. With exclude_filter it also returns the line for export_presets.cfg that keeps the files out of the build.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
        folder: { type: "string", description: "Only list unused files under this folder (res:// or project-relative)." },
        limit: { type: "number", description: "How many files to list in total, largest folders first (default 100). Totals always count every file." },
        exclude_filter: { type: "boolean", description: "Also return an exclude_filter value for export_presets.cfg that leaves these files out of the export." },
      },
    },
    annotations: { readOnlyHint: true },
    handler(a) {
      return unusedReport(new Project(a.project ?? "."), { folder: a.folder, limit: a.limit ?? 100, excludeFilter: !!a.exclude_filter });
    },
    cli: { command: "unused", positional: ["project"], summary: "files nothing refers to, by folder (read-only)" },
    text,
    exitCode: () => 0,
  },
];
