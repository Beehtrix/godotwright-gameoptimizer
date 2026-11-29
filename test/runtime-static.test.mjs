// Static checks of the GDScript runtime kit (runtime/**/*.gd), no Godot needed. The README promises Godot 4.3 or
// newer, and the kit is only ever compiled by the Godot that runs the game:
// - every engine class, method, property, constant, enum and project setting it names exists in Godot 4.7 (the
//   class reference in Godotwright's data/godot-api.json.gz; skipped when that file is not around),
// - nothing it names was added after 4.3 unless it is guarded (has_method + call, ClassDB.class_has_*, `in`),
//   and no GDScript syntax newer than 4.3 is used,
// - the kit's scripts do not name each other by class_name (a project run from the command line has no global
//   class cache until it is imported).
// Plus the Node side of the kit: fix install's usage text and the census scene argument.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const RUNTIME = join(ROOT, "runtime");

// ---------------------------------------------------------------------------------------------------------------
// GDScript scanning

export function gdFiles(dir = RUNTIME) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else if (e.name.endsWith(".gd")) out.push(join(d, e.name));
    }
  };
  walk(dir);
  return out.sort();
}

/** Code of a line with every string literal replaced by `"<n>"` (its index in `strings`), comment dropped. */
function stripLine(line, strings) {
  let code = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "#") break;
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let value = "";
      while (j < line.length && line[j] !== ch) {
        if (line[j] === "\\") {
          value += line[j + 1] ?? "";
          j += 2;
          continue;
        }
        value += line[j++];
      }
      strings.push(value);
      code += `"${strings.length - 1}"`;
      i = j;
      continue;
    }
    code += ch;
  }
  return code;
}

/**
 * Splits a script into lines of code (strings out, comments out) with the function each line is in, and the
 * declarations with an explicit or inferable type: `var x: T`, `var x := T.new()`, `x as T`, parameters `x: T`,
 * `for x: T in`. `extends` gives the type of self.
 */
export function parseGd(text) {
  const strings = [];
  const lines = [];
  let fn = null;
  let base = "RefCounted";
  const functions = new Map(); // name -> return type
  const enums = new Set(); // the script's own enum names and values
  const members = new Map(); // class-level var -> type or expression
  const consts = new Map();
  text.split("\n").forEach((raw, index) => {
    const code = stripLine(raw, strings);
    if (!code.trim()) return;
    const indent = /^\t*/.exec(code)[0].length;
    const ext = /^extends\s+(\w+)/.exec(code);
    if (ext) base = ext[1];
    const en = /^enum\s*(\w*)\s*\{([^}]*)\}/.exec(code);
    if (en) {
      if (en[1]) enums.add(en[1]);
      for (const v of en[2].split(",")) if (v.trim()) enums.add(v.trim().split(/\s|=/)[0]);
    }
    const f = /^(?:static\s+)?func\s+(\w+)\s*\(([^)]*)\)\s*(?:->\s*([\w\[\]]+))?/.exec(code);
    if (f) {
      fn = { name: f[1], locals: [], start: index };
      functions.set(f[1], f[3] ?? null);
      for (const p of f[2].split(",")) {
        const m = /^\s*(\w+)\s*:\s*([\w\[\]]+)/.exec(p);
        if (m) fn.locals.push({ name: m[1], type: m[2], line: index });
      }
    } else if (indent === 0 && !/^\s/.test(code)) {
      fn = null;
    }
    const v = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(var|const)\s+(\w+)\s*(?::\s*([\w.\[\]]+))?\s*(:?=)?\s*(.*)$/.exec(code);
    if (v) {
      const decl = { name: v[2], type: v[3] ?? null, expr: v[4] === ":=" || (!v[3] && v[4]) ? v[5] : null, line: index };
      if (indent === 0 && v[1] === "const") consts.set(decl.name, decl);
      else if (indent === 0) members.set(decl.name, decl);
      else if (fn) fn.locals.push(decl);
    }
    const loop = /^\s*for\s+(\w+)\s*:\s*([\w\[\]]+)\s+in\b/.exec(code);
    if (loop && fn) fn.locals.push({ name: loop[1], type: loop[2], line: index });
    // Lambda parameters: func(a: T, b: U) -> R:
    for (const lam of code.matchAll(/func\s*\(([^)]*)\)/g)) {
      if (f && lam.index === code.indexOf("func")) continue;
      for (const p of lam[1].split(",")) {
        const m = /^\s*(\w+)\s*:\s*([\w\[\]]+)/.exec(p);
        if (m && fn) fn.locals.push({ name: m[1], type: m[2], line: index });
      }
    }
    lines.push({ code, index, fn, raw });
  });
  return { lines, strings, base, functions, members, consts, enums };
}

/** Tokens of one line of code: identifiers, numbers, strings ("<n>"), punctuation. */
function tokens(code) {
  const out = [];
  const re = /\s*(?:(&|\^)?"(\d+)"|([A-Za-z_]\w*)|(\d[\d_]*(?:\.\d+)?(?:e-?\d+)?)|(->|:=|==|!=|<=|>=|\*\*|<<|>>|[-+*\/%<>=!&|^~.,:;()\[\]{}@$]))/gy;
  let m;
  while (re.lastIndex < code.length && (m = re.exec(code))) {
    if (m[2] !== undefined) out.push({ t: "str", v: Number(m[2]), prefix: m[1] ?? "" });
    else if (m[3] !== undefined) out.push({ t: "id", v: m[3] });
    else if (m[4] !== undefined) out.push({ t: "num", v: m[4] });
    else if (m[5] !== undefined) out.push({ t: "op", v: m[5] });
    else break;
  }
  return out;
}

const KEYWORDS = new Set(["if", "elif", "else", "for", "while", "match", "break", "continue", "pass", "return", "class", "class_name", "extends", "is", "in", "as", "self", "signal", "func", "static", "const", "enum", "var", "breakpoint", "preload", "await", "yield", "assert", "void", "and", "or", "not", "true", "false", "null", "super", "when"]);

// ---------------------------------------------------------------------------------------------------------------
// Godot API (4.7.2 class reference)

export function findApi() {
  if (process.env.GO_GODOT_API === "none") return null; // to try what CI sees
  const candidates = [process.env.GO_GODOT_API, join(ROOT, "..", "Godotwright", "data", "godot-api.json.gz"), join(ROOT, "node_modules", "godotwright", "data", "godot-api.json.gz")];
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

export function loadApi(file) {
  const j = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"));
  const classes = new Map(j.classes.map((c) => [c.name, c]));
  const settings = new Set((classes.get("ProjectSettings")?.members ?? []).map((m) => m.name));
  return { classes, settings, version: j.godot };
}

/** Where `name` is declared on `cls` or a class it inherits from, and what it is. */
export function lookup(api, cls, name) {
  for (let c = api.classes.get(cls); c; c = api.classes.get(c.inherits)) {
    const m = (c.methods ?? []).find((x) => x.name === name);
    if (m) return { kind: "method", owner: c.name, type: m.returns ?? "void", static: /static/.test(m.qualifiers ?? "") };
    const p = (c.members ?? []).find((x) => x.name === name);
    if (p) return { kind: "property", owner: c.name, type: p.type };
    // A property's getter and setter are methods too (CompressedTexture2D.get_load_path).
    const accessor = (c.members ?? []).find((x) => x.getter === name || x.setter === name);
    if (accessor) return { kind: "method", owner: c.name, type: accessor.getter === name ? accessor.type : "void" };
    const s = (c.signals ?? []).find((x) => x.name === name);
    if (s) return { kind: "signal", owner: c.name, type: "Signal" };
    const k = (c.constants ?? []).find((x) => x.name === name);
    if (k) return { kind: "constant", owner: c.name, type: "int" };
    if ((c.constants ?? []).some((x) => x.enum === name)) return { kind: "enum", owner: c.name, type: `${c.name}.${name}` };
    if (!c.inherits) break;
  }
  return null;
}

/** A type name from the API (return or property type) as a class to look members up on, or null. */
function typeOf(api, t) {
  if (!t || t === "void" || t === "Variant" || t === "Object") return null;
  if (t.endsWith("[]") || t.startsWith("Array[")) return "Array";
  if (t.startsWith("Dictionary[")) return "Dictionary";
  if (t.includes(".")) return "int"; // an enum
  return api.classes.has(t) ? t : null;
}

/** Every name usable on a class in 4.7 (with what it inherits): methods, properties and their accessors, signals,
 * constants, enum names. */
export function names47(api, cls) {
  const out = new Set();
  for (let c = api.classes.get(cls); c; c = c.inherits ? api.classes.get(c.inherits) : null) {
    for (const m of c.methods ?? []) out.add(m.name);
    for (const m of c.members ?? []) for (const n of [m.name, m.getter, m.setter]) if (n) out.add(n);
    for (const m of c.signals ?? []) out.add(m.name);
    for (const m of c.constants ?? []) {
      out.add(m.name);
      if (m.enum) out.add(m.enum.split(".").pop());
    }
  }
  return out;
}

/** The same from a 4.3-stable class reference folder (doc/classes/<Class>.xml): {exists, names}. */
export function names43(xmlDir, cls) {
  const out = new Set();
  let exists = false;
  for (let c = cls; c; ) {
    const file = join(xmlDir, `${c}.xml`);
    const xml = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (!xml) break;
    if (c === cls) exists = true;
    for (const m of xml.matchAll(/<(method|signal|constant|member)\s+name="([^"]+)"([^>]*)>/g)) {
      out.add(m[2]);
      for (const a of m[3].matchAll(/\b(?:setter|getter|enum)="([^"]+)"/g)) out.add(a[1].split(".").pop());
    }
    c = /<class name="[^"]+"(?: inherits="([^"]+)")?/.exec(xml)?.[1];
  }
  return { exists, names: out };
}

/** Names declared on the class itself in 4.7 (not inherited). */
function declared47(api, cls) {
  const c = api.classes.get(cls);
  const out = new Set();
  for (const m of c?.methods ?? []) out.add(m.name);
  for (const m of c?.members ?? []) for (const n of [m.name, m.getter, m.setter]) if (n) out.add(n);
  for (const m of c?.signals ?? []) out.add(m.name);
  for (const m of c?.constants ?? []) {
    out.add(m.name);
    if (m.enum) out.add(m.enum.split(".").pop());
  }
  return out;
}

