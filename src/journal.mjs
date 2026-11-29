// Every fix goes through a transaction: the files it changes are backed up under .gameoptimizer/journal/, so one
// call undoes it. Dry runs go through the same code and write nothing.
//
// entry.json: {id, fix, time, changed, created, deleted, summary, hashes, import_params, dirs_created,
// kept_companions}. Added in 0.3.0: `hashes` (sha256 of what the fix wrote, per changed or created file),
// `import_params` (the same for the [params] of a written .import file: Godot rewrites the whole file when it
// re-imports, which is not an edit), `dirs_created` (folders the fix made, deepest first) and `kept_companions`
// (.uid and .import files next to created files that existed before the fix). An entry without them (written by
// 0.2.0) is undone as before: no check for later edits, no folders or companion files removed.
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, copyFileSync, unlinkSync, rmdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, resolve } from "node:path";
import { parseSections } from "./godot/tscn.mjs";
import { parseVariant } from "./godot/variant.mjs";
import { OptimizerError } from "./project.mjs";

const DIR = ".gameoptimizer";

/** The `force` input of optimizer_undo; pass it on as undo(project, id, { force }). */
export const UNDO_FORCE_PROP = {
  type: "boolean",
  description: "Undo even when files the fix wrote were changed since (by you, the editor or another tool): those changes are overwritten, and files the fix created are deleted with them. Default false: the undo is refused and lists the files.",
};

const sha256 = (content) => createHash("sha256").update(content).digest("hex");

function current(abs) {
  try {
    return readFileSync(abs);
  } catch {
    return null;
  }
}

/** The import settings of an .import file, independent of how the file is laid out: sorted key=value of [params]. */
function paramsHash(content) {
  const params = parseSections(String(content), { ini: true }).find((x) => x.tag === "params");
  if (!params) return null;
  const rows = params.props.map((p) => `${p.key}=${JSON.stringify(parseVariant(p.raw))}`).sort();
  return sha256(rows.join("\n"));
}

// Files Godot makes next to a file: its UID (4.4+, scripts and shaders) and its import settings. Godot deletes them
// with the file (EditorFileSystem::_delete_internal_files), so undo does the same for files a fix created.
const COMPANIONS = [".uid", ".import"];

export class Transaction {
  constructor(project, fix, { dryRun = false } = {}) {
    this.project = project;
    this.fix = fix;
    this.dryRun = dryRun;
    this.writes = new Map(); // res path → content (string or Buffer)
    this.deletes = new Set();
    this.notes = [];
  }
  /** Paths outside the project root are an OptimizerError: no fix writes, deletes or backs up anything there. */
  write(resPath, content) {
    this.writes.set(this.project.relInside(resPath), content);
  }
  delete(resPath) {
    this.deletes.add(this.project.relInside(resPath));
  }
  get size() {
    return this.writes.size + this.deletes.size;
  }
  commit(summary = {}) {
    const changed = [];
    const created = [];
    for (const p of this.writes.keys()) (this.project.exists(p) ? changed : created).push(p);
    const result = { fix: this.fix, dry_run: this.dryRun, changed, created, deleted: [...this.deletes].filter((p) => this.project.exists(p)), ...summary };
    if (this.dryRun || this.size === 0) return result;
    const root = join(this.project.root, DIR);
    mkdirSync(join(root, "journal"), { recursive: true });
    if (!existsSync(join(root, ".gdignore"))) writeFileSync(join(root, ".gdignore"), "");
    const ids = readdirSync(join(root, "journal")).map((n) => parseInt(n, 10)).filter(Number.isFinite);
    const id = (ids.length ? Math.max(...ids) : 0) + 1;
    const name = `${String(id).padStart(4, "0")}-${this.fix}`;
    const dir = join(root, "journal", name);
    mkdirSync(join(dir, "files"), { recursive: true });
    const backup = (p) => {
      const dst = join(dir, "files", p);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(this.project.abs(p), dst);
    };
    for (const p of [...changed, ...result.deleted]) backup(p);
    // Folders the writes will create, so undo can take them away again (deepest first).
    const dirs = new Set();
    for (const p of created) {
      for (let d = dirname(p); d !== "." && d !== "" && !dirs.has(d) && !existsSync(this.project.abs(d)); d = dirname(d)) dirs.add(d);
    }
    const dirsCreated = [...dirs].sort((a, b) => b.split("/").length - a.split("/").length || (a < b ? 1 : -1));
    const hashes = {};
    const importParams = {};
    for (const [p, content] of this.writes) {
      hashes[p] = sha256(content);
      if (p.endsWith(".import")) importParams[p] = paramsHash(content);
    }
    const kept = created.flatMap((p) => COMPANIONS.map((c) => p + c)).filter((c) => !this.writes.has(c) && this.project.exists(c));
    writeFileSync(join(dir, "entry.json"), JSON.stringify({ id, fix: this.fix, time: new Date().toISOString(), changed, created, deleted: result.deleted, summary, hashes, import_params: importParams, dirs_created: dirsCreated, kept_companions: kept }, null, 1));
    for (const [p, content] of this.writes) {
      const abs = this.project.abs(p);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      this.project.invalidate(p);
    }
    for (const p of result.deleted) unlinkSync(this.project.abs(p));
    result.journal = id;
    result.undo = `gameoptimizer undo ${id}`;
    return result;
  }
}

