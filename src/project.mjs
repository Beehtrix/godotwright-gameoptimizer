// A Godot project on disk: its files, settings and import files.
import { readFileSync, readdirSync, existsSync, statSync, realpathSync } from "node:fs";
import { join, resolve, relative, dirname, extname, isAbsolute, posix } from "node:path";
import { parseSections, writeSections, makeSection } from "./godot/tscn.mjs";
import { parseVariant } from "./godot/variant.mjs";

export class OptimizerError extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}

export function findProjectRoot(start = ".") {
  let dir = resolve(start);
  if (existsSync(dir) && statSync(dir).isFile()) dir = dirname(dir);
  for (;;) {
    if (existsSync(join(dir, "project.godot"))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new OptimizerError(`No project.godot found in ${resolve(start)} or above it.`, "Pass the folder that holds project.godot as `project`.");
}

// Folders that are not part of the game whatever their name: Godot's import cache and tools' folders. Hidden names
// (a leading dot) are skipped anyway, as Godot's file system scan does.
const SKIP_DIRS = new Set([".godot", ".git", ".import", "node_modules", ".gameoptimizer"]);
/** project.godot's config_version from Godot 4.0 on (ProjectSettings::CONFIG_VERSION); Godot 3.x writes 4. */
const GODOT4_CONFIG_VERSION = 5;

export class Project {
  /**
   * @param root the project folder or any path inside it
   * @param options.allowGodot3 open a Godot 3 project anyway, for what does not read it as Godot 4 (undoing a fix
   *   that an older release wrote into one); everything else is refused
   */
  constructor(root, { allowGodot3 = false } = {}) {
    this.root = findProjectRoot(root);
    this.settingsText = readFileSync(join(this.root, "project.godot"), "utf8");
    this.settingsSections = parseSections(this.settingsText, { ini: true });
    const version = this.settingsSections.find((s) => s.tag === "")?.get("config_version");
    this.configVersion = typeof version === "number" ? version : null;
    // A Godot 3 project has other node types, Transform() values and setting paths: reading it as Godot 4 finds
    // nothing and reports a clean bill of health, and a fix would write Godot 4 settings into it.
    if (this.configVersion !== null && this.configVersion < GODOT4_CONFIG_VERSION && !allowGodot3) {
      throw new OptimizerError(
        `${this.root} is a Godot 3 project (config_version=${this.configVersion} in project.godot): the optimizer reads Godot 4 projects only. Nothing was read or written.`,
        "Convert it with Godot 4 first: open it in the Project Manager and choose Convert Full Project (back the project up before), then run this again."
      );
    }
    this.files = []; // res-relative paths with forward slashes
    this.byExt = new Map();
    this._text = new Map();
    this._import = new Map();
    // With application/config/use_hidden_project_data_directory off, Godot keeps its data in godot/, not .godot/.
    this._dataDir = this.setting("application/config/use_hidden_project_data_directory") === false ? "godot" : ".godot";
    this._walking = new Set(); // real paths of the folders being walked: a symbolic link loop stops there
    this.walk(this.root, "");
  }
  /**
   * The project's files as Godot's editor scans them: hidden entries (a name that starts with a dot), folders with a
   * .gdignore, nested projects and the data folder are left out. Symbolic links are followed, as Godot does (it stats
   * them); a link back into a folder that is being walked (a loop) is not.
   */
  walk(abs, rel) {
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    if (rel && entries.some((e) => e.name === ".gdignore")) return;
    if (rel && entries.some((e) => e.name === "project.godot")) return; // a nested project is another project
    let real;
    try {
      real = realpathSync(abs);
    } catch {
      return;
    }
    if (this._walking.has(real)) return;
    this._walking.add(real);
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      let dir = e.isDirectory();
      let file = e.isFile();
      if (e.isSymbolicLink()) {
        try {
          const st = statSync(join(abs, e.name));
          dir = st.isDirectory();
          file = st.isFile();
        } catch {
          continue; // a dangling link
        }
      }
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (dir) {
        if (!SKIP_DIRS.has(e.name) && !(rel === "" && e.name === this._dataDir)) this.walk(join(abs, e.name), p);
      } else if (file) {
        this.files.push(p);
        const ext = extname(e.name).toLowerCase();
        if (!this.byExt.has(ext)) this.byExt.set(ext, []);
        this.byExt.get(ext).push(p);
      }
    }
    this._walking.delete(real);
  }
  ext(...exts) {
    return exts.flatMap((e) => this.byExt.get(e) ?? []);
  }
  abs(resPath) {
    return join(this.root, resPath.replace(/^res:\/\//, ""));
  }
  rel(absOrRes) {
    if (absOrRes.startsWith("res://")) return absOrRes.slice(6);
    if (isAbsolute(absOrRes)) return relative(this.root, absOrRes).replace(/\\/g, "/");
    return absOrRes.replace(/\\/g, "/").replace(/^\.\//, "");
  }
  /**
   * The project-relative path of a file inside the project, as rel() writes it. A path outside the project root
   * (../, an absolute path elsewhere, res://../) or the root itself is an OptimizerError that names the path.
   */
  relInside(absOrRes) {
    const rel = this.rel(String(absOrRes ?? ""));
    const back = relative(this.root, resolve(this.root, rel));
    if (!back || back === ".." || back.startsWith("../") || back.startsWith("..\\") || isAbsolute(back)) {
      throw new OptimizerError(`"${absOrRes}" is outside the project ${this.root}: nothing was written.`, "Pass a file inside the project folder, as a res:// or project-relative path.");
    }
    return rel;
  }
  exists(resPath) {
    return existsSync(this.abs(resPath));
  }
  text(resPath) {
    const k = this.rel(resPath);
    if (!this._text.has(k)) {
      let t = null;
      try {
        t = readFileSync(this.abs(k), "utf8");
      } catch {
        /* missing */
      }
      this._text.set(k, t);
    }
    return this._text.get(k);
  }
  invalidate(resPath) {
    this._text.delete(this.rel(resPath));
    this._import.delete(this.rel(resPath));
  }
  /** A project setting by its full path, e.g. "rendering/scaling_3d/mode". Undefined when not set (engine default). */
  setting(path) {
    const slash = path.indexOf("/");
    const sec = this.settingsSections.find((s) => s.tag === path.slice(0, slash));
    return sec ? sec.get(path.slice(slash + 1)) : undefined;
  }
  /** The parsed .import file next to an asset: {importer, type, params: Map-like getter}. */
  importOf(resPath) {
    const k = this.rel(resPath);
    if (this._import.has(k)) return this._import.get(k);
    const t = this.text(k + ".import");
    let out = null;
    if (t !== null) {
      const sections = parseSections(t, { ini: true });
      const remap = sections.find((s) => s.tag === "remap");
      const params = sections.find((s) => s.tag === "params");
      out = { sections, importer: remap?.get("importer"), type: remap?.get("type"), param: (key) => params?.get(key), params };
    }
    this._import.set(k, out);
    return out;
  }
  get name() {
    return this.setting("application/config/name") ?? "";
  }
  get mainScene() {
    const m = this.setting("application/run/main_scene");
    if (typeof m !== "string") return null;
    if (m.startsWith("uid://")) return this.uidPath(m);
    return this.rel(m);
  }
  get renderer() {
    const m = this.setting("rendering/renderer/rendering_method");
    return typeof m === "string" ? m : "forward_plus";
  }
  get features() {
    const f = this.setting("application/config/features");
    return f && f.$ ? f.args.map(String) : [];
  }
  get engineVersion() {
    return this.features.find((f) => /^\d+\.\d+/.test(f)) ?? null;
  }
  /** uid:// → res path, from .uid files, .import files and resource headers (built lazily). */
  uidPath(uid) {
    if (!this._uids) {
      this._uids = new Map();
      for (const f of this.ext(".uid")) {
        const t = this.text(f);
        if (t) this._uids.set(t.trim(), f.slice(0, -4));
      }
      for (const f of this.ext(".import")) {
        const m = /^uid="(uid:\/\/[^"]+)"/m.exec(this.text(f) ?? "");
        if (m) this._uids.set(m[1], f.slice(0, -7));
      }
      for (const f of this.ext(".tscn", ".tres")) {
        const t = this.text(f);
        const m = t && /^\[gd_(?:scene|resource)[^\]]*uid="(uid:\/\/[^"]+)"/.exec(t);
        if (m) this._uids.set(m[1], f);
      }
    }
    return this._uids.get(uid) ?? null;
  }
  /**
   * Resolves an [ext_resource] header to a res-relative path, as Godot's loader does: a uid the project knows wins
   * over the path, and a path without a scheme is relative to the folder of the file that names it (`from`, its res
   * path). Returns the path even when no file is there (the caller reports it), or null when the header names none.
   */
  resolveExt(attrs, from) {
    if (typeof attrs.uid === "string") {
      const byUid = this.uidPath(attrs.uid);
      if (byUid && this.exists(byUid)) return byUid;
    }
    if (typeof attrs.path !== "string") return null;
    return this.resolvePath(attrs.path, from);
  }
  /** A path written in a resource file, res-relative: res:// as it is, a relative one from the folder of `from`. */
  resolvePath(path, from) {
    if (path.includes("://") || isAbsolute(path) || typeof from !== "string") return this.rel(path);
    const dir = posix.dirname(this.rel(from));
    return posix.normalize(posix.join(dir === "." ? "" : dir, path.replace(/\\/g, "/")));
  }
  /**
   * What the partition fix wrote, from its *.gostream.json manifests: `generated(f)` is true for a chunk or stand-in
   * scene (listed in a manifest, or in the folder that holds one), `sources` are the scenes that were cut into chunks
   * (their GOStreamer nodes load the rest).
   */
  streamedScenes() {
    const listed = new Set();
    const folders = [];
    const sources = new Set();
    for (const m of this.ext(".json").filter((f) => f.endsWith(".gostream.json"))) {
      const folder = m.includes("/") ? m.slice(0, m.lastIndexOf("/") + 1) : "";
      if (folder) folders.push(folder);
      try {
        const j = JSON.parse(this.text(m) ?? "");
        if (typeof j?.source_scene === "string") sources.add(this.rel(j.source_scene));
        for (const c of Array.isArray(j?.chunks) ? j.chunks : []) for (const k of ["scene", "lod_scene"]) if (typeof c?.[k] === "string") listed.add(this.rel(c[k]));
      } catch {
        /* not a manifest we can read: its folder still holds chunks */
      }
    }
    return { generated: (f) => listed.has(f) || folders.some((d) => f.startsWith(d)), sources };
  }
}

export { parseSections, writeSections, makeSection, parseVariant };