/**
 * The tables below, for these classes (and every class they inherit from in 4.7), from the 4.7 API and a folder
 * of 4.3-stable class-reference files (doc/classes/<Class>.xml, modules/*\/doc_classes/<Class>.xml).
 * own[C]: names declared on C in 4.7 that C does not have in 4.3. except[C]: names an ancestor's own list has
 * that C itself already had in 4.3 (a method that moved up: ImageTexture.get_format is Texture2D.get_format in 4.7).
 */
export function makeTables(api, xmlDir, used) {
  const all = new Set();
  for (const cls of used) for (let c = api.classes.get(cls); c; c = c.inherits ? api.classes.get(c.inherits) : null) all.add(c.name);
  const classes = [...all].sort();
  const inherits = {};
  const own = {};
  const except = {};
  const missing = [];
  for (const cls of classes) {
    const parent = api.classes.get(cls).inherits;
    if (parent) inherits[cls] = parent;
    const old = names43(xmlDir, cls);
    if (!old.exists) {
      missing.push(cls);
      continue;
    }
    // Virtual callbacks (_name) are left out: overriding one that 4.3 lacks compiles there (it is never called).
    const added = [...declared47(api, cls)].filter((n) => !old.names.has(n) && !n.startsWith("_")).sort();
    if (added.length) own[cls] = added.join(" ");
  }
  for (const cls of classes) {
    const old = names43(xmlDir, cls);
    if (!old.exists) continue;
    const moved = [];
    for (let c = cls; c; c = inherits[c]) for (const n of (own[c] ?? "").split(" ")) if (n && old.names.has(n)) moved.push(n);
    if (moved.length) except[cls] = [...new Set(moved)].sort().join(" ");
  }
  return { classes, inherits, own, except, missing };
}

// ---------------------------------------------------------------------------------------------------------------
// The scan

/**
 * Every engine name a script uses: `Class.name` (static use: singletons, constants, enums, static methods), members
 * on values whose type is known (`var v: Viewport`, `var v := get_viewport()`, `(x as T).name`, a chain of calls),
 * type names (`: T`, `is T`, `as T`, `T.new()`), and the project setting paths it reads.
 */
export function scanUses(api, file) {
  const text = readFileSync(file, "utf8");
  const g = parseGd(text);
  const uses = [];
  const types = [];
  const where = (line) => `${relative(ROOT, file)}:${line.index + 1}`;
  const scriptNames = new Set([...g.functions.keys(), ...g.members.keys(), ...g.consts.keys(), ...g.enums]);
  const localType = (line, name) => {
    const fn = line.fn;
    if (fn) {
      const decl = [...fn.locals].reverse().find((d) => d.name === name && d.line <= line.index);
      if (decl) return declType(decl, line);
    }
    if (g.members.has(name)) return declType(g.members.get(name), line);
    if (g.consts.has(name)) return declType(g.consts.get(name), line);
    return undefined;
  };
  const declType = (decl, line) => {
    if (decl.type) return typeOf(api, decl.type.replace(/\[.*$/, ""));
    if (!decl.expr) return null;
    if (decl._resolving) return null;
    decl._resolving = true;
    try {
      const tk = tokens(decl.expr);
      const asAt = tk.findIndex((t, i) => t.t === "id" && t.v === "as" && tk[i + 1]?.t === "id");
      if (asAt >= 0 && tk.slice(asAt + 2).every((t) => t.t === "op" && t.v === ")")) return api.classes.has(tk[asAt + 1].v) ? tk[asAt + 1].v : null;
      return chainType(tk, 0, line).type;
    } finally {
      decl._resolving = false;
    }
  };
  // Resolves `a.b(...).c` from tokens[i]; returns {type, end}. Records each member use with a known receiver.
  const chainType = (tk, i, line, record = false) => {
    let type = null;
    let j = i;
    const first = tk[j];
    if (!first || first.t !== "id") return { type: null, end: i + 1 };
    const skipGroup = (k) => {
      const open = tk[k].v;
      const close = open === "(" ? ")" : open === "[" ? "]" : "}";
      let depth = 0;
      for (; k < tk.length; k++) {
        if (tk[k].t === "op" && tk[k].v === open) depth++;
        else if (tk[k].t === "op" && tk[k].v === close && --depth === 0) return k + 1;
      }
      return k;
    };
    const name = first.v;
    j++;
    const called = tk[j]?.t === "op" && tk[j].v === "(";
    if (called) j = skipGroup(j);
    if (name === "self") type = g.base;
    else if (localType(line, name) !== undefined && !called) type = localType(line, name);
    else if (called && g.functions.has(name)) type = typeOf(api, g.functions.get(name));
    else if (called && !scriptNames.has(name)) {
      const own = lookup(api, g.base, name) ?? lookup(api, "@GlobalScope", name) ?? lookup(api, "@GDScript", name);
      type = own ? typeOf(api, own.type) : null;
      if (name === "load" || name === "preload") type = null;
    } else if (!scriptNames.has(name) && api.classes.has(name)) type = `class:${name}`;
    else if (!called && !scriptNames.has(name)) {
      const own = lookup(api, g.base, name);
      if (own && own.kind === "property") type = typeOf(api, own.type);
    }
    while (tk[j]?.t === "op" && tk[j].v === "[") {
      j = skipGroup(j);
      type = null;
    }
    while (tk[j]?.t === "op" && tk[j].v === "." && tk[j + 1]?.t === "id") {
      const member = tk[j + 1].v;
      const isCall = tk[j + 2]?.t === "op" && tk[j + 2].v === "(";
      let next = null;
      if (type) {
        const cls = type.startsWith("class:") ? type.slice(6) : type;
        // Every class but a singleton has .new(); the reference does not list constructors as methods.
        const found = member === "new" && type.startsWith("class:") ? { kind: "method", owner: cls, type: cls } : lookup(api, cls, member);
        if (record) uses.push({ cls, name: member, at: where(line), found, static: type.startsWith("class:") });
        if (found) next = found.kind === "enum" ? null : typeOf(api, found.type);
        if (found && type.startsWith("class:") && found.kind === "method" && member === "new") next = cls;
      }
      j += 2;
      if (isCall) j = skipGroup(j);
      while (tk[j]?.t === "op" && tk[j].v === "[") {
        j = skipGroup(j);
        next = null;
      }
      type = next;
    }
    return { type, end: j };
  };

  for (const line of g.lines) {
    if (/^\s*(?:static\s+)?func\s/.test(line.code) && !line.fn?.start === line.index) continue;
    const tk = tokens(line.code);
    for (let i = 0; i < tk.length; i++) {
      const t = tk[i];
      if (t.t !== "id" || KEYWORDS.has(t.v)) continue;
      const prev = tk[i - 1];
      if (prev && prev.t === "op" && prev.v === ".") continue; // part of a chain started earlier
      // Type positions: `: T`, `-> T`, `is T`, `as T`, `Array[T]`, `extends T`.
      const typePos = prev && ((prev.t === "op" && prev.v === ":" && tk[i - 2]?.t === "id") || (prev.t === "op" && prev.v === "->") || (prev.t === "id" && ["is", "as", "extends"].includes(prev.v)) || (prev.t === "op" && prev.v === "[" && tk[i - 2]?.v === "Array"));
      if (typePos && /^[A-Z]/.test(t.v) && !scriptNames.has(t.v)) {
        types.push({ name: t.v, at: where(line) });
        if (tk[i + 1]?.t === "op" && tk[i + 1].v === "." && tk[i + 2]?.t === "id") uses.push({ cls: t.v, name: tk[i + 2].v, at: where(line), found: lookup(api, t.v, tk[i + 2].v), static: true });
        continue;
      }
      if (/^[A-Z]/.test(t.v) && api.classes.has(t.v) && !scriptNames.has(t.v)) types.push({ name: t.v, at: where(line) });
      // The chain's own arguments are scanned too: the loop goes on with the next token, and the chain's
      // `.member` tokens are skipped (they follow a dot).
      chainType(tk, i, line, true);
    }
    // (expr as T).member
    for (const m of line.code.matchAll(/\bas\s+([A-Z]\w*)\)\s*\.\s*([A-Za-z_]\w*)/g)) {
      if (api.classes.has(m[1])) uses.push({ cls: m[1], name: m[2], at: where(line), found: lookup(api, m[1], m[2]), static: false });
    }
  }
  const settings = [];
  g.strings.forEach((s) => {
    if (/^(application|audio|debug|display|editor|filesystem|gui|input|internationalization|layer_names|navigation|network|physics|rendering|threading|xr)\/[a-z0-9_\/.]+$/.test(s) && !s.endsWith("/")) settings.push(s);
  });
  return { uses, types, settings, strings: g.strings, lines: g.lines, base: g.base };
}

