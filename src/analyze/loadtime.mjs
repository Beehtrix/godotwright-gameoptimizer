// Load-time rules: what the game loads before its first frame (the main scene and the autoloads, with everything
// they pull in through ext_resource and preload), autoloads that hold heavy content for the whole run, files that
// nothing refers to but an export still packs, and files the game loads that an export preset leaves out.
import { buildDeps, reach, chainOf, loadBytes, findUnused, missingFromExport, RESOURCE_EXT } from "../deps.mjs";
import { textureInventory } from "./textures.mjs";

const MB = 1048576;
const mb = (b) => Math.round((b / MB) * 10) / 10;

// Before the first frame Godot loads on the main thread, behind the boot splash. Parsing, decompression and GPU
// upload set the pace more than the disk: about 150 MB is one to three seconds on a fast desktop and several on a
// hard disk or a handheld. Every file adds an open, a cache lookup and a parse, so about 2000 small files cost as
// much. 500 MB or 6000 files is a wait every player notices.
// An autoload keeps what it loads until the game quits: 32 MB on disk or 64 MB of textures is a level's worth.
// Unused files cost download and install size only, so they are reported from 10 MB and never above low.
export const LIMITS = { startupMB: 150, startupFiles: 2000, startupHighMB: 500, startupHighFiles: 6000, autoloadMB: 32, autoloadVramMB: 64, autoloadHighMB: 256, unusedMB: 10, unusedLowMB: 100 };

const arrow = (chain) => chain.join(" -> ");

function vramByFile(project) {
  const map = new Map();
  for (const t of textureInventory(project)) map.set(t.path, t.vram);
  return map;
}

// Sources an import reads (a glTF's .bin) are not loaded by the game: the imported copy is.
const loaded = (f) => RESOURCE_EXT.has(f.slice(f.lastIndexOf(".") + 1).toLowerCase());

function measure(project, files, vram) {
  return files.filter(loaded).map((f) => ({ file: f, bytes: loadBytes(project, f), vram: vram.get(f) ?? 0 }));
}

/**
 * What loads before the first frame: the main scene and the autoloads with their strong closure. Returns the
 * starts, file count, bytes on disk (the imported copies when the project was imported), texture VRAM, the
 * heaviest files with the chain that pulls each in, and the bytes per branch (the first file below a start).
 */
export function startupClosure(project, graph = buildDeps(project), vram = vramByFile(project)) {
  const starts = graph.roots.filter((r) => r.kind === "main_scene" || r.kind === "autoload");
  const parents = reach(graph, [...new Set(starts.map((r) => r.file))], { strong: true });
  const items = measure(project, [...parents.keys()], vram);
  const bytes = items.reduce((a, x) => a + x.bytes, 0);
  const vramBytes = items.reduce((a, x) => a + x.vram, 0);
  const byWeight = (a, b) => b.bytes + b.vram - (a.bytes + a.vram);
  const top = [...items].sort(byWeight).slice(0, 8).map((x) => ({ ...x, chain: chainOf(parents, x.file) }));
  const branches = new Map();
  for (const x of items) {
    const chain = chainOf(parents, x.file);
    const via = chain[1] ?? chain[0];
    const b = branches.get(via) ?? { via, from: chain[0], files: 0, bytes: 0, vram: 0 };
    b.files++;
    b.bytes += x.bytes;
    b.vram += x.vram;
    branches.set(via, b);
  }
  return { starts, files: items.length, bytes, vram: vramBytes, top, branches: [...branches.values()].sort(byWeight), parents };
}

/** Each autoload's own strong closure: what it keeps in memory from before the first frame until the game quits. */
export function autoloadLoads(project, graph = buildDeps(project), vram = vramByFile(project)) {
  const out = [];
  for (const r of graph.roots) {
    if (r.kind !== "autoload") continue;
    const parents = reach(graph, [r.file], { strong: true });
    const items = measure(project, [...parents.keys()].filter((f) => f !== r.file), vram);
    const heaviest = items.sort((a, b) => b.bytes + b.vram - (a.bytes + a.vram))[0];
    out.push({ name: r.via, file: r.file, files: items.length, bytes: items.reduce((a, x) => a + x.bytes, 0), vram: items.reduce((a, x) => a + x.vram, 0), heaviest: heaviest ? { ...heaviest, chain: chainOf(parents, heaviest.file) } : null });
  }
  return out;
}

