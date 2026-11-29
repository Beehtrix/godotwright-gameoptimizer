// The resource dependency graph: which file brings in which, read from the files alone (no Godot needed).
// Edges are typed. Strong edges load together with the file that holds them: ext_resource, preload(), extends
// "path", #include, and what an asset's import pulls in. Weak edges load only when code runs: load(),
// change_scene_to_file(), and any other path in a string. A path built at run time ("res://levels/" + name)
// keeps its whole folder.
import { statSync, openSync, readSync, closeSync } from "node:fs";
import { parseSections } from "./godot/tscn.mjs";

export const STRONG = new Set(["ext_resource", "preload", "extends", "include", "import"]);

/**
 * Extensions the editor's file system knows as resources or imports: what an "all resources" export packs.
 * Text files (txt, md, cfg, ini, yml, xml, ...) are left out of an export unless include_filter names them.
 */
export const RESOURCE_EXT = new Set(
  "tscn scn tres res gd cs gdextension gdshader gdshaderinc json translation png jpg jpeg webp svg tga bmp dds ktx ktx2 exr hdr wav ogg mp3 mp2 mp1 ogv glb gltf obj fbx blend dae ttf ttc otf otc woff woff2 pfb pfm fnt font csv po mo ico icns occ lmbake".split(" "),
);