// ---------------------------------------------------------------------------------------------------------------
// Godot 4.3 tables (made by the last test of this file from the 4.3-stable and 4.7.2 class references): the classes
// that were checked, their parents in 4.7, the names each one declares in 4.7 that it does not have in 4.3, and
// the names an ancestor's list has that the class itself already had in 4.3.
// prettier-ignore
const TABLES_43 = {
  classes: `AABB Area3D Array ArrayMesh BaseMaterial3D Basis BoxMesh CPUParticles3D CSGShape3D Callable Camera3D CanvasItem
    ClassDB CollisionObject3D CollisionShape3D Color CompressedTexture2D ConcavePolygonShape3D ConfigFile Control
    Decal Dictionary DirAccess DirectionalLight3D DisplayServer EditorPlugin Engine Environment FileAccess GDScript
    GPUParticles3D GeometryInstance3D Image ImageTexture JSON Label3D Light3D MainLoop Material Mesh MeshInstance3D
    MultiMesh MultiMeshInstance3D Mutex Node Node3D NodePath OS Object OmniLight3D PackedByteArray PackedColorArray
    PackedFloat32Array PackedInt32Array PackedScene PackedStringArray PackedVector2Array PackedVector3Array
    Performance PlaneMesh PrimitiveMesh ProjectSettings QuadMesh Quaternion RID Rect2 Rect2i RefCounted
    ReflectionProbe RenderingDevice RenderingServer Resource ResourceLoader SceneTree Script Shader ShaderMaterial
    Shape3D Signal SpotLight3D Sprite3D SpriteBase3D StandardMaterial3D String StringName SubViewport SurfaceTool
    Texture Texture2D Thread Time Timer Transform2D Transform3D Vector2 Vector2i Vector3 Vector3i Vector4 Viewport
    ViewportTexture VisualInstance3D Window WorkerThreadPool World3D WorldEnvironment bool float int`,
  inherits: {"Area3D":"CollisionObject3D","ArrayMesh":"Mesh","BaseMaterial3D":"Material","BoxMesh":"PrimitiveMesh","CPUParticles3D":"GeometryInstance3D","CSGShape3D":"GeometryInstance3D","Camera3D":"Node3D","CanvasItem":"Node","ClassDB":"Object","CollisionObject3D":"Node3D","CollisionShape3D":"Node3D","CompressedTexture2D":"Texture2D","ConcavePolygonShape3D":"Shape3D","ConfigFile":"RefCounted","Control":"CanvasItem","Decal":"VisualInstance3D","DirAccess":"RefCounted","DirectionalLight3D":"Light3D","DisplayServer":"Object","EditorPlugin":"Node","Engine":"Object","Environment":"Resource","FileAccess":"RefCounted","GDScript":"Script","GPUParticles3D":"GeometryInstance3D","GeometryInstance3D":"VisualInstance3D","Image":"Resource","ImageTexture":"Texture2D","JSON":"Resource","Label3D":"GeometryInstance3D","Light3D":"VisualInstance3D","MainLoop":"Object","Material":"Resource","Mesh":"Resource","MeshInstance3D":"GeometryInstance3D","MultiMesh":"Resource","MultiMeshInstance3D":"GeometryInstance3D","Mutex":"RefCounted","Node":"Object","Node3D":"Node","OS":"Object","OmniLight3D":"Light3D","PackedScene":"Resource","Performance":"Object","PlaneMesh":"PrimitiveMesh","PrimitiveMesh":"Mesh","ProjectSettings":"Object","QuadMesh":"PlaneMesh","RefCounted":"Object","ReflectionProbe":"VisualInstance3D","RenderingDevice":"Object","RenderingServer":"Object","Resource":"RefCounted","ResourceLoader":"Object","SceneTree":"MainLoop","Script":"Resource","Shader":"Resource","ShaderMaterial":"Material","Shape3D":"Resource","SpotLight3D":"Light3D","Sprite3D":"SpriteBase3D","SpriteBase3D":"GeometryInstance3D","StandardMaterial3D":"BaseMaterial3D","SubViewport":"Viewport","SurfaceTool":"RefCounted","Texture":"Resource","Texture2D":"Texture","Thread":"RefCounted","Time":"Object","Timer":"Node","Viewport":"Node","ViewportTexture":"Texture2D","VisualInstance3D":"Node3D","Window":"Viewport","WorkerThreadPool":"Object","World3D":"Resource","WorldEnvironment":"Node"},
  own: {
    Array: `duplicate_deep find_custom get rfind_custom set`,
    ArrayMesh: `surface_remove`,
    BaseMaterial3D: `DEPTH_TEST_DEFAULT DEPTH_TEST_INVERTED DepthTest FEATURE_BENT_NORMAL_MAPPING FLAG_DISABLE_SPECULAR_OCCLUSION
    FLAG_USE_FOV_OVERRIDE FLAG_USE_Z_CLIP_SCALE STENCIL_COMPARE_ALWAYS STENCIL_COMPARE_EQUAL STENCIL_COMPARE_GREATER
    STENCIL_COMPARE_GREATER_OR_EQUAL STENCIL_COMPARE_LESS STENCIL_COMPARE_LESS_OR_EQUAL STENCIL_COMPARE_NOT_EQUAL
    STENCIL_FLAG_READ STENCIL_FLAG_WRITE STENCIL_FLAG_WRITE_DEPTH_FAIL STENCIL_MODE_CUSTOM STENCIL_MODE_DISABLED
    STENCIL_MODE_OUTLINE STENCIL_MODE_XRAY StencilCompare StencilFlags StencilMode TEXTURE_BENT_NORMAL
    bent_normal_enabled bent_normal_texture depth_test disable_specular_occlusion fov_override get_depth_test
    get_fov_override get_stencil_compare get_stencil_effect_color get_stencil_effect_outline_thickness
    get_stencil_flags get_stencil_mode get_stencil_reference get_z_clip_scale set_depth_test set_fov_override
    set_stencil_compare set_stencil_effect_color set_stencil_effect_outline_thickness set_stencil_flags
    set_stencil_mode set_stencil_reference set_z_clip_scale stencil_color stencil_compare stencil_flags stencil_mode
    stencil_outline_thickness stencil_reference use_fov_override use_z_clip_scale z_clip_scale`,
    Basis: `is_orthonormal scaled_local`,
    CPUParticles3D: `capture_aabb emission_ring_cone_angle get_emission_ring_cone_angle get_seed get_use_fixed_seed
    request_particles_process seed set_emission_ring_cone_angle set_seed set_use_fixed_seed use_fixed_seed`,
    CSGShape3D: `autosmooth bake_collision_shape bake_static_mesh get_smoothing_angle is_autosmooth set_autosmooth
    set_smoothing_angle smoothing_angle`,
    Callable: `get_unbound_arguments_count`,
    CanvasItem: `OVERSAMPLING_WITH_SCALE_DISABLED OVERSAMPLING_WITH_SCALE_ENABLED OVERSAMPLING_WITH_SCALE_MAX
    OVERSAMPLING_WITH_SCALE_PARENT_NODE OversamplingWithScale draw_ellipse draw_ellipse_arc
    get_instance_shader_parameter get_oversampling_with_scale oversampling_with_scale set_instance_shader_parameter
    set_oversampling_with_scale`,
    ClassDB: `APIType API_CORE API_EDITOR API_EDITOR_EXTENSION API_EXTENSION API_NONE class_call_static class_get_api_type
    class_get_property_getter class_get_property_setter`,
    CollisionShape3D: `debug_color debug_fill get_debug_color get_enable_debug_fill set_debug_color set_enable_debug_fill`,
    Color: `from_rgba8 ok_hsl_h ok_hsl_l ok_hsl_s`,
    Control: `FOCUS_ACCESSIBILITY FOCUS_BEHAVIOR_DISABLED FOCUS_BEHAVIOR_ENABLED FOCUS_BEHAVIOR_INHERITED
    FocusBehaviorRecursive LAYOUT_DIRECTION_APPLICATION_LOCALE LAYOUT_DIRECTION_MAX LAYOUT_DIRECTION_SYSTEM_LOCALE
    MOUSE_BEHAVIOR_DISABLED MOUSE_BEHAVIOR_ENABLED MOUSE_BEHAVIOR_INHERITED MouseBehaviorRecursive
    accessibility_controls_nodes accessibility_described_by_nodes accessibility_description accessibility_drag
    accessibility_drop accessibility_flow_to_nodes accessibility_labeled_by_nodes accessibility_live
    accessibility_name custom_maximum_size focus_behavior_recursive get_accessibility_controls_nodes
    get_accessibility_described_by_nodes get_accessibility_description get_accessibility_flow_to_nodes
    get_accessibility_labeled_by_nodes get_accessibility_live get_accessibility_name get_bound_minimum_size
    get_combined_maximum_size get_combined_pivot_offset get_custom_maximum_size get_focus_behavior_recursive
    get_focus_mode_with_override get_maximum_size get_mouse_behavior_recursive get_mouse_filter_with_override
    get_offset_transform_pivot get_offset_transform_pivot_ratio get_offset_transform_position
    get_offset_transform_position_ratio get_offset_transform_rotation get_offset_transform_scale
    get_pivot_offset_ratio get_tooltip_auto_translate_mode get_translation_context is_offset_transform_enabled
    is_offset_transform_visual_only is_propagating_maximum_size maximum_size_changed mouse_behavior_recursive
    offset_transform_enabled offset_transform_pivot offset_transform_pivot_ratio offset_transform_position
    offset_transform_position_ratio offset_transform_rotation offset_transform_scale offset_transform_visual_only
    pivot_offset_ratio propagate_maximum_size set_accessibility_controls_nodes set_accessibility_described_by_nodes
    set_accessibility_description set_accessibility_flow_to_nodes set_accessibility_labeled_by_nodes
    set_accessibility_live set_accessibility_name set_custom_maximum_size set_focus_behavior_recursive
    set_mouse_behavior_recursive set_offset_transform_enabled set_offset_transform_pivot
    set_offset_transform_pivot_ratio set_offset_transform_position set_offset_transform_position_ratio
    set_offset_transform_rotation set_offset_transform_scale set_offset_transform_visual_only set_pivot_offset_ratio
    set_propagate_maximum_size set_tooltip_auto_translate_mode set_translation_context tooltip_auto_translate_mode
    translation_context update_maximum_size`,
    Dictionary: `assign duplicate_deep get_typed_key_builtin get_typed_key_class_name get_typed_key_script
    get_typed_value_builtin get_typed_value_class_name get_typed_value_script is_same_typed is_same_typed_key
    is_same_typed_value is_typed is_typed_key is_typed_value set sort`,
    DirAccess: `create_temp get_drive_label get_filesystem_type is_bundle is_equivalent`,
    DisplayServer: `ACTION_BLUR ACTION_CLICK ACTION_COLLAPSE ACTION_CUSTOM ACTION_DECREMENT ACTION_EXPAND ACTION_FOCUS
    ACTION_HIDE_TOOLTIP ACTION_INCREMENT ACTION_REPLACE_SELECTED_TEXT ACTION_SCROLL_BACKWARD ACTION_SCROLL_DOWN
    ACTION_SCROLL_FORWARD ACTION_SCROLL_INTO_VIEW ACTION_SCROLL_LEFT ACTION_SCROLL_RIGHT ACTION_SCROLL_TO_POINT
    ACTION_SCROLL_UP ACTION_SET_SCROLL_OFFSET ACTION_SET_TEXT_SELECTION ACTION_SET_VALUE ACTION_SHOW_CONTEXT_MENU
    ACTION_SHOW_TOOLTIP AccessibilityAction AccessibilityFlags AccessibilityLiveMode AccessibilityPopupType
    AccessibilityRole AccessibilityScrollHint AccessibilityScrollUnit EGL_CONFIG EGL_DISPLAY
    FEATURE_ACCESSIBILITY_SCREEN_READER FEATURE_EMOJI_AND_SYMBOL_PICKER FEATURE_HDR_OUTPUT
    FEATURE_NATIVE_COLOR_PICKER FEATURE_NATIVE_DIALOG_FILE_EXTRA FEATURE_NATIVE_DIALOG_FILE_MIME FEATURE_PIP_MODE
    FEATURE_SCREEN_EXCLUDE_FROM_CAPTURE FEATURE_SELF_FITTING_WINDOWS FEATURE_WINDOW_DRAG FEATURE_WINDOW_EMBEDDING
    FLAG_BUSY FLAG_CLIPS_CHILDREN FLAG_DISABLED FLAG_HIDDEN FLAG_MODAL FLAG_MULTISELECTABLE FLAG_READONLY
    FLAG_REQUIRED FLAG_TOUCH_PASSTHROUGH FLAG_VISITED GLX_FBCONFIG GLX_VISUALID INVALID_SCREEN LIVE_ASSERTIVE
    LIVE_OFF LIVE_POLITE MOUSE_MODE_MAX POPUP_DIALOG POPUP_LIST POPUP_MENU POPUP_TREE PROGRESS_STATE_ERROR
    PROGRESS_STATE_INDETERMINATE PROGRESS_STATE_NOPROGRESS PROGRESS_STATE_NORMAL PROGRESS_STATE_PAUSED ProgressState
    ROLE_AUDIO ROLE_BUTTON ROLE_CELL ROLE_CHECK_BOX ROLE_CHECK_BUTTON ROLE_COLOR_PICKER ROLE_COLUMN_HEADER
    ROLE_CONTAINER ROLE_DEFAULT_BUTTON ROLE_DIALOG ROLE_IMAGE ROLE_LINK ROLE_LIST ROLE_LIST_BOX ROLE_LIST_BOX_OPTION
    ROLE_LIST_ITEM ROLE_MENU ROLE_MENU_BAR ROLE_MENU_ITEM ROLE_MENU_ITEM_CHECK_BOX ROLE_MENU_ITEM_RADIO
    ROLE_MULTILINE_TEXT_FIELD ROLE_PANEL ROLE_PROGRESS_INDICATOR ROLE_RADIO_BUTTON ROLE_REGION ROLE_ROW
    ROLE_ROW_GROUP ROLE_ROW_HEADER ROLE_SCROLL_BAR ROLE_SCROLL_VIEW ROLE_SLIDER ROLE_SPIN_BUTTON ROLE_SPLITTER
    ROLE_STATIC_TEXT ROLE_TAB ROLE_TABLE ROLE_TAB_BAR ROLE_TAB_PANEL ROLE_TEXT_FIELD ROLE_TEXT_RUN ROLE_TITLE_BAR
    ROLE_TOOLTIP ROLE_TREE ROLE_TREE_ITEM ROLE_UNKNOWN ROLE_VIDEO ROLE_WINDOW SCROLL_HINT_BOTTOM_EDGE
    SCROLL_HINT_BOTTOM_RIGHT SCROLL_HINT_LEFT_EDGE SCROLL_HINT_RIGHT_EDGE SCROLL_HINT_TOP_EDGE SCROLL_HINT_TOP_LEFT
    SCROLL_UNIT_ITEM SCROLL_UNIT_PAGE WINDOW_EDGE_BOTTOM WINDOW_EDGE_BOTTOM_LEFT WINDOW_EDGE_BOTTOM_RIGHT
    WINDOW_EDGE_LEFT WINDOW_EDGE_MAX WINDOW_EDGE_RIGHT WINDOW_EDGE_TOP WINDOW_EDGE_TOP_LEFT WINDOW_EDGE_TOP_RIGHT
    WINDOW_EVENT_FORCE_CLOSE WINDOW_EVENT_OUTPUT_MAX_LINEAR_VALUE_CHANGED WINDOW_FLAG_EXCLUDE_FROM_CAPTURE
    WINDOW_FLAG_MAXIMIZE_DISABLED WINDOW_FLAG_MINIMIZE_DISABLED WINDOW_FLAG_POPUP_WM_HINT WINDOW_FLAG_SHARP_CORNERS
    WindowResizeEdge accessibility_create_element accessibility_create_sub_element
    accessibility_create_sub_text_edit_elements accessibility_element_get_meta accessibility_element_set_meta
    accessibility_free_element accessibility_get_window_root accessibility_has_element
    accessibility_screen_reader_active accessibility_set_window_focused accessibility_set_window_rect
    accessibility_should_increase_contrast accessibility_should_reduce_animation
    accessibility_should_reduce_transparency accessibility_update_add_action accessibility_update_add_child
    accessibility_update_add_custom_action accessibility_update_add_related_controls
    accessibility_update_add_related_described_by accessibility_update_add_related_details
    accessibility_update_add_related_flow_to accessibility_update_add_related_labeled_by
    accessibility_update_add_related_radio_group accessibility_update_set_active_descendant
    accessibility_update_set_background_color accessibility_update_set_bounds accessibility_update_set_checked
    accessibility_update_set_classname accessibility_update_set_color_value accessibility_update_set_description
    accessibility_update_set_error_message accessibility_update_set_extra_info accessibility_update_set_flag
    accessibility_update_set_focus accessibility_update_set_foreground_color
    accessibility_update_set_in_page_link_target accessibility_update_set_language
    accessibility_update_set_list_item_count accessibility_update_set_list_item_expanded
    accessibility_update_set_list_item_index accessibility_update_set_list_item_level
    accessibility_update_set_list_item_selected accessibility_update_set_list_orientation
    accessibility_update_set_live accessibility_update_set_member_of accessibility_update_set_name
    accessibility_update_set_next_on_line accessibility_update_set_num_jump accessibility_update_set_num_range
    accessibility_update_set_num_step accessibility_update_set_num_value accessibility_update_set_placeholder
    accessibility_update_set_popup_type accessibility_update_set_previous_on_line accessibility_update_set_role
    accessibility_update_set_role_description accessibility_update_set_scroll_x
    accessibility_update_set_scroll_x_range accessibility_update_set_scroll_y
    accessibility_update_set_scroll_y_range accessibility_update_set_shortcut
    accessibility_update_set_state_description accessibility_update_set_table_cell_position
    accessibility_update_set_table_cell_span accessibility_update_set_table_column_count
    accessibility_update_set_table_column_index accessibility_update_set_table_row_count
    accessibility_update_set_table_row_index accessibility_update_set_text_align
    accessibility_update_set_text_decorations accessibility_update_set_text_orientation
    accessibility_update_set_text_selection accessibility_update_set_tooltip accessibility_update_set_transform
    accessibility_update_set_url accessibility_update_set_value beep color_picker has_hardware_keyboard
    is_in_pip_mode orientation_changed pip_mode_enter pip_mode_set_aspect_ratio
    pip_mode_set_auto_enter_on_background screen_get_image_rect set_hardware_keyboard_connection_change_callback
    show_emoji_and_symbol_picker window_get_hdr_output_current_max_luminance
    window_get_hdr_output_current_reference_luminance window_get_hdr_output_max_luminance
    window_get_hdr_output_reference_luminance window_get_output_max_linear_value window_is_hdr_output_enabled
    window_is_hdr_output_requested window_is_hdr_output_supported window_request_hdr_output window_set_color
    window_set_hdr_output_max_luminance window_set_hdr_output_reference_luminance window_set_icon
    window_set_taskbar_progress_state window_set_taskbar_progress_value window_start_drag window_start_resize`,
    EditorPlugin: `DOCK_SLOT_BOTTOM DOCK_SLOT_NONE add_context_menu_plugin add_dock add_export_platform remove_context_menu_plugin
    remove_dock remove_export_platform`,
    Engine: `capture_script_backtraces is_embedded_in_editor is_printing_to_stdout print_to_stdout set_print_to_stdout`,
    Environment: `TONE_MAPPER_AGX get_tonemap_agx_contrast get_tonemap_agx_white set_tonemap_agx_contrast set_tonemap_agx_white
    tonemap_agx_contrast tonemap_agx_white`,
    FileAccess: `create_temp get_access_time get_extended_attribute get_extended_attribute_string get_extended_attributes_list
    get_half get_size remove_extended_attribute set_extended_attribute set_extended_attribute_string store_half`,
    GPUParticles3D: `TRANSFORM_ALIGN_LOCAL_BILLBOARD get_seed get_transform_align_axis get_transform_align_channel_filter
    get_use_fixed_seed request_particles_process seed set_seed set_transform_align_axis
    set_transform_align_channel_filter set_use_fixed_seed transform_align_axis transform_align_channel_filter
    use_fixed_seed`,
    GeometryInstance3D: `get_lightmap_texel_scale gi_lightmap_texel_scale set_lightmap_texel_scale`,
    Image: `FORMAT_R16 FORMAT_R16I FORMAT_RG16 FORMAT_RG16I FORMAT_RGB16 FORMAT_RGB16I FORMAT_RGBA16 FORMAT_RGBA16I
    linear_to_srgb load_dds_from_buffer load_exr_from_buffer save_dds save_dds_to_buffer`,
    JSON: `from_native to_native`,
    Label3D: `autowrap_trim_flags get_autowrap_trim_flags set_autowrap_trim_flags`,
    Light3D: `get_shadow_caster_mask set_shadow_caster_mask shadow_caster_mask`,
    MainLoop: `NOTIFICATION_APPLICATION_PIP_MODE_ENTERED NOTIFICATION_APPLICATION_PIP_MODE_EXITED`,
    MeshInstance3D: `bake_mesh_from_current_skeleton_pose`,
    MultiMesh: `INTERP_QUALITY_FAST INTERP_QUALITY_HIGH PhysicsInterpolationQuality get_physics_interpolation_quality
    physics_interpolation_quality reset_instance_physics_interpolation reset_instances_physics_interpolation
    set_buffer_interpolated set_physics_interpolation_quality`,
    Node: `DUPLICATE_DEFAULT DUPLICATE_INTERNAL_STATE NOTIFICATION_ACCESSIBILITY_INVALIDATE
    NOTIFICATION_ACCESSIBILITY_UPDATE NOTIFICATION_APPLICATION_PIP_MODE_ENTERED
    NOTIFICATION_APPLICATION_PIP_MODE_EXITED NOTIFICATION_WM_OUTPUT_MAX_LINEAR_VALUE_CHANGED
    NOTIFICATION_WM_POSITION_CHANGED can_auto_translate editor_state_changed get_accessibility_element
    get_node_rpc_config get_orphan_node_ids queue_accessibility_update set_translation_domain_inherited`,
    Node3D: `get_global_transform_interpolated`,
    OS: `RENDERING_DRIVER_METAL STD_HANDLE_CONSOLE STD_HANDLE_FILE STD_HANDLE_INVALID STD_HANDLE_PIPE STD_HANDLE_UNKNOWN
    StdHandleType add_logger get_stderr_type get_stdin_type get_stdout_type get_temp_dir get_version_alias
    open_with_program read_buffer_from_stdin remove_logger`,
    Object: `CONNECT_APPEND_SOURCE_OBJECT get_translation_domain has_connections set_translation_domain`,
    PackedByteArray: `bswap16 bswap32 bswap64 erase get get_string_from_multibyte_char to_color_array to_vector2_array
    to_vector3_array to_vector4_array`,
    PackedColorArray: `erase get`,
    PackedFloat32Array: `erase get`,
    PackedInt32Array: `erase get`,
    PackedStringArray: `erase get`,
    PackedVector2Array: `erase get`,
    PackedVector3Array: `erase get`,
    Performance: `MONITOR_TYPE_MEMORY MONITOR_TYPE_PERCENTAGE MONITOR_TYPE_QUANTITY MONITOR_TYPE_TIME MonitorType
    NAVIGATION_2D_ACTIVE_MAPS NAVIGATION_2D_AGENT_COUNT NAVIGATION_2D_EDGE_CONNECTION_COUNT NAVIGATION_2D_EDGE_COUNT
    NAVIGATION_2D_EDGE_FREE_COUNT NAVIGATION_2D_EDGE_MERGE_COUNT NAVIGATION_2D_LINK_COUNT
    NAVIGATION_2D_OBSTACLE_COUNT NAVIGATION_2D_POLYGON_COUNT NAVIGATION_2D_REGION_COUNT NAVIGATION_3D_ACTIVE_MAPS
    NAVIGATION_3D_AGENT_COUNT NAVIGATION_3D_EDGE_CONNECTION_COUNT NAVIGATION_3D_EDGE_COUNT
    NAVIGATION_3D_EDGE_FREE_COUNT NAVIGATION_3D_EDGE_MERGE_COUNT NAVIGATION_3D_LINK_COUNT
    NAVIGATION_3D_OBSTACLE_COUNT NAVIGATION_3D_POLYGON_COUNT NAVIGATION_3D_REGION_COUNT NAVIGATION_OBSTACLE_COUNT
    PIPELINE_COMPILATIONS_CANVAS PIPELINE_COMPILATIONS_DRAW PIPELINE_COMPILATIONS_MESH
    PIPELINE_COMPILATIONS_SPECIALIZATION PIPELINE_COMPILATIONS_SURFACE get_custom_monitor_types`,
    ProjectSettings: `accessibility/general/accessibility_driver accessibility/general/accessibility_support
    accessibility/general/updates_per_second animation/compatibility/default_parent_skeleton_in_mesh_instance_3d
    animation/warnings/check_invalid_skeleton_modifier_node_paths application/boot_splash/stretch_mode
    application/config/disable_project_settings_override application/run/load_shell_environment
    check_changed_settings_in_group debug/gdscript/warnings/confusable_temporary_modification
    debug/gdscript/warnings/directory_rules debug/gdscript/warnings/missing_await
    debug/gdscript/warnings/missing_tool debug/settings/gdscript/always_track_call_stacks
    debug/settings/gdscript/always_track_local_variables debug/settings/physics_interpolation/enable_warnings
    debug/shapes/avoidance/2d/agents_radius_color debug/shapes/avoidance/2d/enable_agents_radius
    debug/shapes/avoidance/2d/enable_obstacles_radius debug/shapes/avoidance/2d/enable_obstacles_static
    debug/shapes/avoidance/2d/obstacles_radius_color debug/shapes/avoidance/2d/obstacles_static_edge_pushin_color
    debug/shapes/avoidance/2d/obstacles_static_edge_pushout_color
    debug/shapes/avoidance/2d/obstacles_static_face_pushin_color
    debug/shapes/avoidance/2d/obstacles_static_face_pushout_color debug/shapes/avoidance/3d/agents_radius_color
    debug/shapes/avoidance/3d/enable_agents_radius debug/shapes/avoidance/3d/enable_obstacles_radius
    debug/shapes/avoidance/3d/enable_obstacles_static debug/shapes/avoidance/3d/obstacles_radius_color
    debug/shapes/avoidance/3d/obstacles_static_edge_pushin_color
    debug/shapes/avoidance/3d/obstacles_static_edge_pushout_color
    debug/shapes/avoidance/3d/obstacles_static_face_pushin_color
    debug/shapes/avoidance/3d/obstacles_static_face_pushout_color debug/shapes/navigation/2d/agent_path_color
    debug/shapes/navigation/2d/agent_path_point_size debug/shapes/navigation/2d/edge_connection_color
    debug/shapes/navigation/2d/enable_agent_paths debug/shapes/navigation/2d/enable_edge_connections
    debug/shapes/navigation/2d/enable_edge_lines debug/shapes/navigation/2d/enable_geometry_face_random_color
    debug/shapes/navigation/2d/enable_link_connections debug/shapes/navigation/2d/geometry_edge_color
    debug/shapes/navigation/2d/geometry_edge_disabled_color debug/shapes/navigation/2d/geometry_face_color
    debug/shapes/navigation/2d/geometry_face_disabled_color debug/shapes/navigation/2d/link_connection_color
    debug/shapes/navigation/2d/link_connection_disabled_color debug/shapes/navigation/3d/agent_path_color
    debug/shapes/navigation/3d/agent_path_point_size debug/shapes/navigation/3d/edge_connection_color
    debug/shapes/navigation/3d/enable_agent_paths debug/shapes/navigation/3d/enable_agent_paths_xray
    debug/shapes/navigation/3d/enable_edge_connections debug/shapes/navigation/3d/enable_edge_connections_xray
    debug/shapes/navigation/3d/enable_edge_lines debug/shapes/navigation/3d/enable_edge_lines_xray
    debug/shapes/navigation/3d/enable_geometry_face_random_color debug/shapes/navigation/3d/enable_link_connections
    debug/shapes/navigation/3d/enable_link_connections_xray debug/shapes/navigation/3d/geometry_edge_color
    debug/shapes/navigation/3d/geometry_edge_disabled_color debug/shapes/navigation/3d/geometry_face_color
    debug/shapes/navigation/3d/geometry_face_disabled_color debug/shapes/navigation/3d/link_connection_color
    debug/shapes/navigation/3d/link_connection_disabled_color display/display_server/driver.visionos
    display/window/frame_pacing/android/enable_frame_pacing display/window/frame_pacing/android/swappy_mode
    display/window/hdr/request_hdr_output display/window/size/maximize_disabled
    display/window/size/minimize_disabled display/window/size/sharp_corners editor/movie_writer/audio_bit_depth
    editor/movie_writer/ogv/audio_quality editor/movie_writer/ogv/encoding_speed
    editor/movie_writer/ogv/keyframe_interval editor/movie_writer/video_quality get_changed_settings
    get_setting_with_override_and_custom_features gui/common/drag_threshold
    gui/common/show_focus_state_on_pointer_event input/ui_accessibility_drag_and_drop input/ui_close_dialog
    input/ui_close_dialog.macos input/ui_colorpicker_delete_preset input/ui_filedialog_delete
    input/ui_filedialog_find input/ui_filedialog_focus_path input/ui_filedialog_focus_path.macos input/ui_focus_mode
    input/ui_graph_follow_left input/ui_graph_follow_left.macos input/ui_graph_follow_right
    input/ui_graph_follow_right.macos input/ui_unicode_start
    input_devices/joypads/ignore_joypad_on_unfocused_application
    input_devices/pointing/android/disable_scroll_deadzone input_devices/pointing/android/override_volume_buttons
    input_devices/sensors/enable_accelerometer input_devices/sensors/enable_gravity
    input_devices/sensors/enable_gyroscope input_devices/sensors/enable_magnetometer
    internationalization/locale/line_breaking_strictness navigation/2d/merge_rasterizer_cell_scale
    navigation/2d/navigation_engine navigation/2d/warnings/navmesh_cell_size_mismatch
    navigation/2d/warnings/navmesh_edge_merge_errors navigation/3d/navigation_engine
    navigation/3d/warnings/navmesh_cell_size_mismatch navigation/3d/warnings/navmesh_edge_merge_errors
    navigation/pathfinding/max_threads navigation/world/map_use_async_iterations
    navigation/world/region_use_async_iterations network/limits/unix/connect_timeout_seconds
    network/tls/enable_tls_v1.3 physics/3d/physics_interpolation/scene_traversal
    physics/jolt_physics_3d/collisions/active_edge_threshold
    physics/jolt_physics_3d/collisions/collision_margin_fraction physics/jolt_physics_3d/joints/world_node
    physics/jolt_physics_3d/limits/max_angular_velocity physics/jolt_physics_3d/limits/max_bodies
    physics/jolt_physics_3d/limits/max_body_pairs physics/jolt_physics_3d/limits/max_contact_constraints
    physics/jolt_physics_3d/limits/max_linear_velocity physics/jolt_physics_3d/limits/temporary_memory_buffer_size
    physics/jolt_physics_3d/limits/world_boundary_shape_size physics/jolt_physics_3d/motion_queries/recovery_amount
    physics/jolt_physics_3d/motion_queries/recovery_iterations
    physics/jolt_physics_3d/motion_queries/use_enhanced_internal_edge_removal
    physics/jolt_physics_3d/queries/enable_ray_cast_face_index
    physics/jolt_physics_3d/queries/use_enhanced_internal_edge_removal
    physics/jolt_physics_3d/simulation/allow_sleep physics/jolt_physics_3d/simulation/baumgarte_stabilization_factor
    physics/jolt_physics_3d/simulation/body_pair_contact_cache_angle_threshold
    physics/jolt_physics_3d/simulation/body_pair_contact_cache_distance_threshold
    physics/jolt_physics_3d/simulation/body_pair_contact_cache_enabled
    physics/jolt_physics_3d/simulation/bounce_velocity_threshold
    physics/jolt_physics_3d/simulation/continuous_cd_max_penetration
    physics/jolt_physics_3d/simulation/continuous_cd_movement_threshold
    physics/jolt_physics_3d/simulation/generate_all_kinematic_contacts
    physics/jolt_physics_3d/simulation/penetration_slop physics/jolt_physics_3d/simulation/position_steps
    physics/jolt_physics_3d/simulation/sleep_time_threshold
    physics/jolt_physics_3d/simulation/sleep_velocity_threshold
    physics/jolt_physics_3d/simulation/soft_body_point_radius
    physics/jolt_physics_3d/simulation/speculative_contact_distance
    physics/jolt_physics_3d/simulation/use_enhanced_internal_edge_removal
    physics/jolt_physics_3d/simulation/velocity_steps rendering/2d/batching/item_buffer_size
    rendering/2d/batching/uniform_set_cache_size rendering/anti_aliasing/quality/smaa_edge_detection_threshold
    rendering/environment/fog/use_legacy_blending rendering/environment/screen_space_reflection/half_size
    rendering/lightmapping/bake_performance/max_transparency_rays
    rendering/lightmapping/lightmap_gi/use_bicubic_filter rendering/reflections/specular_occlusion/enabled
    rendering/rendering_device/d3d12/max_resource_descriptors
    rendering/rendering_device/d3d12/max_sampler_descriptors rendering/rendering_device/driver.visionos
    rendering/rendering_device/fallback_to_opengl3
    rendering/rendering_device/staging_buffer/texture_download_region_size_px rendering/scaling_3d/mode.ios
    rendering/scaling_3d/mode.macos rendering/textures/basis_universal/rdo_dict_size
    rendering/textures/basis_universal/zstd_supercompression
    rendering/textures/basis_universal/zstd_supercompression_level
    rendering/textures/vram_compression/cache_gpu_compressor rendering/textures/vram_compression/compress_with_gpu
    xr/openxr/binding_modifiers/analog_threshold xr/openxr/binding_modifiers/dpad_binding
    xr/openxr/extensions/debug_message_types xr/openxr/extensions/debug_utils xr/openxr/extensions/frame_synthesis
    xr/openxr/extensions/hand_tracking_controller_data_source
    xr/openxr/extensions/hand_tracking_unobstructed_data_source xr/openxr/extensions/render_model
    xr/openxr/extensions/spatial_entity/april_tag_dict xr/openxr/extensions/spatial_entity/aruco_dict
    xr/openxr/extensions/spatial_entity/enable_builtin_anchor_detection
    xr/openxr/extensions/spatial_entity/enable_builtin_marker_tracking
    xr/openxr/extensions/spatial_entity/enable_builtin_plane_detection
    xr/openxr/extensions/spatial_entity/enable_marker_tracking
    xr/openxr/extensions/spatial_entity/enable_persistent_anchors
    xr/openxr/extensions/spatial_entity/enable_plane_tracking
    xr/openxr/extensions/spatial_entity/enable_spatial_anchors xr/openxr/extensions/spatial_entity/enabled
    xr/openxr/extensions/user_presence xr/openxr/foveation_eye_tracked xr/openxr/foveation_with_subsampled_images
    xr/openxr/target_api_version`,
    Rect2: `get_support`,
    ReflectionProbe: `blend_distance get_blend_distance set_blend_distance`,
    RenderingDevice: `ACCELERATION_STRUCTURE_ALLOW_COMPACTION_BIT ACCELERATION_STRUCTURE_ALLOW_UPDATE_BIT
    ACCELERATION_STRUCTURE_GEOMETRY_NO_DUPLICATE_ANY_HIT_INVOCATION_BIT ACCELERATION_STRUCTURE_GEOMETRY_OPAQUE_BIT
    ACCELERATION_STRUCTURE_INSTANCE_FORCE_NO_OPAQUE_BIT ACCELERATION_STRUCTURE_INSTANCE_FORCE_OPAQUE_BIT
    ACCELERATION_STRUCTURE_INSTANCE_TRIANGLE_FACING_CULL_DISABLE_BIT
    ACCELERATION_STRUCTURE_INSTANCE_TRIANGLE_FLIP_FACING_BIT ACCELERATION_STRUCTURE_LOW_MEMORY_BIT
    ACCELERATION_STRUCTURE_PREFER_FAST_BUILD_BIT ACCELERATION_STRUCTURE_PREFER_FAST_TRACE_BIT ALPHA_PASS
    AccelerationStructureFlagBits AccelerationStructureGeometryFlagBits AccelerationStructureInstanceFlagBits
    BLIT_PASS BUFFER_CREATION_ACCELERATION_STRUCTURE_BUILD_INPUT_READ_ONLY_BIT BUFFER_CREATION_AS_STORAGE_BIT
    BUFFER_CREATION_DEVICE_ADDRESS_BIT BreadcrumbMarker BufferCreationBits DATA_FORMAT_ASTC_10x10_SFLOAT_BLOCK
    DATA_FORMAT_ASTC_10x5_SFLOAT_BLOCK DATA_FORMAT_ASTC_10x6_SFLOAT_BLOCK DATA_FORMAT_ASTC_10x8_SFLOAT_BLOCK
    DATA_FORMAT_ASTC_12x10_SFLOAT_BLOCK DATA_FORMAT_ASTC_12x12_SFLOAT_BLOCK DATA_FORMAT_ASTC_4x4_SFLOAT_BLOCK
    DATA_FORMAT_ASTC_5x4_SFLOAT_BLOCK DATA_FORMAT_ASTC_5x5_SFLOAT_BLOCK DATA_FORMAT_ASTC_6x5_SFLOAT_BLOCK
    DATA_FORMAT_ASTC_6x6_SFLOAT_BLOCK DATA_FORMAT_ASTC_8x5_SFLOAT_BLOCK DATA_FORMAT_ASTC_8x6_SFLOAT_BLOCK
    DATA_FORMAT_ASTC_8x8_SFLOAT_BLOCK DEBUG_PASS DRAW_CLEAR_ALL DRAW_CLEAR_COLOR_0 DRAW_CLEAR_COLOR_1
    DRAW_CLEAR_COLOR_2 DRAW_CLEAR_COLOR_3 DRAW_CLEAR_COLOR_4 DRAW_CLEAR_COLOR_5 DRAW_CLEAR_COLOR_6
    DRAW_CLEAR_COLOR_7 DRAW_CLEAR_COLOR_ALL DRAW_CLEAR_COLOR_MASK DRAW_CLEAR_DEPTH DRAW_CLEAR_STENCIL
    DRAW_DEFAULT_ALL DRAW_IGNORE_ALL DRAW_IGNORE_COLOR_0 DRAW_IGNORE_COLOR_1 DRAW_IGNORE_COLOR_2 DRAW_IGNORE_COLOR_3
    DRAW_IGNORE_COLOR_4 DRAW_IGNORE_COLOR_5 DRAW_IGNORE_COLOR_6 DRAW_IGNORE_COLOR_7 DRAW_IGNORE_COLOR_ALL
    DRAW_IGNORE_COLOR_MASK DRAW_IGNORE_DEPTH DRAW_IGNORE_STENCIL DrawFlags Features LIGHTMAPPER_PASS
    LIMIT_METALFX_TEMPORAL_SCALER_MAX_SCALE LIMIT_METALFX_TEMPORAL_SCALER_MIN_SCALE NONE OPAQUE_PASS
    POST_PROCESSING_PASS REFLECTION_PROBES SHADER_STAGE_ANY_HIT SHADER_STAGE_ANY_HIT_BIT SHADER_STAGE_CLOSEST_HIT
    SHADER_STAGE_CLOSEST_HIT_BIT SHADER_STAGE_INTERSECTION SHADER_STAGE_INTERSECTION_BIT SHADER_STAGE_MISS
    SHADER_STAGE_MISS_BIT SHADER_STAGE_RAYGEN SHADER_STAGE_RAYGEN_BIT SHADOW_PASS_CUBE SHADOW_PASS_DIRECTIONAL
    SKY_PASS SUPPORTS_BUFFER_DEVICE_ADDRESS SUPPORTS_HDR_OUTPUT SUPPORTS_IMAGE_ATOMIC_32_BIT
    SUPPORTS_METALFX_SPATIAL SUPPORTS_METALFX_TEMPORAL SUPPORTS_RAYTRACING_PIPELINE SUPPORTS_RAY_QUERY
    TEXTURE_USAGE_DEPTH_RESOLVE_ATTACHMENT_BIT TRANSPARENT_PASS UI_PASS UNIFORM_TYPE_ACCELERATION_STRUCTURE
    UNIFORM_TYPE_STORAGE_BUFFER_DYNAMIC UNIFORM_TYPE_UNIFORM_BUFFER_DYNAMIC blas_build blas_create
    buffer_get_data_async buffer_get_device_address draw_list_bind_vertex_buffers_format draw_list_draw_indirect
    get_device_allocation_count get_device_allocs_by_object_type get_device_memory_by_object_type
    get_device_total_memory get_driver_allocation_count get_driver_allocs_by_object_type
    get_driver_and_device_memory_report get_driver_memory_by_object_type get_driver_total_memory get_perf_report
    get_tracked_object_name get_tracked_object_type_count has_feature hit_sbt_create hit_sbt_range_alloc
    hit_sbt_range_free hit_sbt_range_update hit_sbt_set_pipeline raytracing_list_begin
    raytracing_list_bind_raytracing_pipeline raytracing_list_bind_uniform_set raytracing_list_end
    raytracing_list_set_push_constant raytracing_list_trace_rays raytracing_pipeline_create
    raytracing_pipeline_is_valid texture_get_data_async texture_is_discardable texture_set_discardable tlas_build
    tlas_create`,
    RenderingServer: `CANVAS_LAYER_MAX CANVAS_LAYER_MIN ENV_TONE_MAPPER_AGX GLOBAL_VAR_TYPE_SAMPLEREXT LIGHT_AREA
    MULTIMESH_INTERP_QUALITY_FAST MULTIMESH_INTERP_QUALITY_HIGH MultimeshPhysicsInterpolationQuality
    PARTICLES_ALIGN_AXIS_X PARTICLES_ALIGN_AXIS_Y PARTICLES_ALIGN_CHANNEL_FILTER_DISABLED
    PARTICLES_ALIGN_CHANNEL_FILTER_W PARTICLES_ALIGN_CHANNEL_FILTER_X PARTICLES_ALIGN_CHANNEL_FILTER_Y
    PARTICLES_ALIGN_CHANNEL_FILTER_Z PARTICLES_TRANSFORM_ALIGN_LOCAL_BILLBOARD PIPELINE_SOURCE_CANVAS
    PIPELINE_SOURCE_DRAW PIPELINE_SOURCE_MAX PIPELINE_SOURCE_MESH PIPELINE_SOURCE_SPECIALIZATION
    PIPELINE_SOURCE_SURFACE ParticlesTransformAlignAxis ParticlesTransformAlignCustomSrc PipelineSource
    RENDERING_INFO_PIPELINE_COMPILATIONS_CANVAS RENDERING_INFO_PIPELINE_COMPILATIONS_DRAW
    RENDERING_INFO_PIPELINE_COMPILATIONS_MESH RENDERING_INFO_PIPELINE_COMPILATIONS_SPECIALIZATION
    RENDERING_INFO_PIPELINE_COMPILATIONS_SURFACE SHADER_TEXTURE_BLIT SPLASH_STRETCH_MODE_COVER
    SPLASH_STRETCH_MODE_DISABLED SPLASH_STRETCH_MODE_IGNORE SPLASH_STRETCH_MODE_KEEP SPLASH_STRETCH_MODE_KEEP_HEIGHT
    SPLASH_STRETCH_MODE_KEEP_WIDTH SplashStretchMode TEXTURE_DRAWABLE_FORMAT_RGBA8
    TEXTURE_DRAWABLE_FORMAT_RGBA8_SRGB TEXTURE_DRAWABLE_FORMAT_RGBAF TEXTURE_DRAWABLE_FORMAT_RGBAH TEXTURE_TYPE_2D
    TEXTURE_TYPE_3D TEXTURE_TYPE_LAYERED TextureDrawableFormat TextureType VIEWPORT_ANISOTROPY_16X
    VIEWPORT_ANISOTROPY_2X VIEWPORT_ANISOTROPY_4X VIEWPORT_ANISOTROPY_8X VIEWPORT_ANISOTROPY_DISABLED
    VIEWPORT_ANISOTROPY_MAX VIEWPORT_SCALING_3D_MODE_METALFX_SPATIAL VIEWPORT_SCALING_3D_MODE_METALFX_TEMPORAL
    VIEWPORT_SCALING_3D_MODE_NEAREST VIEWPORT_SCREEN_SPACE_AA_SMAA ViewportAnisotropicFiltering area_light_create
    canvas_item_add_ellipse canvas_item_attach_skeleton canvas_item_get_instance_shader_parameter
    canvas_item_get_instance_shader_parameter_default_value canvas_item_get_instance_shader_parameter_list
    canvas_item_set_instance_shader_parameter environment_set_camera_id environment_set_fog_depth
    environment_set_ssr_half_size environment_set_tonemap_agx_contrast get_current_rendering_driver_name
    get_current_rendering_method instance_teleport light_area_set_normalize_energy light_area_set_size
    light_set_shadow_caster_mask lightmaps_set_bicubic_filter material_set_use_debanding
    mesh_surface_get_format_index_stride mesh_surface_remove mesh_surface_update_index_region
    multimesh_get_buffer_rd_rid multimesh_get_command_buffer_rd_rid multimesh_instance_reset_physics_interpolation
    multimesh_instances_reset_physics_interpolation multimesh_set_buffer_interpolated
    multimesh_set_physics_interpolated multimesh_set_physics_interpolation_quality
    particles_collision_set_height_field_mask particles_request_process_time particles_set_transform_align_axis
    particles_set_transform_align_channel_filter reflection_probe_set_blend_distance set_boot_image_with_stretch
    texture_create_from_native_handle texture_drawable_blit_rect texture_drawable_create
    texture_drawable_generate_mipmaps texture_drawable_get_default_material viewport_set_anisotropic_filtering_level`,
    Resource: `DEEP_DUPLICATE_ALL DEEP_DUPLICATE_INTERNAL DEEP_DUPLICATE_NONE DeepDuplicateMode copy_from_resource
    duplicate_deep get_id_for_path is_built_in reset_state set_id_for_path set_path_cache`,
    ResourceLoader: `get_cached_ref list_directory`,
    SceneTree: `change_scene_to_node is_accessibility_enabled is_accessibility_supported scene_changed`,
    Script: `get_rpc_config has_script_method`,
    Shader: `MODE_TEXTURE_BLIT inspect_native_shader_code`,
    Signal: `has_connections`,
    String: `is_valid_ascii_identifier is_valid_unicode_identifier remove_char remove_chars replace_char replace_chars
    to_kebab_case to_multibyte_char_buffer uri_file_decode`,
    StringName: `is_valid_ascii_identifier is_valid_unicode_identifier remove_char remove_chars replace_char replace_chars
    to_kebab_case to_multibyte_char_buffer uri_file_decode`,
    SubViewport: `get_view_count set_view_count view_count`,
    Texture2D: `get_format get_mipmap_count has_mipmaps`,
    Thread: `is_main_thread`,
    Timer: `ignore_time_scale is_ignoring_time_scale set_ignore_time_scale`,
    Vector2: `Axis`,
    Vector2i: `Axis`,
    Vector3: `Axis`,
    Vector3i: `Axis`,
    Vector4: `Axis`,
    Viewport: `ANISOTROPY_16X ANISOTROPY_2X ANISOTROPY_4X ANISOTROPY_8X ANISOTROPY_DISABLED ANISOTROPY_MAX AnisotropicFiltering
    DEBUG_DRAW_AREA_LIGHT_ATLAS DEBUG_DRAW_CLUSTER_AREA_LIGHTS DEFAULT_CANVAS_ITEM_TEXTURE_FILTER_PARENT_NODE
    DEFAULT_CANVAS_ITEM_TEXTURE_REPEAT_PARENT_NODE SCALING_3D_MODE_METALFX_SPATIAL SCALING_3D_MODE_METALFX_TEMPORAL
    SCALING_3D_MODE_NEAREST SCREEN_SPACE_AA_SMAA anisotropic_filtering_level get_anisotropic_filtering_level
    get_audio_listener_2d get_audio_listener_3d get_drag_threshold get_oversampling get_oversampling_override
    get_stretch_transform gui_cancel_drag gui_drag_threshold gui_get_drag_description gui_set_drag_description
    is_using_oversampling notify_mouse_entered notify_mouse_exited oversampling oversampling_override
    set_anisotropic_filtering_level set_drag_threshold set_oversampling_override set_use_oversampling`,
    Window: `FLAG_EXCLUDE_FROM_CAPTURE FLAG_MAXIMIZE_DISABLED FLAG_MINIMIZE_DISABLED FLAG_POPUP_WM_HINT FLAG_SHARP_CORNERS
    LAYOUT_DIRECTION_APPLICATION_LOCALE LAYOUT_DIRECTION_MAX LAYOUT_DIRECTION_SYSTEM_LOCALE
    accessibility_description accessibility_name exclude_from_capture get_accessibility_description
    get_accessibility_name get_focused_window get_nonclient_area get_output_max_linear_value hdr_output_requested
    is_hdr_output_requested maximize_disabled minimize_disabled nonclient_area nonclient_window_input
    output_max_linear_value_changed popup_wm_hint set_accessibility_description set_accessibility_name
    set_hdr_output_requested set_nonclient_area set_taskbar_progress_state set_taskbar_progress_value sharp_corners
    start_drag start_resize title_changed`,
    WorkerThreadPool: `get_caller_group_id get_caller_task_id`,
  },
  except: {"ImageTexture":"get_format"},
};