const byFolder = (list) => {
  const m = new Map();
  for (const u of list) {
    const folder = u.file.includes("/") ? u.file.slice(0, u.file.lastIndexOf("/") + 1) : "./";
    const g = m.get(folder) ?? { folder, files: 0, bytes: 0 };
    g.files++;
    g.bytes += u.bytes;
    m.set(folder, g);
  }
  return [...m.values()].sort((a, b) => b.bytes - a.bytes);
};

/** A list of paths with every folder that holds three or more of them written once, as "folder/" + `tail`. */
function compact(paths, tail) {
  // Folders and patterns stay as they are; a file at the top level has no folder to stand for it.
  const dirOf = (f) => (/[*/]$/.test(f) || !f.includes("/") ? null : f.slice(0, f.lastIndexOf("/") + 1));
  const count = new Map();
  for (const f of paths) if (dirOf(f)) count.set(dirOf(f), (count.get(dirOf(f)) ?? 0) + 1);
  return [...new Set(paths.map((f) => (count.get(dirOf(f)) >= 3 ? dirOf(f) + tail : f)))];
}

/** load/missing-from-export: one entry per file (or folder) with the presets that miss it, and what to add to each. */
function missingFinding(lost, graph) {
  const byKey = new Map();
  for (const m of lost) {
    const key = m.file ?? m.folder;
    if (!byKey.has(key)) byKey.set(key, { ...m, presets: [] });
    byKey.get(key).presets.push(m.preset);
  }
  // Engine-loaded files first, then in the order they were found: what shipped code loads before what those need.
  const rank = (x) => (x.via === "main scene" ? 0 : x.via === "autoload" ? 1 : x.via.startsWith("project setting") ? 2 : 3);
  const items = [...byKey.values()].sort((a, b) => rank(a) - rank(b) || b.presets.length - a.presets.length);
  const presets = graph.presets.map((p) => {
    const mine = lost.filter((m) => m.preset === p.name);
    if (!mine.length) return null;
    // Picking a file brings its ext_resource dependencies; include_filter adds the matching files only.
    const selected = p.filter === "scenes" || p.filter === "resources";
    const pickable = (m) => selected && m.file && !/text file/.test(m.why) && !/exclude_filter/.test(m.why);
    const pick = compact(mine.filter(pickable).map((m) => m.file), "");
    const patterns = compact(mine.filter((m) => !pickable(m) && !/exclude_filter/.test(m.why)).map((m) => (m.folder ? `${m.folder}*` : m.file)), "*");
    const include = patterns.length ? [p.includeText, ...patterns].filter(Boolean).join(", ") : null;
    const unexclude = compact(mine.filter((m) => /exclude_filter/.test(m.why)).map((m) => m.file ?? m.folder), "");
    return { name: p.name, mode: p.filter, missing: mine.length, ...(pick.length ? { pick } : {}), ...(include ? { include_filter: include } : {}), ...(unexclude.length ? { exclude_filter_drops: unexclude } : {}) };
  }).filter(Boolean);
  const names = presets.map((p) => `"${p.name}"`);
  return {
    id: "load/missing-from-export",
    severity: "high",
    category: "build",
    title: `${items.length} ${items.length === 1 ? "file the game loads is" : "files the game loads are"} left out of export preset${names.length === 1 ? "" : "s"} ${names.join(", ")}`,
    detail:
      `The editor reads res:// from disk, so these load there; an exported game reads only its pack, and there they fail: load() returns null, change_scene_to_file() returns ERR_CANT_OPEN, a preload() of a missing file stops its script from compiling, and a missing main scene stops the game at start. In "Export selected scenes" and "Export selected resources" (export_filter "scenes" or "resources") Godot packs the picked files (in scenes mode only those that are scenes) and every autoload, each with the dependencies the editor recorded for it: the [ext_resource] lines of scenes and resources, and what an imported asset's imported copy refers to. Scripts record no dependencies (GDScript's get_dependencies returns an empty list, 4.3 to master) and shaders none, so preload(), extends "path", class_name uses and #include are not followed, nor load(), change_scene_to_file() or a path in a string or built at run time. Files named by project settings (main scene, theme, translations, bus layout, default environment) are not added either; only the icon, the boot splash image, *.ico and *.icns are. include_filter adds the files it matches without their dependencies, exclude_filter removes files in every mode, and text files (txt, md, cfg, ini, log, yml, yaml, toml, xml) are packed in no mode unless include_filter names them. Pick the files in the preset (Export > Resources), which brings their dependencies, add the rest to include_filter (metric.presets has the line for each preset), or export all resources.`,
    evidence: items.slice(0, 12).map((x) => ({
      ...(x.file ? { file: x.file } : { folder: x.folder, files: x.files }),
      presets: x.presets,
      from: x.line ? `${x.from}:${x.line}` : x.from,
      ...(x.code ? { code: x.code } : {}),
      via: x.via,
      why: x.why,
    })),
    metric: { files: items.length, presets },
    fix: null,
    gain: "the exported game finds every file it loads",
    risk: "safe",
  };
}