export function journalEntries(project) {
  const dir = join(project.root, DIR, "journal");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((n) => {
      try {
        return { dir: join(dir, n), ...JSON.parse(readFileSync(join(dir, n, "entry.json"), "utf8")) };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const list = (paths, max = 8) => (paths.length > max ? `${paths.slice(0, max).join(", ")} and ${paths.length - max} more` : paths.join(", "));
const label = (e) => `${e.id} (${e.fix})`;

/** Files of later entries that refer to a file this entry created, by its res:// path: [{entry, file, uses}]. */
function laterUses(project, entry, later) {
  if (!entry.created.length) return [];
  const needles = entry.created.map((p) => ({ p, s: `res://${p}` }));
  const out = [];
  for (const e of later) {
    for (const f of [...e.changed, ...e.created]) {
      let buf;
      try {
        buf = readFileSync(project.abs(f));
      } catch {
        continue;
      }
      const uses = needles.filter((n) => buf.includes(n.s)).map((n) => n.p);
      if (uses.length) out.push({ entry: e, file: f, uses });
    }
  }
  return out;
}

/**
 * Undoes one journal entry (the last one by default). Refused, with the reason, when a later entry touched the same
 * files or uses a file this entry created, when the entry names a path outside the project, and (unless `force`)
 * when a file the fix wrote was changed after it, so undo would overwrite or delete that work.
 */
export function undo(project, id, { force = false } = {}) {
  if (id === null) id = undefined;
  // An id that is not a journal entry is an error, never "the last fix" (#22): the CLI exits 2, MCP sets isError.
  if (id !== undefined && (!Number.isSafeInteger(id) || id < 1)) {
    throw new OptimizerError(`Invalid undo ID "${id}". Expected a positive integer.`);
  }
  const entries = journalEntries(project).filter((e) => !e.undone);
  if (entries.length === 0) {
    if (id !== undefined) throw new OptimizerError(`No journal entry ${id}.`);
    return { undone: null, message: "Nothing to undo." };
  }
  const entry = id === undefined ? entries[entries.length - 1] : entries.find((e) => e.id === id);
  if (!entry) throw new OptimizerError(`No journal entry ${id}. Entries: ${entries.map(label).join(", ")}`);
  const all = [...entry.changed, ...entry.created, ...entry.deleted];
  const outside = all.filter((p) => {
    try {
      project.relInside(p);
      return false;
    } catch {
      return true;
    }
  });
  if (outside.length) {
    const backups = outside.filter((p) => !entry.created.includes(p)).map((p) => ({ file: resolve(project.root, p), backup: resolve(entry.dir, "files", p) }));
    return { undone: null, outside, backups, message: `Entry ${label(entry)} names files outside the project (${list(outside)}). Undo does not write outside the project: copy each backup back by hand (backups lists where they are), then delete ${entry.dir}.` };
  }
  const touched = new Set(all);
  const laterAll = entries.filter((e) => e.id > entry.id);
  const later = laterAll.filter((e) => [...e.changed, ...e.created, ...e.deleted].some((p) => touched.has(p)));
  if (later.length) return { undone: null, message: `Entries ${later.map(label).join(", ")} changed the same files after entry ${entry.id}. Undo those first.` };
  const uses = laterUses(project, entry, laterAll);
  if (uses.length) {
    const by = [...new Set(uses.map((u) => u.entry))];
    const what = uses.slice(0, 4).map((u) => `${u.file} uses ${list(u.uses, 3)}`).join("; ");
    return { undone: null, used_by: by.map((e) => e.id), message: `Entr${by.length > 1 ? "ies" : "y"} ${by.map(label).join(", ")} use${by.length > 1 ? "" : "s"} files entry ${label(entry)} created (${what}). Undo ${by.length > 1 ? "those" : "it"} first.` };
  }
  // Files the fix wrote that changed since: undo would overwrite (changed) or delete (created) that work.
  const changedSince = [];
  if (entry.hashes) {
    for (const p of [...entry.changed, ...entry.created]) {
      if (!entry.hashes[p]) continue;
      const now = current(project.abs(p));
      // A created file that is gone loses nothing; a changed file that is gone would be brought back.
      if (now === null ? entry.created.includes(p) : sha256(now) === entry.hashes[p]) continue;
      // Godot rewrote an .import file on re-import with the settings the fix wrote: not an edit.
      if (now !== null && entry.import_params?.[p] && paramsHash(now) === entry.import_params[p]) continue;
      changedSince.push(p);
    }
  }
  if (changedSince.length && !force) {
    return {
      undone: null,
      changed_since: changedSince,
      message: `${changedSince.length === 1 ? "A file" : `${changedSince.length} files`} that entry ${label(entry)} wrote changed after it: ${list(changedSince)}. Undo would overwrite ${changedSince.length === 1 ? "that change" : "those changes"} (and delete what the fix created). Keep a copy and pass force: true to undo anyway, or leave the entry.`,
    };
  }
  for (const p of [...entry.changed, ...entry.deleted]) {
    const abs = project.abs(p);
    mkdirSync(dirname(abs), { recursive: true });
    copyFileSync(join(entry.dir, "files", p), abs);
    project.invalidate?.(p);
  }
  const companions = [];
  for (const p of entry.created) {
    try {
      unlinkSync(project.abs(p));
    } catch {
      /* already gone */
    }
    project.invalidate?.(p);
    if (!Array.isArray(entry.kept_companions)) continue;
    for (const c of COMPANIONS.map((x) => p + x)) {
      if (entry.kept_companions.includes(c) || entry.created.includes(c) || !project.exists(c)) continue;
      try {
        unlinkSync(project.abs(c));
        companions.push(c);
      } catch {
        /* not ours to remove */
      }
    }
  }
  // Folders the fix made, deepest first, when nothing else was put in them since.
  const dirsRemoved = [];
  for (const d of entry.dirs_created ?? []) {
    try {
      const abs = project.abs(project.relInside(d));
      if (readdirSync(abs).length === 0) {
        rmdirSync(abs);
        dirsRemoved.push(d);
      }
    } catch {
      /* gone already, not empty, or not ours */
    }
  }
  rmSync(entry.dir, { recursive: true, force: true });
  return { undone: entry.id, fix: entry.fix, restored: [...entry.changed, ...entry.deleted], removed: [...entry.created, ...companions], ...(dirsRemoved.length ? { folders_removed: dirsRemoved } : {}), ...(changedSince.length ? { overwritten: changedSince } : {}) };
}