// ---------------------------------------------------------------------------------------------------------------
// The checks

const POST43_OWN = Object.fromEntries(Object.entries(TABLES_43.own).map(([k, v]) => [k, new Set(v.split(/\s+/).filter(Boolean))]));
const POST43_EXCEPT = Object.fromEntries(Object.entries(TABLES_43.except).map(([k, v]) => [k, new Set(v.split(/\s+/).filter(Boolean))]));
const CHECKED_43 = new Set(TABLES_43.classes.split(/\s+/).filter(Boolean));
const POST43_ANY = new Set(Object.values(POST43_OWN).flatMap((s) => [...s]));
// Global enums are types too (func save() -> Error).
const GLOBAL_ENUMS = new Set(["Variant", "Error", "Side", "Corner", "Orientation", "HorizontalAlignment", "VerticalAlignment", "InlineAlignment", "EulerOrder", "Key", "KeyModifierMask", "KeyLocation", "MouseButton", "MouseButtonMask", "JoyButton", "JoyAxis", "MIDIMessage", "PropertyHint", "PropertyUsageFlags", "MethodFlags", "Variant.Type", "Variant.Operator", "ClockDirection"]);

/** The class in 4.7 that brought `name` to `cls` after 4.3, or null. */
export function addedAfter43(cls, name) {
  if (POST43_EXCEPT[cls]?.has(name)) return null;
  for (let c = cls; c; c = TABLES_43.inherits[c]) if (POST43_OWN[c]?.has(name)) return c;
  return null;
}

