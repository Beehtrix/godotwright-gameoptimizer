// Lossless reader and writer for Godot text resources (.tscn, .tres) and for the ini-like files that share the
// layout (project.godot, .import, export_presets.cfg). A file is a list of sections; a section is a header line and
// properties. Untouched sections are written back byte for byte; an edited section is patched in its own text (the
// changed values replaced, removed lines dropped, new properties added after the last one), so its comments, blank
// lines, multi-line values and line endings stay as they were. A CRLF file stays CRLF.
import { parseVariant } from "./variant.mjs";

export class Section {
  constructor(tag, attrs, headerRaw) {
    this.tag = tag; // "gd_scene", "ext_resource", "sub_resource", "node", "connection", "resource", "" (preamble)
    this.attrs = attrs; // parsed header attributes
    this.headerRaw = headerRaw; // the header line as written, without its line ending
    this.props = []; // {key, raw} in order; raw is the text after "= ", with \n line endings inside multi-line values
    this.dirty = false;
    this.raw = null; // original text of the whole section (null for a section made in code)
    this.eol = "\n"; // line ending of the file the section was read from
    this._orig = []; // parsed sections: where each original property sits in raw
    this._cache = new Map();
  }
  has(key) {
    return this.props.some((p) => p.key === key);
  }
  rawOf(key) {
    const p = this.props.find((x) => x.key === key);
    return p ? p.raw : undefined;
  }
  get(key) {
    if (this._cache.has(key)) return this._cache.get(key);
    const raw = this.rawOf(key);
    const v = raw === undefined ? undefined : parseVariant(raw);
    this._cache.set(key, v);
    return v;
  }
  set(key, raw) {
    this._cache.delete(key);
    this.dirty = true;
    const p = this.props.find((x) => x.key === key);
    if (p) p.raw = raw;
    else this.props.push({ key, raw });
  }
  remove(key) {
    const before = this.props.length;
    this.props = this.props.filter((p) => p.key !== key);
    if (this.props.length !== before) {
      this.dirty = true;
      this._cache.delete(key);
    }
  }
  setAttr(name, value) {
    this.attrs[name] = value;
    this.dirty = true;
    this.headerDirty = true;
  }
  header() {
    if (!this.headerDirty && this.headerRaw !== null) return this.headerRaw;
    if (this.tag === "") return "";
    const parts = [this.tag];
    for (const [k, v] of Object.entries(this.attrs)) parts.push(`${k}=${attrText(v)}`);
    return "[" + parts.join(" ") + "]";
  }
  /** The section as text, with `eol` line endings for what is generated (default: the ending of its own file). */
  toString(eol = this.eol) {
    if (!this.dirty && this.raw !== null) return this.raw;
    if (this.raw !== null) return this.patched(eol);
    const kv = this.ini ? "=" : " = ";
    const lines = this.props.map((p) => `${p.key}${kv}${p.raw}\n`).join("");
    const h = this.header();
    // project.godot and .import files: a blank line after the header and one at the end, as Godot writes them.
    const out = this.ini ? (h ? `${h}\n\n` : "") + lines + (lines ? "\n" : "") : (h ? `${h}\n` : "") + lines;
    return eol === "\n" ? out : out.replace(/\r?\n/g, eol);
  }
  /** An edited section that was read from a file: its own text with only the edited lines changed. */
  patched(eol) {
    const raw = this.raw;
    const conv = (t) => (eol === "\n" ? t : t.replace(/\r?\n/g, eol));
    const edits = []; // [start, end, text, isInsert]
    if (this.headerDirty && this._head) edits.push([this._head.start, this._head.end, this.header(), false]);
    const alive = new Set(this.props);
    let insertAt = this._body ?? raw.length;
    for (const o of this._orig) {
      if (!alive.has(o.p)) edits.push([o.line, o.next, "", false]);
      else if (o.p.raw !== o.value) edits.push([o.vs, o.ve, conv(o.p.raw), false]);
      insertAt = o.next;
    }
    const orig = new Set(this._orig.map((o) => o.p));
    const added = this.props.filter((p) => !orig.has(p));
    if (added.length) {
      const kv = this.ini ? "=" : " = ";
      edits.push([insertAt, insertAt, added.map((p) => `${p.key}${kv}${conv(p.raw)}${eol}`).join(""), true]);
    }
    edits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let out = "";
    let pos = 0;
    for (const [start, end, text, insert] of edits) {
      out += raw.slice(pos, start);
      if (insert && out && !out.endsWith("\n")) out += eol;
      out += text;
      pos = Math.max(pos, end);
    }
    return out + raw.slice(pos);
  }
}

