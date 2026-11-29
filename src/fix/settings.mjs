// Fixes that edit project.godot and .import files. Both are edited as sections (src/godot/tscn.mjs): what a fix
// does not set is written back byte for byte, comments, multi-line values and CRLF line endings included.
import { createHash } from "node:crypto";
import { parseSections, writeSections, makeSection } from "../godot/tscn.mjs";
import { writeVariant } from "../godot/variant.mjs";
import { recommendedSettings } from "../analyze/settings.mjs";
import { textureInventory, importedSize } from "../analyze/textures.mjs";
import { exportsDesktop } from "../analyze/targets.mjs";
import { vramBytes } from "../godot/image.mjs";
import { readModel } from "../godot/glb.mjs";

/** Sets project settings in the text of project.godot. `values` maps full paths to JS values or raw strings ({raw}). */
export function editProjectSettings(text, values) {
  const sections = parseSections(text, { ini: true });
  for (const [path, value] of Object.entries(values)) {
    const slash = path.indexOf("/");
    const tag = path.slice(0, slash);
    const key = path.slice(slash + 1);
    let sec = sections.find((s) => s.tag === tag);
    if (!sec && value === undefined) continue; // nothing to remove: no empty section either
    if (!sec) {
      sec = makeSection(tag, {});
      sec.ini = true;
      sec.headerRaw = `[${tag}]`;
      sec.headerDirty = false;
      // Godot keeps the sections in alphabetical order.
      let at = sections.findIndex((s) => s.tag !== "" && s.tag > tag);
      if (at < 0) at = sections.length;
      sections.splice(at, 0, sec);
    }
    if (value === undefined) sec.remove(key);
    else sec.set(key, value && typeof value === "object" && "raw" in value ? value.raw : writeVariant(value));
  }
  return writeSections(sections);
}

export function fixSettings(project, tx, ctx) {
  const rec = recommendedSettings(project, ctx);
  if (rec.length === 0) return { settings: [] };
  const values = Object.fromEntries(rec.map((r) => [r.path, r.value]));
  tx.write("project.godot", editProjectSettings(project.text("project.godot"), values));
  return { settings: rec.map((r) => ({ setting: r.path, from: r.current, to: r.value, why: r.why })) };
}

function setImportParams(project, tx, resPath, params) {
  const file = resPath + ".import";
  const text = tx.writes.get(file) ?? project.text(file);
  if (text === null) return false;
  const sections = parseSections(text, { ini: true });
  let sec = sections.find((s) => s.tag === "params");
  if (!sec) return false;
  let changed = false;
  for (const [k, v] of Object.entries(params)) {
    const raw = writeVariant(v);
    if (sec.rawOf(k) !== raw) {
      sec.set(k, raw);
      changed = true;
    }
  }
  if (!changed) return false;
  tx.write(file, writeSections(sections));
  // Godot re-imports a file when its .md5 stamp is missing.
  const md5 = importStamp(project, resPath, sections);
  if (md5 && project.exists(md5)) tx.delete(md5);
  return true;
}

/**
 * The .md5 stamp Godot keeps for an imported file: `<imported dir>/<file>-<md5 of its res:// path>.md5`
 * (ResourceFormatImporter::get_import_base_path + ".md5", read by EditorFileSystem::_test_for_reimport). The
 * imported files share that base: `<base>.ctex`, or `<base>.s3tc.ctex` and `<base>.etc2.ctex` for a VRAM-compressed
 * texture, so the stamp is the first remap path cut after `<file>-<id>`, else built from the source path.
 */