/** Without the 4.7 data: the class names and the hierarchy from the tables, no members (static uses only). */
export function liteApi() {
  return { classes: new Map([...CHECKED_43].map((c) => [c, { name: c, inherits: TABLES_43.inherits[c] ?? null }])), settings: null, version: null };
}

const apiFile = findApi();
const API = apiFile ? loadApi(apiFile) : null;
const SCAN_API = API ?? liteApi();
const scans = gdFiles().map((file) => ({ file, rel: relative(ROOT, file), text: readFileSync(file, "utf8"), ...scanUses(SCAN_API, file) }));
const kitClassNames = new Map(); // class_name -> file
for (const s of scans) {
  const m = /^class_name\s+(\w+)/m.exec(s.text);
  if (m) kitClassNames.set(m[1], s.rel);
}

test("the scan sees the kit (sanity)", () => {
  const all = scans.flatMap((s) => s.uses);
  assert.ok(scans.length >= 9, `${scans.length} scripts`);
  const has = (cls, name) => all.some((u) => u.cls === cls && u.name === name);
  for (const [cls, name] of [["RenderingServer", "get_video_adapter_name"], ["DisplayServer", "window_set_vsync_mode"], ["Engine", "max_fps"], ["ResourceLoader", "load_threaded_request"], ["WorkerThreadPool", "add_task"], ["ClassDB", "class_has_integer_constant"], ["Image", "FORMAT_DXT1"]]) assert.ok(has(cls, name), `${cls}.${name} is seen`);
  if (API) for (const [cls, name] of [["Viewport", "scaling_3d_mode"], ["MeshInstance3D", "get_active_material"], ["FileAccess", "get_32"], ["Basis", "get_scale"], ["SceneTree", "current_scene"]]) assert.ok(has(cls, name), `${cls}.${name} is seen on a typed value`);
});