export function analyze(project, ctx = {}) {
  const out = [];
  const graph = buildDeps(project);
  const vram = vramByFile(project);
  const L = LIMITS;

  const s = startupClosure(project, graph, vram);
  if (s.starts.length && (s.bytes >= L.startupMB * MB || s.files >= L.startupFiles)) {
    const high = s.bytes >= L.startupHighMB * MB || s.files >= L.startupHighFiles;
    out.push({
      id: "load/heavy-startup",
      severity: high ? "high" : "medium",
      category: "loading",
      title: `${s.files} files and ${mb(s.bytes)} MB load before the first frame`,
      detail:
        "Before the first frame Godot loads the main scene and every autoload on the main thread, with everything they reference through ext_resource and preload; the window shows the boot splash and nothing moves until all of it is in memory. Parsing, decompression and GPU upload set the pace more than the disk: 150 MB is one to three seconds on a fast desktop and several on a hard disk or a handheld, and every file adds an open, a lookup and a parse. Make the main scene light (a menu or a loading screen), request the world with ResourceLoader.load_threaded_request and change to it when load_threaded_get_status reports it loaded. In an open world, partition streams chunks with GOStreamer and GOSpawnQueue instances heavy scenes over several frames. A preload() in a startup script loads its file even when it is never used: load it where it is needed instead.",
      evidence: s.top.map((x) => ({ file: x.file, mb: mb(x.bytes), ...(x.vram ? { vram_mb: mb(x.vram) } : {}), chain: arrow(x.chain) })),
      metric: { files: s.files, mb: mb(s.bytes), vram_mb: mb(s.vram), starts: s.starts.map((r) => r.file), branches: s.branches.slice(0, 5).map((b) => ({ via: b.via, files: b.files, mb: mb(b.bytes), vram_mb: mb(b.vram) })) },
      fix: null,
      gain: "the first frame (a menu or a loading screen) shows in a fraction of the time",
      risk: "code",
    });
  }

  const heavy = autoloadLoads(project, graph, vram).filter((a) => a.bytes >= L.autoloadMB * MB || a.vram >= L.autoloadVramMB * MB);
  if (heavy.length) {
    heavy.sort((a, b) => b.bytes + b.vram - (a.bytes + a.vram));
    const total = heavy.reduce((a, x) => a + x.bytes, 0);
    out.push({
      id: "load/autoload-preloads-heavy",
      severity: heavy.some((a) => a.bytes >= L.autoloadHighMB * MB) ? "high" : "medium",
      category: "loading",
      title: `${heavy.length} autoload${heavy.length === 1 ? " holds" : "s hold"} ${mb(total)} MB from before the first frame until the game quits`,
      detail:
        "An autoload is created before the main scene and lives until the game quits. What it preloads, and what its scene references, loads on the main thread before the first frame and stays in memory (textures in VRAM) for the whole run, also in menus that never show it. Keep autoloads small: hold paths instead of resources, and load content where it is used with ResourceLoader.load_threaded_request (poll load_threaded_get_status, then load_threaded_get), or instance it over frames with GOSpawnQueue.instantiate_async. Drop the reference when it is no longer needed so the resource can be freed.",
      evidence: heavy.slice(0, 10).map((a) => ({ autoload: a.name, file: a.file, files: a.files, mb: mb(a.bytes), ...(a.vram ? { vram_mb: mb(a.vram) } : {}), ...(a.heaviest ? { heaviest: `${a.heaviest.file} (${mb(a.heaviest.bytes)} MB)`, chain: arrow(a.heaviest.chain) } : {}) })),
      metric: { autoloads: heavy.length, mb: mb(total), vram_mb: mb(heavy.reduce((a, x) => a + x.vram, 0)) },
      fix: null,
      gain: `${mb(total)} MB less memory held for the whole run, and a faster start`,
      risk: "code",
    });
  }

  const lost = missingFromExport(project, graph);
  if (lost.length) out.push(missingFinding(lost, graph));

  // Without a main scene nothing would be reached from it, and the list would be the whole project.
  const u = graph.mainScene ? findUnused(project, graph) : { unused: [], broad: [], honoured: [] };
  const shipped = u.unused.filter((x) => x.shipped);
  const bytes = shipped.reduce((a, x) => a + x.bytes, 0);
  if (bytes >= L.unusedMB * MB) {
    out.push({
      id: "assets/unused",
      severity: bytes >= L.unusedLowMB * MB && !u.broad.length ? "low" : "info",
      category: "build",
      title: `${shipped.length} files that nothing refers to still ship (${mb(bytes)} MB)`,
      detail:
        `No scene, resource, script (preload, load or any path string), project setting or export preset refers to these files, and no folder that code builds paths into holds them. An export with "Export all resources" (the default) packs them anyway: a larger download and install, a longer export, and an editor that imports them. They cost nothing while the game runs. optimizer_unused lists them by folder with the dynamic paths it kept; delete them through git, or keep them out of the build with exclude_filter in export_presets.cfg.${u.broad.length ? ` Careful: ${u.broad.map((b) => `${b.from}${b.line ? `:${b.line}` : ""}`).slice(0, 3).join(", ")} builds paths from res:// itself, so any of them could be loaded that way.` : ""}`,
      evidence: byFolder(shipped).slice(0, 8).map((g) => ({ folder: g.folder, files: g.files, mb: mb(g.bytes) })),
      metric: { files: shipped.length, mb: mb(bytes), checked: u.checked, dynamic_prefixes: u.honoured.length },
      fix: null,
      gain: `${mb(bytes)} MB smaller export`,
      risk: "content",
    });
  }
  return out;
}