function attrText(v) {
  if (typeof v === "string") return JSON.stringify(v);
  if (v && v.$) return `${v.$}(${v.args.map((a) => JSON.stringify(a)).join(", ")})`;
  if (Array.isArray(v)) return "[" + v.map((a) => JSON.stringify(a)).join(", ") + "]";
  return String(v);
}

/** How many characters of `text` from `start` belong to one value (balanced brackets and strings). */
function valueEnd(text, start) {
  let depth = 0;
  let i = start;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      i++;
      while (i < n && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "\n" && depth <= 0) return i;
    i++;
  }
  return n;
}

function parseHeader(line) {
  // [tag key=value key2="str" key3=ExtResource("1") key4=["a", "b"]]
  const inner = line.slice(1, line.lastIndexOf("]"));
  const m = /^([A-Za-z_][\w./-]*)\s*/.exec(inner);
  if (!m) return { tag: inner.trim(), attrs: {} };
  const attrs = {};
  let i = m[0].length;
  while (i < inner.length) {
    const km = /^\s*([A-Za-z_][\w]*)=/.exec(inner.slice(i));
    if (!km) break;
    i += km[0].length;
    let j = i;
    let depth = 0;
    while (j < inner.length) {
      const c = inner[j];
      if (c === '"') {
        j++;
        while (j < inner.length && inner[j] !== '"') j += inner[j] === "\\" ? 2 : 1;
      } else if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth--;
      else if (c === " " && depth === 0) break;
      j++;
    }
    attrs[km[1]] = parseVariant(inner.slice(i, j));
    i = j;
  }
  return { tag: m[1], attrs };
}