test("every engine class, member, constant and project setting the kit names exists in Godot 4.7", { skip: API ? false : "no Godot 4.7 API data (set GO_GODOT_API to godotwright's data/godot-api.json.gz)" }, () => {
  const bad = [];
  for (const s of scans) {
    for (const u of s.uses) if (!u.found) bad.push(`${u.at}: ${u.cls}.${u.name}`);
    for (const t of s.types) if (!API.classes.has(t.name) && !GLOBAL_ENUMS.has(t.name) && !kitClassNames.has(t.name)) bad.push(`${t.at}: type ${t.name}`);
    for (const path of s.settings) if (!API.settings.has(path)) bad.push(`${s.rel}: project setting ${path}`);
  }
  assert.deepEqual(bad, [], `not in Godot ${API.version}`);
});

test("nothing the kit names directly is newer than Godot 4.3", () => {
  const newer = [];
  const unchecked = new Set();
  for (const s of scans) {
    for (const u of s.uses) {
      if (!CHECKED_43.has(u.cls)) unchecked.add(u.cls);
      const by = addedAfter43(u.cls, u.name);
      if (by) newer.push(`${u.at}: ${u.cls}.${u.name} (${by}, after 4.3)`);
    }
    for (const t of s.types) if (!CHECKED_43.has(t.name) && !GLOBAL_ENUMS.has(t.name) && !kitClassNames.has(t.name)) unchecked.add(t.name);
    for (const path of s.settings) if (addedAfter43("ProjectSettings", path)) newer.push(`${s.rel}: project setting ${path} (after 4.3)`);
  }
  assert.deepEqual(newer, [], "use these through a guard (has_method + call, ClassDB.class_has_*, `in` + set/get), or not at all");
  assert.deepEqual([...unchecked].sort(), [], "classes that the 4.3 tables of this test do not cover: regenerate them (GO_API43_DIR, see the end of this file)");
});