export const EXPLAIN = {
  "load-time": {
    title: "Load time: what loads before the first frame",
    findings: ["load/"],
    text: "Godot creates the autoloads, then loads the main scene, on the main thread before it draws the first frame. A scene loads with everything its [ext_resource] lines name, recursively, and a script loads with every preload() and extends path in it; load() and change_scene_to_file() only load when the code runs. So the startup closure is the main scene and the autoloads followed through ext_resource, preload, extends, shader #include and what an asset's import pulls in. Its size on disk (the imported copies in .godot when the project has been imported) and its file count predict the wait behind the boot splash; textures in it also fill VRAM before anything shows. The fix is structural: a light main scene (menu or loading screen) that requests the world with ResourceLoader.load_threaded_request, shows progress from load_threaded_get_status and changes to it with load_threaded_get; world streaming (partition + GOStreamer) for open worlds; GOSpawnQueue.instantiate_async for heavy scenes during play. An autoload should hold paths, not preloaded resources: whatever it references stays in memory until the game quits. load/missing-from-export is the other side of it: an export preset in \"selected scenes\" or \"selected resources\" mode packs the picked files and the autoloads with their [ext_resource] dependencies only (scripts and shaders record none, so preload, extends, class_name, #include, load() and paths in strings are not followed, nor the main scene or files named by project settings), include_filter adds matching files without their dependencies, exclude_filter removes files in every mode, and text files (txt, cfg, ini, yml, xml, ...) are never packed unless include_filter names them. Such a file loads in the editor and is missing in the exported game.",
    check: "optimizer_audit again: the load/ findings name the files and the chain that pulls each in, or for missing-from-export the preset, the file and the line that loads it (metric.presets has the files to pick and the include_filter line per preset). Measure the real start with optimizer_bench (the first frames) before and after.",
  },
  "unused-assets": {
    title: "Files nothing refers to",
    findings: ["assets/unused"],
    text: "optimizer_unused walks the dependency graph from everything the game starts from: the main scene, the autoloads, every project setting that names a file (icon, boot splash, default environment, theme, bus layout, translations), export presets (picked files and include_filter), GDExtensions and C# scripts (all compiled in). It follows ext_resource, preload, extends, load, change_scene_to_file, any res:// or uid:// string, bare file names in strings, class_name uses and asset imports. A path built at run time (\"res://levels/\" + name, \"res://enemies/%s.tscn\" % id, a string that names a folder) keeps that whole folder. What is left nothing refers to; an \"Export all resources\" export still packs it. It skips addons/ (counted only), .import and .uid files (they go with their asset), hidden and .gdignore'd folders, and text files that an export does not pack.",
    check: "Paths the files do not show are not seen: names read from save data or the network, or built over several variables. Delete through git so a file is easy to restore, run the game, and audit again. To keep files in the repository but out of the build, add them to exclude_filter in export_presets.cfg (optimizer_unused with exclude_filter writes the line).",
  },
};