export function parseSections(text, { ini = false } = {}) {
  // Line endings stay in the raw text (so untouched sections are written back as they were); values are read
  // with \n endings.
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const sections = [];
  let cur = new Section("", {}, null);
  cur.ini = ini;
  let curStart = 0;
  let i = 0;
  const n = text.length;
  const lineEnd = (at) => {
    const e = text.indexOf("\n", at);
    return e < 0 ? n : e;
  };
  const close = (end) => {
    cur.raw = text.slice(curStart, end);
    cur.eol = eol;
    for (const o of cur._orig) for (const k of ["line", "vs", "ve", "next"]) o[k] -= curStart;
    if (cur._head) {
      cur._head.start -= curStart;
      cur._head.end -= curStart;
    }
    if (cur._body !== undefined) cur._body -= curStart;
    if (cur.tag !== "" || cur.raw.length > 0) sections.push(cur);
  };
  while (i < n) {
    const eolAt = lineEnd(i);
    const line = text.slice(i, eolAt);
    const t = line.trimStart();
    if (t.startsWith("[") && (ini || /^\[[A-Za-z_]/.test(t)) && !/^\[[^\]]*$/.test(t)) {
      close(i);
      const { tag, attrs } = parseHeader(t);
      const lineText = line.replace(/\r$/, "");
      cur = new Section(tag, attrs, lineText);
      cur.ini = ini;
      curStart = i;
      cur._head = { start: i + (line.length - t.length), end: i + lineText.length };
      let body = Math.min(n, eolAt + 1);
      // New properties of an empty ini section go after the blank line Godot writes below the header.
      if (ini && body < n && text.slice(body, lineEnd(body)).trim() === "") body = Math.min(n, lineEnd(body) + 1);
      cur._body = body;
      i = eolAt + 1;
      continue;
    }
    const eq = /^([^\s=;#\[][^=]*?)\s*=\s*/.exec(line);
    if (eq) {
      const vs = i + eq[0].length;
      const end = valueEnd(text, vs);
      const value = text.slice(vs, end).trimEnd();
      const p = { key: eq[1], raw: value.replace(/\r\n/g, "\n") };
      cur.props.push(p);
      cur._orig.push({ p, value: p.raw, line: i, vs, ve: vs + value.length, next: Math.min(n, end + 1) });
      i = end + 1;
      continue;
    }
    if (t.trim() !== "") cur.hasComments = true;
    i = eolAt + 1;
  }
  close(n);
  sections.eol = eol;
  return sections;
}

/**
 * Writes sections back as one file. Untouched sections are their original bytes; an edited or new section is
 * separated from its neighbours by one blank line. Generated text uses the file's line ending.
 */
export function writeSections(sections, eol = sections.eol ?? sections.find((s) => s.raw !== null)?.eol ?? "\n") {
  const blank = eol + eol;
  let out = "";
  let prevDirty = false;
  let lastDirty = false;
  for (const s of sections) {
    const dirty = s.dirty || s.raw === null;
    if (out && (dirty || prevDirty) && !out.endsWith(blank) && !out.endsWith("\n\n")) out += out.endsWith("\n") ? eol : blank;
    out += s.toString(eol);
    prevDirty = dirty;
    lastDirty = dirty;
  }
  // A generated or edited last section ends in one line ending; an untouched one keeps what it had.
  return lastDirty ? out.replace(/(?:\r?\n)+$/, eol) : out;
}

/** A parsed scene or resource file with lookups. */
export class ResourceFile {
  constructor(text) {
    this.sections = parseSections(text);
    this.head = this.sections.find((s) => s.tag === "gd_scene" || s.tag === "gd_resource");
    this.isScene = this.head?.tag === "gd_scene";
    this.reindex();
  }
  reindex() {
    this.ext = new Map();
    this.sub = new Map();
    this.nodes = [];
    this.connections = [];
    for (const s of this.sections) {
      if (s.tag === "ext_resource") this.ext.set(String(s.attrs.id), s);
      else if (s.tag === "sub_resource") this.sub.set(String(s.attrs.id), s);
      else if (s.tag === "node") this.nodes.push(s);
      else if (s.tag === "connection") this.connections.push(s);
    }
  }
  toString() {
    return writeSections(this.sections);
  }
  /** Path of a node section as Godot writes it in `parent=`: "." for the root's children. */
  static nodePath(s) {
    if (s.attrs.parent === undefined) return ".";
    return s.attrs.parent === "." ? String(s.attrs.name) : `${s.attrs.parent}/${s.attrs.name}`;
  }
  newExtId(prefix = "go") {
    let k = 1;
    while (this.ext.has(`${prefix}_${k}`)) k++;
    return `${prefix}_${k}`;
  }
  newSubId(type) {
    let k = 1;
    while (this.sub.has(`${type}_go${k}`)) k++;
    return `${type}_go${k}`;
  }
  /** Adds a section before the first node (resources must come before nodes). */
  addResourceSection(section) {
    section.dirty = true;
    let at = this.sections.findIndex((s) => s.tag === "node" || s.tag === "resource");
    if (at < 0) at = this.sections.length;
    if (section.tag === "ext_resource") {
      const firstSub = this.sections.findIndex((s) => s.tag === "sub_resource");
      if (firstSub >= 0) at = firstSub;
    }
    this.sections.splice(at, 0, section);
    this.reindex();
    this.bumpLoadSteps();
  }
  bumpLoadSteps() {
    if (!this.head || this.head.attrs.load_steps === undefined) return;
    this.head.setAttr("load_steps", this.ext.size + this.sub.size + 1);
  }
}

export function makeSection(tag, attrs, props = {}) {
  const s = new Section(tag, attrs, null);
  s.dirty = true;
  s.headerDirty = true;
  for (const [k, v] of Object.entries(props)) s.props.push({ key: k, raw: v });
  return s;
}