test("names newer than Godot 4.3 that the kit reaches by string are behind a guard", () => {
  const bad = [];
  for (const s of scans) {
    const lines = s.text.split("\n");
    lines.forEach((line, i) => {
      const at = `${s.rel}:${i + 1}`;
      for (const m of line.matchAll(/\.(call|callv|call_deferred)\(\s*&?"([^"]+)"/g)) {
        if (POST43_ANY.has(m[2]) && !new RegExp(`has_method\\(\\s*&?"${m[2]}"`).test(s.text)) bad.push(`${at}: ${m[1]}("${m[2]}") without has_method("${m[2]}")`);
      }
      for (const m of line.matchAll(/\.(set|get)\(\s*&?"([^"]+)"/g)) {
        if (POST43_ANY.has(m[2]) && !new RegExp(`&?"${m[2]}"\\s+in\\s|has_method\\(\\s*&?"${m[2]}"`).test(s.text)) bad.push(`${at}: ${m[1]}("${m[2]}") without "${m[2]}" in ...`);
      }
      for (const m of line.matchAll(/class_get_integer_constant\(\s*&?"(\w+)"\s*,\s*&?"(\w+)"/g)) {
        if (addedAfter43(m[1], m[2]) && !new RegExp(`class_has_integer_constant\\(\\s*&?"${m[1]}"\\s*,\\s*&?"${m[2]}"`).test(s.text)) bad.push(`${at}: ${m[1]}.${m[2]} without class_has_integer_constant`);
      }
    });
  }
  assert.deepEqual(bad, []);
});

test("RenderingServer.get_current_rendering_method() (Godot 4.4+) is never called directly", () => {
  const direct = [];
  for (const s of scans) for (const l of s.lines) if (/\bget_current_rendering_method\s*\(/.test(l.code)) direct.push(`${s.rel}:${l.index + 1}`);
  assert.deepEqual(direct, [], "on 4.3 the script would not compile: use RenderingServer.call() behind has_method()");
  // And every script that needs the renderer has its own fallback.
  for (const f of ["addons/gameoptimizer/go_quality.gd", "addons/gameoptimizer/go_probe.gd", "tools/go_census.gd"]) {
    const text = readFileSync(join(RUNTIME, f), "utf8");
    assert.match(text, /has_method\(&"get_current_rendering_method"\)/, f);
    assert.match(text, /rendering\/renderer\/rendering_method/, f);
  }
});

test("no GDScript syntax newer than Godot 4.3", () => {
  const bad = [];
  for (const s of scans) {
    for (const l of s.lines) {
      const at = `${s.rel}:${l.index + 1}`;
      if (/\bDictionary\s*\[/.test(l.code)) bad.push(`${at}: typed Dictionary (4.4)`);
      if (/@abstract\b/.test(l.code)) bad.push(`${at}: @abstract (4.5)`);
      if (/@export_tool_button\b/.test(l.code)) bad.push(`${at}: @export_tool_button (4.4)`);
      if (/@warning_ignore_(start|restore)\b/.test(l.code)) bad.push(`${at}: @warning_ignore_start/restore (4.4)`);
      if (/\bfunc\b[^(]*\([^)]*\.\.\.\s*\w/.test(l.code)) bad.push(`${at}: variadic function (4.5)`);
    }
  }
  assert.deepEqual(bad, []);
});

test("the kit's scripts do not name each other by class_name (no global class cache needed)", () => {
  assert.ok(kitClassNames.has("GOLod") && kitClassNames.has("GOStreamer") && kitClassNames.has("GOPrewarm"));
  const bad = [];
  for (const s of scans) {
    for (const l of s.lines) {
      for (const [name, file] of kitClassNames) {
        if (file === s.rel) continue;
        if (new RegExp(`(?<![\\w"])${name}(?![\\w"])`).test(l.code)) bad.push(`${s.rel}:${l.index + 1}: ${name} (class_name of ${file})`);
      }
    }
  }
  assert.deepEqual(bad, [], "load the other script by path: const _X := preload(\"x.gd\")");
});

test("the probe holds vsync and the fps cap off through a quality tier", () => {
  const probe = readFileSync(join(RUNTIME, "addons/gameoptimizer/go_probe.gd"), "utf8");
  assert.match(probe, /set_override", "vsync", "off"\)/);
  assert.match(probe, /set_override", "max_fps", 0\)/);
  const tier = probe.indexOf('quality.call(&"apply_tier", _tier)');
  assert.ok(tier > 0 && probe.indexOf("_hold_uncapped()", tier) > tier, "the override is set again after --go-tier");
});

test("fix install: the prewarm usage adds the node to the tree before run(), and asks for a re-import", async () => {
  const { call } = await import("./helpers.mjs");
  const dir = mkdtempSync(join(tmpdir(), "go-install-"));
  try {
    writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="t"\n');
    const r = call("optimizer_fix", { project: dir, fix: "install", dry_run: true });
    const usage = r.result.usage.prewarm;
    const made = usage.indexOf("GOPrewarm.new()");
    const added = usage.indexOf("add_child(");
    const ran = usage.indexOf(".run(");
    assert.ok(made >= 0 && added > made && ran > added, usage);
    assert.match(usage, /queue_free\(\)/, "the node does not stay behind");
    assert.equal(r.result.reimport, true);
    assert.match(r.result.next, /import/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("census: a scene path is passed as res:// (absolute, relative or res://), and one outside the project is refused", { skip: process.platform === "win32" ? "uses a shell script as a stand-in for Godot" : false }, async () => {
  const { census } = await import("../src/census.mjs");
  const dir = mkdtempSync(join(tmpdir(), "go-census-"));
  try {
    const project = join(dir, "game");
    for (const d of [".godot/imported", "world"]) mkdirSync(join(project, d), { recursive: true });
    writeFileSync(join(project, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="t"\n');
    writeFileSync(join(project, "world", "world.tscn"), '[gd_scene format=3]\n\n[node name="W" type="Node3D"]\n');
    const log = join(dir, "args.log");
    const fake = join(dir, "godot");
    writeFileSync(fake, `#!/bin/sh\nfor a in "$@"; do echo "$a" >> "${log}"; case "$a" in --go-census=*) printf '{"version":1,"nodes":1}' > "\${a#--go-census=}";; esac; done\n`);
    chmodSync(fake, 0o755);
    const sceneArg = () => readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("--go-scene=")).pop();
    for (const scene of [join(project, "world", "world.tscn"), "world/world.tscn", "res://world/world.tscn"]) {
      rmSync(log, { force: true });
      await census({ project, scene, godot: fake, headless: true, seconds: 0, frames: 1 });
      assert.equal(sceneArg(), "--go-scene=res://world/world.tscn", scene);
    }
    await assert.rejects(census({ project, scene: join(dir, "elsewhere.tscn"), godot: fake, headless: true }), /Scene not found/);
    await assert.rejects(census({ project, scene: "world/missing.tscn", godot: fake, headless: true }), /Scene not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("census findings: a texture whose format the census could not tell is no evidence of an uncompressed one", async () => {
  const { analyzeCensus } = await import("../src/census.mjs");
  const tex = (path, format, compressed) => ({ path, class: "CompressedTexture2D", size: [2048, 2048], format, compressed, mb: 16, bytes: 16 << 20 });
  const report = { textures: { count: 3, mb: 48, uncompressed_large: 1, uncompressed_large_mb: 64, made_at_run_time: 0, made_at_run_time_mb: 0, format_unknown: 2, largest: [tex("res://a.png", -1, false), tex("res://b.png", -1, false), tex("res://c.png", 5, false)] } };
  const f = analyzeCensus(report).find((x) => x.id === "live/uncompressed-textures");
  assert.ok(f);
  assert.deepEqual(f.evidence.map((e) => e.texture), ["res://c.png"]);
  // Only unknown formats: nothing is counted, nothing is reported.
  const unknown = { textures: { ...report.textures, uncompressed_large: 0, uncompressed_large_mb: 0, largest: report.textures.largest.slice(0, 2) } };
  assert.ok(!analyzeCensus(unknown).some((x) => x.id === "live/uncompressed-textures"));
});

test("regenerate the Godot 4.3 tables of this file", { skip: process.env.GO_API43_DIR && API ? false : "set GO_API43_DIR to a folder of 4.3-stable doc/classes/*.xml and have the 4.7 API data" }, () => {
  const used = new Set(CHECKED_43);
  for (const s of scans) {
    for (const u of s.uses) used.add(u.cls);
    for (const t of s.types) if (API.classes.has(t.name)) used.add(t.name);
  }
  used.delete("Variant");
  const t = makeTables(API, process.env.GO_API43_DIR, used);
  assert.deepEqual(t.missing, [], "classes that 4.3 does not have");
  const wrap = (text) => text.match(/.{1,112}(\s|$)/g).map((l) => l.trim()).join("\n    ");
  const out = ["const TABLES_43 = {", `  classes: \`${wrap(t.classes.join(" "))}\`,`, `  inherits: ${JSON.stringify(t.inherits)},`, "  own: {"];
  for (const [k, v] of Object.entries(t.own)) out.push(`    ${/^\w+$/.test(k) ? k : JSON.stringify(k)}: \`${wrap(v)}\`,`);
  out.push("  },", `  except: ${JSON.stringify(t.except)},`, "};");
  console.log(out.join("\n"));
});