export function importStamp(project, resPath, sections) {
  const remap = sections.find((s) => s.tag === "remap");
  const file = resPath.split("/").pop();
  const dests = (remap?.props ?? []).filter((p) => p.key === "path" || p.key.startsWith("path.")).map((p) => remap.get(p.key)).filter((v) => typeof v === "string");
  for (const d of dests) {
    const rel = project.rel(d);
    const slash = rel.lastIndexOf("/");
    const name = rel.slice(slash + 1);
    if (!name.startsWith(file + "-")) continue;
    const id = name.slice(file.length + 1).split(".")[0];
    if (id) return inside(project, `${rel.slice(0, slash + 1)}${file}-${id}.md5`);
  }
  const dir = dests.length ? project.rel(dests[0]).replace(/[^/]*$/, "") : ".godot/imported/";
  return inside(project, `${dir}${file}-${createHash("md5").update(`res://${resPath}`).digest("hex")}.md5`);
}

function inside(project, rel) {
  try {
    return project.relInside(rel);
  } catch {
    return null; // a remap path that leads out of the project: not a stamp of ours to delete
  }
}

export function fixTextures(project, tx, { sizeLimit = 0 } = {}) {
  const list = textureInventory(project);
  const done = [];
  let before = 0;
  let after = 0;
  for (const t of list) {
    if (!t.imported || !t.in3d || t.importer !== "texture") continue;
    const params = {};
    if (!t.compressed && t.width * t.height >= 128 * 128) {
      params["compress/mode"] = 2;
      params["detect_3d/compress_to"] = 0;
    }
    if (!t.mipmaps && t.width >= 64) params["mipmaps/generate"] = true;
    // A cap only ever lowers the imported size: a texture already capped at or below it keeps its own cap.
    if (sizeLimit > 0 && Math.max(t.width, t.height) > sizeLimit && !(t.sizeLimit > 0 && t.sizeLimit <= sizeLimit)) params["process/size_limit"] = sizeLimit;
    if (Object.keys(params).length === 0) continue;
    if (setImportParams(project, tx, t.path, params)) {
      done.push({ file: t.path, size: `${t.width}x${t.height}`, set: params });
      before += t.vram;
      const compressed = t.compressed || "compress/mode" in params;
      const size = importedSize(t.width, t.height, params["process/size_limit"] ?? (t.sizeLimit || 32768));
      after += vramBytes({ ...size, alpha: t.alpha, channels: t.channels }, { compressed, mipmaps: t.mipmaps || "mipmaps/generate" in params, hdr: t.hdr, highQuality: t.highQuality, keepFormat: t.keepFormat && !compressed });
    }
  }
  const settings = {};
  // Desktop textures need S3TC/BPTC imported; not a game whose export presets ship only ETC2/ASTC (settings/recommended agrees).
  if (done.length && project.setting("rendering/textures/vram_compression/import_s3tc_bptc") !== true && exportsDesktop(project) !== false) settings["rendering/textures/vram_compression/import_s3tc_bptc"] = true;
  if (Object.keys(settings).length) tx.write("project.godot", editProjectSettings(tx.writes.get("project.godot") ?? project.text("project.godot"), settings));
  return { textures: done.length, vram_mb_before: Math.round(before / 104857.6) / 10, vram_mb_after: Math.round(after / 104857.6) / 10, files: done.slice(0, 40), next: done.length ? "Re-import: `godot --headless --path <project> --import` (optimizer_bench does it for you)." : undefined };
}

/** Skinned meshes under this many triangles keep their import as it is: the lods fix leaves them alone. */
export const SKINNED_LOD_MIN_TRIANGLES = 20000;

/**
 * Whether the lods fix leaves a model (readModel) alone: a skinned model under 20k triangles. The fix skips it and
 * models/lods-disabled does not list it, so the step settles the finding.
 */
export function lodsSkipped(model) {
  return (model?.skins ?? 0) > 0 && (model?.triangles ?? 0) < SKINNED_LOD_MIN_TRIANGLES;
}

export function fixLods(project, tx) {
  const done = [];
  for (const f of project.ext(".glb", ".gltf")) {
    const imp = project.importOf(f);
    if (!imp || imp.importer !== "scene") continue;
    const params = {};
    if (imp.param("meshes/generate_lods") === false) params["meshes/generate_lods"] = true;
    if (imp.param("meshes/create_shadow_meshes") === false) params["meshes/create_shadow_meshes"] = true;
    if (Object.keys(params).length === 0) continue;
    const model = readModel(project.abs(f));
    if (lodsSkipped(model)) continue;
    if (setImportParams(project, tx, f, params)) done.push({ file: f, triangles: model.triangles, set: params });
  }
  return { models: done.length, files: done.slice(0, 40), next: done.length ? "Re-import: `godot --headless --path <project> --import`." : undefined };
}

/**
 * Models imported with LODs off, for the audit (models/lods-disabled): the ones the lods fix turns them on for. A
 * model the fix leaves alone (lodsSkipped: skinned and under 20k triangles) is not listed.
 */
export function modelsWithoutLods(project) {
  const out = [];
  for (const f of project.ext(".glb", ".gltf")) {
    const imp = project.importOf(f);
    if (!imp || imp.importer !== "scene" || imp.param("meshes/generate_lods") !== false) continue;
    const model = readModel(project.abs(f));
    if (model.triangles >= 3000 && !lodsSkipped(model)) out.push({ file: f, triangles: model.triangles });
  }
  return out;
}