const TEXT_SCENE = new Set(["tscn", "tres"]);
const MODEL_EXT = new Set(["glb", "gltf", "fbx", "blend"]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "tga", "bmp", "dds", "ktx", "ktx2", "exr", "hdr", "svg"]);
const BINARY_EXT = new Set(["scn", "res", "lmbake", "occ"]);
const DATA_EXT = new Set(["json", "cfg", "ini", "txt", "csv", "xml", "yml", "yaml", "toml"]);
const NAME_RE = new RegExp(`^[^\\s"'<>|*?:\\\\]{1,200}\\.(?:${[...RESOURCE_EXT].join("|")})$`, "i");
const LOAD_CALL = /(?:\bload|\bload_threaded_request|\bchange_scene_to_file|\bLoad|\bLoadThreadedRequest|\bChangeSceneToFile)\s*(?:<[^<>()]*>)?\s*\(\s*$/;
const DYNAMIC_AFTER = /^\s*(?:\+|%|\.format\s*\(|\.path_join\s*\(|\.plus_file\s*\()/;
// Settings whose default is a file: Godot loads it when it exists even though project.godot does not name it.
const DEFAULT_FILES = { "audio/buses/default_bus_layout": "default_bus_layout.tres", "xr/openxr/default_action_map": "openxr_action_map.tres" };

const extOf = (f) => {
  const slash = f.lastIndexOf("/");
  const dot = f.lastIndexOf(".");
  return dot > slash ? f.slice(dot + 1).toLowerCase() : "";
};
const dirOf = (f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/") + 1) : "");
export const isHidden = (f) => f.split("/").some((s) => s.startsWith("."));

/** Joins and simplifies a res-relative path: "a/b/../c" -> "a/c". Null when it climbs above res://. */
function normalize(p) {
  const out = [];
  for (const s of p.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(s);
  }
  return out.join("/");
}

/** Where each line of a text starts, for the last text asked about (files are read one after the other). */
let lineStarts = { text: null, starts: [0] };
/** The 1-based line of `index` in `text`: a binary search over the line starts, so a file with many paths stays linear. */
const lineAt = (text, index) => {
  if (lineStarts.text !== text) {
    const starts = [0];
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
    lineStarts = { text, starts };
  }
  const s = lineStarts.starts;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
};

/** String literals of a GDScript or C# file, without the ones in comments: {value, start, end}. */
export function codeStrings(text, cs = false) {
  const out = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if ((!cs && c === "#") || (cs && c === "/" && text[i + 1] === "/")) {
      const e = text.indexOf("\n", i);
      i = e < 0 ? n : e;
      continue;
    }
    if (cs && c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c !== '"' && c !== "'") {
      i++;
      continue;
    }
    const triple = !cs && text.startsWith(c + c + c, i);
    const verbatim = cs && text[i - 1] === "@";
    const q = triple ? c + c + c : c;
    let j = i + q.length;
    while (j < n) {
      if (verbatim && text[j] === '"' && text[j + 1] === '"') j += 2;
      else if (text.startsWith(q, j)) break;
      else if (text[j] === "\\" && !verbatim) j += 2;
      else if (text[j] === "\n" && !triple && !verbatim) break;
      else j++;
    }
    const raw = text.slice(i + q.length, Math.min(j, n));
    const value = verbatim ? raw.replace(/""/g, '"') : raw.includes("\\") ? raw.replace(/\\(.)/g, "$1") : raw;
    out.push({ value, start: i, end: Math.min(n, j + q.length) });
    i = j + q.length;
  }
  return out;
}

/** Godot's String.matchn: case-insensitive, * matches anything (also "/"), ? one character but not ".". */
export function wildcard(pattern) {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, "[^.]");
  return new RegExp(`^${re}$`, "i");
}

/** The presets of export_presets.cfg: what each one packs. */
export function exportPresets(project) {
  const text = project.text("export_presets.cfg");
  if (!text) return [];
  const list = [];
  const split = (s) => (typeof s === "string" ? s.split(",").map((x) => x.trim()).filter(Boolean) : []);
  for (const s of parseSections(text, { ini: true })) {
    if (!/^preset\.\d+$/.test(s.tag)) continue;
    const files = s.get("export_files");
    const custom = s.get("customized_files");
    list.push({
      name: String(s.get("name") ?? s.tag),
      filter: String(s.get("export_filter") ?? "all_resources"),
      files: (files?.args ?? (Array.isArray(files) ? files : [])).map((f) => project.rel(String(f))),
      include: split(s.get("include_filter")).map(wildcard),
      exclude: split(s.get("exclude_filter")).map(wildcard),
      excludeText: typeof s.get("exclude_filter") === "string" ? s.get("exclude_filter") : "",
      includeText: typeof s.get("include_filter") === "string" ? s.get("include_filter") : "",
      customized: custom && typeof custom === "object" && !custom.$ ? custom : {},
    });
  }
  return list;
}

const matches = (res, patterns) => patterns.some((re) => re.test("res://" + res) || re.test(res));

/** Whether a preset packs a file that no other file needs (selected-resource modes pack dependencies only). */
export function presetPacks(preset, file) {
  // As the exporter does it: the files of the mode, plus include_filter, minus exclude_filter.
  return (packedByMode(preset, file) || matches(file, preset.include)) && !matches(file, preset.exclude);
}

function packedByMode(preset, file) {
  if (preset.filter === "all_resources") return true;
  if (preset.filter === "exclude") return !preset.files.includes(file);
  if (preset.filter === "customized") {
    // The mode of res:// passes down to each folder unless the folder or the file sets its own.
    let mode = preset.customized["res://"];
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) mode = preset.customized[`res://${parts.slice(0, i).join("/")}/`] ?? mode;
    mode = preset.customized["res://" + file] ?? mode;
    return mode !== "remove";
  }
  return false; // "scenes" and "resources" pack the picked files and their dependencies only
}

function readHead(abs, max) {
  let fd;
  try {
    fd = openSync(abs, "r");
    const size = statSync(abs).size;
    const b = Buffer.alloc(Math.min(size, max));
    readSync(fd, b, 0, b.length, 0);
    return b;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function gltfDoc(project, f) {
  if (extOf(f) === "gltf") {
    try {
      return JSON.parse(project.text(f) ?? "null");
    } catch {
      return null;
    }
  }
  const head = readHead(project.abs(f), 20);
  if (!head || head.length < 20 || head.readUInt32LE(0) !== 0x46546c67) return null;
  const b = readHead(project.abs(f), 20 + head.readUInt32LE(12));
  try {
    return JSON.parse(b.subarray(20).toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * The graph of a project: {nodes, edges: [{from, to, kind}], roots: [{file, kind, via}], dynamicPrefixes:
 * [{prefix, from, line}]}, plus out (edges by file), broad (paths built from res:// itself), missing (references
 * to files that do not exist), unresolvedUids and companions (asset -> its .import and .uid files).
 */
export function buildDeps(project) {
  const all = new Set(project.files);
  const lower = new Map();
  for (const f of project.files) if (!lower.has(f.toLowerCase())) lower.set(f.toLowerCase(), f);
  const dirs = new Set();
  for (const f of project.files) for (let i = f.indexOf("/"); i > 0; i = f.indexOf("/", i + 1)) dirs.add(f.slice(0, i));

  // .import and .uid files travel with their asset: they are not nodes of their own.
  const companions = new Map();
  let orphanCompanions = 0;
  for (const f of project.files) {
    const m = /\.(import|uid)$/.exec(f);
    if (!m) continue;
    const asset = f.slice(0, -m[0].length);
    if (!all.has(asset)) {
      orphanCompanions++;
      continue;
    }
    if (!companions.has(asset)) companions.set(asset, []);
    companions.get(asset).push(f);
  }
  const nodes = project.files.filter((f) => !/\.(import|uid)$/.test(f));
  const byName = new Map();
  for (const f of nodes) {
    const k = f.slice(f.lastIndexOf("/") + 1).toLowerCase();
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(f);
  }

  const edges = [];
  const out = new Map();
  const seen = new Map();
  const roots = [];
  const dynamicPrefixes = [];
  const broad = [];
  const missing = [];
  let unresolvedUids = 0;
  let compressed = 0;

  const edge = (from, to, kind) => {
    if (!to || from === to) return;
    const key = `${from}\0${to}`;
    const had = seen.get(key);
    if (had) {
      if (STRONG.has(kind) && !STRONG.has(had.kind)) had.kind = kind;
      return;
    }
    const e = { from, to, kind };
    seen.set(key, e);
    edges.push(e);
    if (!out.has(from)) out.set(from, []);
    out.get(from).push(e);
  };
  const existing = (p) => (p === null ? null : all.has(p) ? p : (lower.get(p.toLowerCase()) ?? null));
  /** A path as Godot reads it: uid://, res://, or relative to the file's folder. Null when it names nothing. */
  const resolve = (from, raw, { relative = true } = {}) => {
    const p = String(raw).trim();
    if (!p) return null;
    if (p.startsWith("uid://")) {
      const hit = project.uidPath(p);
      if (!hit) unresolvedUids++;
      return existing(hit);
    }
    if (p.startsWith("res://")) return existing(normalize(p.slice(6)));
    if (!relative || p.includes("://") || p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p)) return null;
    return existing(normalize(dirOf(from) + p));
  };
  const lost = (from, to, kind) => {
    if (missing.length < 200) missing.push({ from, to, kind });
  };
  /** A res:// string that names a folder or is cut short by formatting or concatenation: the folder it keeps. */
  const prefixOf = (value, after = "") => {
    if (!value.startsWith("res://")) return null;
    const rel = value.slice(6);
    const marker = /[%{]/.exec(rel);
    let cut = null;
    if (marker) cut = rel.slice(0, marker.index);
    else if (dirs.has(rel.replace(/\/$/, ""))) cut = rel.replace(/\/$/, "") + "/";
    else if (rel === "" || rel.endsWith("/") || DYNAMIC_AFTER.test(after)) cut = rel;
    if (cut === null) return null;
    return cut.slice(0, cut.lastIndexOf("/") + 1);
  };
  const dynamic = (from, prefix, text, index) => {
    const line = text ? lineAt(text, index) : undefined;
    if (prefix === "") broad.push({ from, line });
    else dynamicPrefixes.push({ prefix, from, ...(line ? { line } : {}) });
  };
  /** A bare file name or a partial path in a string ("goblin.tscn", "enemies/goblin.tscn"). */
  const byFileName = (from, value) => {
    const v = value.replace(/^\/+/, "");
    if (v.includes("://") || !NAME_RE.test(v)) return;
    const key = v.toLowerCase();
    const name = key.slice(key.lastIndexOf("/") + 1);
    for (const f of byName.get(name) ?? []) if (!key.includes("/") || f.toLowerCase() === key || f.toLowerCase().endsWith("/" + key)) edge(from, f, "name");
  };
  /** A res:// or uid:// string: an edge of `kind` when it names a file, a kept folder when it is built on. */
  const pathString = (from, value, kind, { text, index, after } = {}) => {
    const v = value.trim().replace(/\\+$/, "");
    if (!/^(?:res|uid):\/\//.test(v)) return false;
    const prefix = prefixOf(v, after);
    if (prefix !== null) {
      dynamic(from, prefix, text, index);
      return true;
    }
    let to = resolve(from, v);
    // Translation remaps are written "res://path:locale".
    if (!to && /:[A-Za-z0-9_@-]+$/.test(v.slice(6))) to = resolve(from, v.replace(/:[A-Za-z0-9_@-]+$/, ""));
    if (to) edge(from, to, kind);
    else if (!v.startsWith("uid://")) lost(from, v, kind);
    return true;
  };

  // Every file by type.
  const classes = new Map();
  for (const f of nodes) {
    const ext = extOf(f);
    if (TEXT_SCENE.has(ext)) sceneFile(f);
    else if (ext === "gd" || ext === "cs") codeFile(f, ext === "cs");
    else if (ext === "gdshader" || ext === "gdshaderinc") shaderFile(f);
    else if (ext === "gltf" || ext === "glb") modelFile(f);
    else if (ext === "obj" || ext === "mtl") objFile(f, ext);
    else if (BINARY_EXT.has(ext)) binaryFile(f);
    else if (ext === "gdextension") {
      roots.push({ file: f, kind: "gdextension" });
      dataFile(f);
    } else if (f === "plugin.cfg" || f.endsWith("/plugin.cfg")) pluginFile(f);
    else if (DATA_EXT.has(ext) && f !== "export_presets.cfg") dataFile(f);
    for (const c of companions.get(f) ?? []) if (c.endsWith(".import")) importFile(f, c);
  }

  function sceneFile(f) {
    const text = project.text(f);
    if (!text) return;
    for (const m of text.matchAll(/^\[ext_resource\b([^\n]*)\]\s*$/gm)) {
      const attrs = {};
      for (const a of m[1].matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) attrs[a[1]] = a[2];
      // Godot takes the uid when it resolves and falls back to the path, which may be relative to this file.
      const byUid = attrs.uid ? resolve(f, attrs.uid) : null;
      const byPath = attrs.path ? resolve(f, attrs.path) : null;
      if (byUid) edge(f, byUid, "ext_resource");
      if (byPath) edge(f, byPath, byUid && byUid !== byPath ? "string" : "ext_resource");
      if (!byUid && !byPath) lost(f, attrs.path ?? attrs.uid ?? "?", "ext_resource");
    }
    stringsIn(f, text);
  }

  /** Quoted strings of a scene or resource file outside its [ext_resource] lines: paths and bare file names. */
  function stringsIn(f, text) {
    // The [ext_resource lines, found once: where each starts and ends, in order. One line of a resource can hold thousands
    // of paths (a PackedStringArray), so looking back for the line start at every string would be quadratic.
    const ext = [];
    const line = (start) => {
      const e = text.indexOf("\n", start);
      ext.push([start, e < 0 ? text.length : e]);
    };
    if (text.startsWith("[ext_resource")) line(0);
    for (let i = text.indexOf("\n[ext_resource"); i >= 0; i = text.indexOf("\n[ext_resource", i + 1)) line(i + 1);
    const extLine = (i) => {
      let lo = 0;
      let hi = ext.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (i < ext[mid][0]) hi = mid - 1;
        else if (i > ext[mid][1]) lo = mid + 1;
        else return true;
      }
      return false;
    };
    for (const m of text.matchAll(/"((?:res|uid):\/\/[^"\n]*)"/g)) if (!extLine(m.index)) pathString(f, m[1], "string", { text, index: m.index });
    for (const m of text.matchAll(/"([^"\n]{1,200}\.[A-Za-z0-9]{2,11})"/g)) if (!extLine(m.index)) byFileName(f, m[1]);
  }

  function codeFile(f, cs) {
    const text = project.text(f);
    if (!text) return;
    if (cs) roots.push({ file: f, kind: "csharp" }); // every .cs file is compiled into the game's assembly
    else {
      const m = /^[ \t]*(?:@[\w.]+(?:\([^)\n]*\))?\s+)*class_name\s+([A-Za-z_]\w*)/m.exec(text);
      if (m) classes.set(m[1], f);
    }
    for (const s of codeStrings(text, cs)) {
      const before = text.slice(Math.max(0, s.start - 80), s.start).replace(/[&^r@$]$/, "");
      const after = text.slice(s.end, s.end + 40);
      const kind = /\bpreload\s*\(\s*$/.test(before) ? "preload" : !cs && /\bextends\s+$/.test(before) ? "extends" : LOAD_CALL.test(before) ? "load" : "string";
      if (pathString(f, s.value, kind, { text, index: s.start, after })) continue;
      if (kind !== "string") {
        // preload("enemy.tscn") and extends "base.gd" are relative to the script (the GDScript analyzer resolves
        // them); load() and change_scene_to_file() go to ResourceLoader, which reads a relative path from res://.
        const to = kind === "load" ? resolve("", s.value) : resolve(f, s.value);
        if (to) {
          edge(f, to, kind);
          continue;
        }
      }
      byFileName(f, s.value);
    }
  }

  function shaderFile(f) {
    const text = project.text(f);
    if (!text) return;
    for (const m of text.matchAll(/^[ \t]*#include\s+"([^"]+)"/gm)) {
      const to = resolve(f, m[1]);
      if (to) edge(f, to, "include");
      else lost(f, m[1], "include");
    }
  }

  function modelFile(f) {
    const doc = gltfDoc(project, f);
    if (!doc) return;
    for (const item of [...(doc.buffers ?? []), ...(doc.images ?? [])]) {
      if (typeof item.uri !== "string" || item.uri.startsWith("data:")) continue;
      let uri = item.uri;
      try {
        uri = decodeURIComponent(uri);
      } catch {
        /* keep it as written */
      }
      const to = resolve(f, uri);
      if (to) edge(f, to, "import");
      else lost(f, uri, "import");
    }
  }

  function objFile(f, ext) {
    const text = project.text(f);
    if (!text) return;
    const re = ext === "obj" ? /^mtllib\s+(.+?)\s*$/gm : /^\s*(?:map_Kd|map_Ks|map_Ns|map_bump)\s+(.+?)\s*$/gm;
    for (const m of text.matchAll(re)) {
      const to = resolve(f, m[1].replace(/\\/g, "/"));
      if (to) edge(f, to, "import");
    }
  }

  function binaryFile(f) {
    // Binary resources keep external paths as plain strings near the start (the table after the header). A
    // compressed one (RSCC) shows nothing; a lightmap or occluder bake may also be a text resource.
    const b = readHead(project.abs(f), 256 * 1024);
    if (!b) return;
    const magic = b.subarray(0, 4).toString("latin1");
    if (magic === "RSCC") compressed++;
    if (magic === "[gd_") return sceneFile(f);
    for (const m of b.toString("latin1").matchAll(/res:\/\/[^\x00-\x1f"]+/g)) {
      const to = resolve(f, m[0]);
      if (to) edge(f, to, "ext_resource");
    }
  }

  function pluginFile(f) {
    const text = project.text(f) ?? "";
    const m = /^script\s*=\s*"([^"]+)"/m.exec(text);
    const to = m ? resolve(f, m[1]) : null;
    if (to) edge(f, to, "load");
  }

  function dataFile(f) {
    const text = project.text(f);
    if (!text) return;
    // Data files may hold paths unquoted (csv, txt): take any res:// run up to a separator.
    for (const m of text.matchAll(/(?:res|uid):\/\/[^\s"'<>,;)\]}]*/g)) pathString(f, m[0], "string", { text, index: m.index });
    for (const m of text.matchAll(/"([^"\n]{1,200}\.[A-Za-z0-9]{2,11})"/g)) byFileName(f, m[1]);
  }

  function importFile(asset, f) {
    const text = project.text(f);
    if (!text) return;
    // [params] holds what the import pulls in (external materials, post-import scripts); [deps] dest_files outside
    // .godot are files the import writes into the project, such as the .translation files of a CSV.
    const params = text.indexOf("\n[params]");
    if (params >= 0) for (const m of text.slice(params).matchAll(/"((?:res|uid):\/\/[^"\n]*)"/g)) pathString(asset, m[1], "import");
    const dest = /^dest_files=(.*)$/m.exec(text);
    if (dest) {
      for (const m of dest[1].matchAll(/"res:\/\/([^"]+)"/g)) {
        if (m[1].startsWith(".godot/")) continue;
        const to = existing(normalize(m[1]));
        if (!to) continue;
        edge(asset, to, "import");
        edge(to, asset, "generated");
      }
    }
  }

  // A model import extracts its embedded textures next to it as "<model name>_<image name>.<ext>" and marks their
  // .import with the generator's md5; only the imported scene in .godot refers to them.
  const models = new Map();
  for (const f of nodes) if (MODEL_EXT.has(extOf(f))) models.set(f.slice(0, f.length - extOf(f).length - 1) + "_", f);
  for (const [asset, comp] of companions) {
    if (!IMAGE_EXT.has(extOf(asset))) continue;
    const imp = comp.find((c) => c.endsWith(".import"));
    if (!imp || !/^generator_parameters=/m.test(project.text(imp) ?? "")) continue;
    let model = null;
    for (const [prefix, m] of models) if (asset.startsWith(prefix) && !asset.slice(prefix.length).includes("/")) model = m;
    if (model) edge(model, asset, "import");
    else roots.push({ file: asset, kind: "generated", via: imp });
  }

  // GDScript classes are used by name: a script that names a class depends on the script that declares it.
  if (classes.size) {
    // A class name is a whole word: every word of the script looked up once (an alternation of all the names would
    // try each name at every word).
    for (const f of nodes) {
      if (extOf(f) !== "gd") continue;
      const text = project.text(f) ?? "";
      for (const m of text.matchAll(/\w+/g)) {
        const to = classes.get(m[0]);
        if (to) edge(f, to, "class_name");
      }
    }
  }

  // project.godot: the main scene, autoloads, and every setting that names a file.
  for (const s of project.settingsSections) {
    for (const p of s.props) {
      const key = s.tag ? `${s.tag}/${p.key}` : p.key;
      const kind = key === "application/run/main_scene" ? "main_scene" : s.tag === "autoload" ? "autoload" : "setting";
      for (const m of p.raw.matchAll(/"\*?((?:res|uid):\/\/[^"]*)"/g)) {
        const v = m[1];
        let to = resolve("", v);
        if (!to && /:[A-Za-z0-9_@-]+$/.test(v.slice(6))) to = resolve("", v.replace(/:[A-Za-z0-9_@-]+$/, ""));
        if (to) roots.push({ file: to, kind, via: kind === "autoload" ? p.key : key });
        else {
          const prefix = prefixOf(v);
          if (prefix) dynamicPrefixes.push({ prefix, from: "project.godot", root: true, via: key });
          else if (prefix === null && !v.startsWith("uid://")) lost("project.godot", v, kind);
        }
      }
    }
  }
  for (const [key, file] of Object.entries(DEFAULT_FILES)) if (project.setting(key) === undefined && all.has(file)) roots.push({ file, kind: "setting", via: `${key} (default)` });
  // Script templates live in res://script_templates unless the setting moves them; the editor reads the folder.
  const templates = project.setting("editor/script/templates_search_path");
  const tdir = typeof templates === "string" ? normalize(templates.replace(/^res:\/\//, "")) : "script_templates";
  if (tdir && dirs.has(tdir)) dynamicPrefixes.push({ prefix: tdir + "/", from: "project.godot", root: true, via: "editor/script/templates_search_path" });

  // export_presets.cfg: files picked for export and files an include filter adds are shipped on purpose.
  const presets = exportPresets(project);
  for (const pr of presets) {
    if (pr.filter === "scenes" || pr.filter === "resources") for (const f of pr.files) if (all.has(f)) roots.push({ file: f, kind: "export", via: pr.name });
    if (pr.include.length) for (const f of nodes) if (matches(f, pr.include)) roots.push({ file: f, kind: "export_filter", via: pr.name });
  }

  const dynamicByFile = new Map();
  for (const d of dynamicPrefixes) {
    if (!dynamicByFile.has(d.from)) dynamicByFile.set(d.from, []);
    dynamicByFile.get(d.from).push(d);
  }
  const under = new Map();
  const underPrefix = (prefix) => {
    if (!under.has(prefix)) under.set(prefix, nodes.filter((f) => f.startsWith(prefix)));
    return under.get(prefix);
  };
  const mainScene = roots.find((r) => r.kind === "main_scene")?.file ?? null;
  return { nodes, edges, roots, mainScene, dynamicPrefixes, out, dynamicByFile, underPrefix, broad, missing, unresolvedUids, compressed, companions, orphanCompanions, classes, presets };
}

/**
 * Files reached from `starts`: a Map of file -> {from, kind} (null for a start). `strong` follows only what loads
 * together with its file (the closure of a scene); otherwise every edge and every kept folder is followed. `skip`
 * is a set of edge kinds to leave out.
 */
export function reach(graph, starts, { strong = false, skip = null } = {}) {
  const parent = new Map();
  const queue = [];
  const visit = (f, from, kind) => {
    if (parent.has(f)) return;
    parent.set(f, from === null ? null : { from, kind });
    queue.push(f);
  };
  for (const s of starts) visit(s, null);
  for (let i = 0; i < queue.length; i++) {
    const f = queue[i];
    for (const e of graph.out.get(f) ?? []) if ((!strong || STRONG.has(e.kind)) && !skip?.has(e.kind)) visit(e.to, f, e.kind);
    if (!strong) for (const d of graph.dynamicByFile.get(f) ?? []) for (const g of graph.underPrefix(d.prefix)) visit(g, f, "dynamic");
  }
  return parent;
}

/** The chain of files that pulls `file` in, from its start: ["main.tscn", "level.tscn", "big.res"]. */
export function chainOf(parents, file) {
  const chain = [file];
  for (let p = parents.get(file); p; p = parents.get(p.from)) {
    if (chain.includes(p.from)) break;
    chain.unshift(p.from);
  }
  return chain;
}

export const fileSize = (project, f) => {
  try {
    return statSync(project.abs(f)).size;
  } catch {
    return 0;
  }
};

/** Bytes Godot reads to load a file: the imported copy in .godot when there is one, else the file itself. */
export function loadBytes(project, f) {
  const imp = project.text(f + ".import");
  if (imp) {
    let best = 0;
    for (const m of new Set([...imp.matchAll(/"res:\/\/(\.godot\/[^"]+)"/g)].map((x) => x[1]))) {
      try {
        best = Math.max(best, statSync(project.abs(m)).size);
      } catch {
        /* not imported yet */
      }
    }
    if (best) return best;
  }
  return fileSize(project, f);
}

/** The files an export would pack that nothing refers to, with what the search kept and why. */
export function findUnused(project, graph = buildDeps(project)) {
  const starts = graph.roots.map((r) => r.file);
  for (const d of graph.dynamicPrefixes) if (d.root) starts.push(...graph.underPrefix(d.prefix));
  const reached = reach(graph, starts);
  const shipped = (f) => !graph.presets.length || graph.presets.some((p) => presetPacks(p, f));
  const unused = [];
  const addons = { files: 0, unreached: 0 };
  let checked = 0;
  let notExported = 0;
  let companionFiles = 0;
  for (const f of graph.nodes) {
    if (isHidden(f) || f === "project.godot" || f === "export_presets.cfg") continue;
    if (f.startsWith("addons/")) {
      addons.files++;
      if (!reached.has(f)) addons.unreached++;
      continue;
    }
    const comp = graph.companions.get(f) ?? [];
    if (!RESOURCE_EXT.has(extOf(f)) && !comp.some((c) => c.endsWith(".import"))) {
      notExported++;
      continue;
    }
    checked++;
    companionFiles += comp.length;
    if (reached.has(f)) continue;
    unused.push({ file: f, bytes: fileSize(project, f) + comp.reduce((a, c) => a + fileSize(project, c), 0), companions: comp.length, shipped: shipped(f) });
  }
  // Honoured prefixes are the ones in files the game reaches; the others belong to unused code.
  const honoured = graph.dynamicPrefixes.filter((d) => d.root || reached.has(d.from));
  const broad = graph.broad.filter((b) => reached.has(b.from));
  return { unused, reached, checked, notExported, companionFiles, orphanCompanions: graph.orphanCompanions, addons, honoured, broad };
}

// ---- what an export preset packs -------------------------------------------------------------------------------

/**
 * Extensions the editor lists as "TextFile" (the default of docks/filesystem/textfile_extensions, 4.3 to master)
 * when no resource loader claims them. Every export mode skips TextFile entries; only include_filter adds them.
 * json is not among them in practice: the JSON loader claims it.
 */
export const TEXT_FILE_EXT = new Set("txt md cfg ini log yml yaml toml xml".split(" "));

/**
 * The dependencies the exporter follows in the "scenes" and "resources" modes: EditorFileSystem stores what
 * ResourceLoader::get_dependencies returns, which is the [ext_resource] list of text and binary resources, and for an
 * imported asset the dependencies of its imported copy (approximated here by what the .import pulls in). GDScript
 * reports none (GDScriptParser::get_dependencies returns an empty list, "TODO: Keep track of deps", 4.3 to master) and
 * shaders none, so preload, extends, class_name and #include are not followed.
 */
export const EXPORT_FOLLOWS = new Set(["ext_resource", "import", "generated"]);

const PACKED_SCENE_EXT = new Set(["tscn", "scn", "glb", "gltf", "fbx", "blend", "dae"]);
/** ResourceLoader::get_resource_type(f) == "PackedScene": the .import says so, else a scene or a model by extension. */
const isScene = (project, f) => {
  const type = project.importOf(f)?.type;
  return typeof type === "string" ? type === "PackedScene" : PACKED_SCENE_EXT.has(extOf(f));
};

/** Whether the editor's file system lists a file as something an export can pack (not a TextFile, not unknown). */
function listed(graph, f) {
  if ((graph.companions.get(f) ?? []).some((c) => c.endsWith(".import"))) return true;
  return !TEXT_FILE_EXT.has(extOf(f));
}

/**
 * The files a preset packs, as EditorExportPlatform::export_project_files decides them (4.3 to master): the mode's
 * files, then *.icns and *.ico, then include_filter (matching files only, without their dependencies), minus
 * exclude_filter; the icon and boot splash image are saved after that, whatever the filters say. In the "scenes"
 * and "resources" modes the mode's files are the picked ones (in "scenes" only PackedScenes) and every autoload, each
 * with its dependencies; the main scene and other files named by project settings are not added. Returns
 * {files: Set, why: (file) => the reason it is not packed}.
 */
export function presetContents(project, graph, preset) {
  const packed = new Set();
  const selected = preset.filter === "scenes" || preset.filter === "resources";
  if (selected) {
    const nodes = new Set(graph.nodes);
    const starts = preset.files.filter((f) => nodes.has(f) && (preset.filter === "resources" || isScene(project, f)));
    for (const r of graph.roots) if (r.kind === "autoload") starts.push(r.file);
    const queue = [...new Set(starts)];
    for (const f of queue) packed.add(f);
    for (let i = 0; i < queue.length; i++) {
      for (const e of graph.out.get(queue[i]) ?? []) {
        if (!EXPORT_FOLLOWS.has(e.kind) || packed.has(e.to)) continue;
        packed.add(e.to);
        queue.push(e.to);
      }
    }
  } else {
    for (const f of graph.nodes) if (listed(graph, f) && packedByMode(preset, f)) packed.add(f);
  }
  for (const f of graph.nodes) if (/\.(?:ico|icns)$/i.test(f) || matches(f, preset.include)) packed.add(f);
  const excluded = new Set();
  for (const f of [...packed]) {
    if (matches(f, preset.exclude)) {
      packed.delete(f);
      excluded.add(f);
    }
  }
  // get_forced_export_files: saved after the filters, so exclude_filter cannot drop them.
  for (const v of [project.setting("application/config/icon"), project.setting("application/boot_splash/image")]) {
    if (typeof v !== "string") continue;
    const f = v.startsWith("uid://") ? project.uidPath(v) : project.rel(v);
    if (f) {
      packed.add(f);
      excluded.delete(f);
    }
  }
  const why = (f) => {
    if (excluded.has(f)) return "exclude_filter removes it";
    if (!listed(graph, f)) return `.${extOf(f)} is a text file: exports pack text files only through include_filter`;
    if (selected) return preset.filter === "scenes" ? "not picked, and not an ext_resource dependency of a picked scene or an autoload" : "not picked, and not an ext_resource dependency of a picked file or an autoload";
    if (preset.filter === "exclude") return "the preset excludes it";
    if (preset.filter === "customized") return "the preset removes it";
    return "not packed";
  };
  return { files: packed, why };
}

// References that need the file at run time, and how each is named in evidence.
const NEEDS = { load: "load()", preload: "preload()", extends: "extends", include: "#include", class_name: "class_name use", string: "path in a string", ext_resource: "ext_resource" };
// Settings that name files the editor uses, not the game.
const EDITOR_SETTING = /^(?:editor|editor_plugins|importer_defaults|filesystem)\//;
const NOT_RES = new Set(["project.godot", "export_presets.cfg", "override.cfg"]);

/** The first line of `text` that matches, 1-based, with the line itself. */
function findLine(text, test) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) if (test(lines[i])) return { line: i + 1, code: lines[i].trim().slice(0, 160) };
  return null;
}

/** Where `from` names `to`: its res:// path, a uid that resolves to it, its path relative to `from`, or a class name. */
function referenceLine(project, graph, from, to, kind) {
  const text = project.text(from);
  if (!text) return null;
  if (kind === "class_name") {
    const name = [...graph.classes].find(([, file]) => file === to)?.[0];
    if (name) {
      const re = new RegExp(`\\b${name}\\b`);
      const blank = (l) => l.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""').replace(/#.*$/, "");
      return findLine(text, (l) => re.test(blank(l)));
    }
  }
  const uids = new Set();
  for (const m of text.matchAll(/uid:\/\/[a-z0-9]+/g)) if (project.uidPath(m[0]) === to) uids.add(m[0]);
  const base = dirOf(from);
  const relative = to.startsWith(base) ? to.slice(base.length) : null;
  const lower = "res://" + to.toLowerCase();
  return findLine(text, (l) => l.toLowerCase().includes(lower) || [...uids].some((u) => l.includes(u)) || (relative && (l.includes(`"${relative}"`) || l.includes(`'${relative}'`))));
}

/**
 * Files the game needs that a preset does not pack: what the shipped code and content load by path (load(),
 * change_scene_to_file(), preload, extends, class_name, a res:// string, a folder a path is built into), their
 * ext_resource dependencies when the preset drops them, and the main scene, autoloads and settings files. Only
 * references from files that run count (reached from the main scene, the autoloads and the settings, fuzzy file-name
 * matches left out), and a missing file is followed as if it shipped, so one pass names everything it needs too
 * (in the "scenes" and "resources" modes with the dependencies that picking it brings). One entry per preset and
 * file: {preset, mode, file, from, line, code, via, why}, or for a folder {preset, mode, folder, files, from, line,
 * code, via, why}.
 */
export function missingFromExport(project, graph = buildDeps(project)) {
  const out = [];
  if (!graph.presets.length) return out;
  const engineRoots = graph.roots.filter((r) => r.kind === "main_scene" || r.kind === "autoload" || (r.kind === "setting" && !EDITOR_SETTING.test(r.via ?? "")));
  const runs = reach(graph, [...new Set(engineRoots.map((r) => r.file))], { skip: new Set(["name"]) });
  for (const preset of graph.presets) {
    const { files: packed, why } = presetContents(project, graph, preset);
    const selected = preset.filter === "scenes" || preset.filter === "resources";
    const ships = new Set(packed);
    const queue = [];
    // Code runs when its file ships; a C# script is compiled into the assembly whether or not its file ships.
    for (const f of runs.keys()) if (packed.has(f) || extOf(f) === "cs") queue.push(f);
    const seen = new Set();
    const add = (entry, files) => {
      const key = entry.file ?? entry.folder;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ preset: preset.name, mode: preset.filter, ...entry });
      // Once it ships, what it needs counts too: a picked file brings its ext_resource dependencies with it.
      const more = [...files];
      for (let i = 0; i < more.length; i++) {
        if (ships.has(more[i])) continue;
        ships.add(more[i]);
        queue.push(more[i]);
        if (selected && entry.file) for (const e of graph.out.get(more[i]) ?? []) if (EXPORT_FOLLOWS.has(e.kind)) more.push(e.to);
      }
    };
    for (const r of engineRoots) {
      if (packed.has(r.file) || NOT_RES.has(r.file)) continue;
      const key = r.kind === "main_scene" ? "application/run/main_scene" : r.kind === "autoload" ? `autoload/${r.via}` : String(r.via).replace(/ \(default\)$/, "");
      const at = findLine(project.settingsText, (l) => l.startsWith(key.slice(key.indexOf("/") + 1) + "="));
      add({ file: r.file, from: "project.godot", ...(at ? { line: at.line, code: at.code } : {}), via: r.kind === "main_scene" ? "main scene" : r.kind === "autoload" ? "autoload" : `project setting ${key}`, why: why(r.file) }, [r.file]);
    }
    for (let i = 0; i < queue.length; i++) {
      const from = queue[i];
      for (const e of graph.out.get(from) ?? []) {
        if (!NEEDS[e.kind] || ships.has(e.to) || NOT_RES.has(e.to) || isHidden(e.to)) continue;
        const at = referenceLine(project, graph, from, e.to, e.kind);
        // A class name only in comments or strings is no use; an [ext_resource] path that its uid overrides is not loaded.
        if (e.kind === "class_name" && !at) continue;
        if (e.kind === "string" && at?.code.startsWith("[ext_resource")) continue;
        add({ file: e.to, from, ...(at ? { line: at.line, code: at.code } : {}), via: NEEDS[e.kind], why: why(e.to) }, [e.to]);
      }
      for (const d of graph.dynamicByFile.get(from) ?? []) {
        if (d.root) continue;
        const under = graph.underPrefix(d.prefix).filter((f) => !isHidden(f));
        if (!under.length || under.some((f) => ships.has(f))) continue;
        const code = d.line ? project.text(from)?.split("\n")[d.line - 1]?.trim().slice(0, 160) : null;
        // include_filter "folder/*" adds the files of the folder only, without their dependencies.
        add({ folder: d.prefix, files: under.length, from, ...(d.line ? { line: d.line } : {}), ...(code ? { code } : {}), via: "path built at run time", why: under.every((f) => !listed(graph, f)) ? "text files: exports pack them only through include_filter" : why(under[0]) }, under);
      }
    }
  }
  return out;
}
