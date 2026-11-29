// Texture rules: GPU memory per texture, compression, mipmaps and sizes, from the image headers and .import files.
import { imageInfo, vramBytes } from "../godot/image.mjs";
import { readModel, imageUriPath } from "../godot/glb.mjs";
import { ResourceFile } from "../godot/tscn.mjs";
import { refId } from "../godot/variant.mjs";

const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp", ".tga", ".bmp", ".dds", ".ktx2", ".exr", ".hdr"];
const IMAGE = /\.(?:png|jpe?g|webp|tga|bmp|exr|hdr|dds|ktx2)$/i;
// Loaded as they are, never imported: ResourceFormatDDS and ResourceFormatKTX (modules/dds, modules/ktx).
const DIRECT = new Set(["dds", "ktx2"]);
// Importers without a mipmaps/generate option (ResourceImporterTextureAtlas, ResourceImporterImage).
const NO_MIPMAP_OPTION = new Set(["texture_atlas", "image"]);
// ResourceImporterLayeredTexture (cubemap, texture array, cubemap array, 3D texture): mipmaps/generate defaults to true.
const LAYERED = new Set(["cubemap_texture", "2d_array_texture", "cubemap_array_texture", "3d_texture"]);
const mb = (b) => Math.round((b / 1048576) * 10) / 10;

// ---- which textures 3D rendering draws --------------------------------------------------------------------------

const REF = /\b(ExtResource|SubResource)\(\s*"?([^")\s]+)"?\s*\)/g;
// Materials only 3D rendering draws: surfaces, skies, terrain (Terrain3D is a GDExtension).
const MATERIAL_3D = /^(?:StandardMaterial3D|ORMMaterial3D|PanoramaSkyMaterial|ProceduralSkyMaterial|PhysicalSkyMaterial)$|^Terrain3D/;
// Resources only 2D drawing and the UI use: what they hold is never on a 3D surface.
const ONLY_2D = /^(?:CanvasItemMaterial|CanvasTexture|Theme|StyleBox\w*)$/;
// Shader.Mode, the order VisualShader saves as `mode` (0, the default, is not written).
const SHADER_MODES = ["spatial", "canvas_item", "particles", "sky", "fog", "texture_blit"];
const SHADER_3D = new Set(["spatial", "sky", "fog"]);
// Properties of 3D nodes that hold a texture themselves (Sprite3D, Decal, a light's projector) or lead to one. Other
// properties of a 3D node (a script's) count through the resources they hold, not an image they name directly.
const NODE_3D_PROPS = /^(?:texture|texture_albedo|texture_normal|texture_orm|texture_emission|light_projector|sprite_frames|material_override|material_overlay|surface_material_override\/\d+|mesh|multimesh|mesh_library|material|draw_pass_\d+)$/;
const is3dNode = (type) => /3D$/.test(type) || type === "Decal" || type === "GridMap";

// An ext_resource that is an image or a .tres (what can lead to an image file), or one known by its uid only.
const REFERS = /\[ext_resource\b(?:[^\]]*\.(?:png|jpe?g|webp|tga|bmp|exr|hdr|dds|ktx2|tres)"|(?![^\]]*\bpath=))/i;
const used3dCache = new WeakMap(); // Project → {texts, models, used}

const shaderType = (code) => (typeof code === "string" ? /\bshader_type\s+([a-z_]+)/.exec(code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ""))?.[1] ?? null : null);

/**
 * Which textures 3D rendering draws: those a 3D material references (StandardMaterial3D, ORMMaterial3D, the sky
 * materials, a ShaderMaterial whose shader is spatial, sky or fog), those of 3D nodes (Sprite3D, Decal, a light's
 * projector, and the materials, meshes and frames they hold), and the images next to a glTF model. Followed through
 * sub-resources and .tres files, never through a canvas_item ShaderMaterial, a CanvasItemMaterial or a Theme. Node
 * names do not count, nor an image a script property of a 3D node names directly (a crosshair): a 2D game with a
 * hit-flash shader or a node called Terrain has no 3D textures.
 */
function texturesUsedIn3D(project) {
  // An audit asks three times (textures, targets, load time): one answer per project while its files are the same.
  const hit = used3dCache.get(project);
  if (hit && [...hit.texts].every(([f, t]) => project.text(f) === t) && [...hit.models].every(([f, m]) => readModel(project.abs(f)) === m)) return hit.used;
  const used = new Set();
  const parsed = new Map();
  const texts = new Map();
  const models = new Map();
  const load = (f) => {
    if (!parsed.has(f)) {
      const t = project.text(f);
      texts.set(f, t);
      let rf = null;
      try {
        rf = t ? new ResourceFile(t) : null;
      } catch {
        rf = null;
      }
      parsed.set(f, rf);
    }
    return parsed.get(f);
  };
  const typeOf = (rf, sec) => String((sec.tag === "resource" ? rf.head?.attrs.type : sec.attrs.type) ?? "");
  const extPath = (rf, id) => {
    const e = rf.ext.get(String(id));
    return e ? project.resolveExt(e.attrs) : null;
  };
  // The shader_type of a ShaderMaterial's shader: a Shader or VisualShader sub-resource, a .gdshader or a .tres file.
  const shaderMode = (rf, sec) => {
    const m = /\b(ExtResource|SubResource)\(\s*"?([^")\s]+)"?\s*\)/.exec(sec.rawOf("shader") ?? "");
    if (!m) return null;
    let res = null;
    let resType = "";
    if (m[1] === "SubResource") {
      res = rf.sub.get(m[2]);
      resType = String(res?.attrs.type ?? "");
    } else {
      const p = extPath(rf, m[2]);
      if (p && /\.gdshader$/i.test(p)) {
        const code = project.text(p);
        texts.set(p, code);
        return shaderType(code);
      }
      const rf2 = p && /\.tres$/i.test(p) ? load(p) : null;
      res = rf2?.sections.find((s) => s.tag === "resource") ?? null;
      resType = String(rf2?.head?.attrs.type ?? "");
    }
    if (!res) return null;
    if (resType === "VisualShader") return res.has("mode") ? SHADER_MODES[Number(res.get("mode"))] ?? null : shaderType(res.get("code")) ?? "spatial";
    return shaderType(res.get("code"));
  };
  const kindOf = (rf, sec, type) => {
    if (type === "ShaderMaterial") {
      const mode = shaderMode(rf, sec);
      return mode === null ? "neutral" : SHADER_3D.has(mode) ? "3d" : "2d";
    }
    return MATERIAL_3D.test(type) ? "3d" : ONLY_2D.test(type) ? "2d" : "neutral";
  };
  const seen = new Set();
  // `images: false`: only through resources, not an image named here (a script's Texture2D on a 3D node is often UI).
  const fromValue = (f, rf, raw, images = true) => {
    for (const m of raw.matchAll(REF)) {
      if (m[1] === "SubResource") {
        const s = rf.sub.get(m[2]);
        if (s) fromSection(f, rf, s);
        continue;
      }
      const p = extPath(rf, m[2]);
      if (!p) continue;
      if (IMAGE.test(p)) {
        if (images) used.add(p);
      } else if (/\.tres$/i.test(p)) {
        const rf2 = load(p);
        const main = rf2?.sections.find((s) => s.tag === "resource");
        if (main) fromSection(p, rf2, main);
      }
    }
  };
  const fromSection = (f, rf, sec) => {
    const key = `${f}\0${sec.tag}\0${sec.attrs.id ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (kindOf(rf, sec, typeOf(rf, sec)) === "2d") return;
    for (const p of sec.props) fromValue(f, rf, p.raw);
  };
  // The root type of an instanced scene, for the properties a scene sets on an instance.
  const instanceType = (rf, sec) => {
    const id = refId(sec.attrs.instance);
    const p = id !== null ? extPath(rf, id) : null;
    const root = p && /\.tscn$/i.test(p) ? load(p)?.nodes.find((n) => n.attrs.parent === undefined) : null;
    return String(root?.attrs.type ?? "");
  };
  for (const f of project.ext(".tscn", ".tres")) {
    // Only a file that names an image or a .tres can lead to an image file.
    const t = project.text(f);
    texts.set(f, t);
    if (!t || !REFERS.test(t)) continue;
    const rf = load(f);
    if (!rf) continue;
    for (const sec of rf.sections) {
      if (sec.tag === "sub_resource" || sec.tag === "resource") {
        if (kindOf(rf, sec, typeOf(rf, sec)) === "3d") fromSection(f, rf, sec);
      } else if (sec.tag === "node") {
        const type = sec.attrs.type !== undefined ? String(sec.attrs.type) : sec.attrs.instance !== undefined ? instanceType(rf, sec) : "";
        if (!is3dNode(type)) continue;
        for (const p of sec.props) if (p.key !== "script" && !p.key.startsWith("metadata/")) fromValue(f, rf, p.raw, NODE_3D_PROPS.test(p.key));
      }
    }
  }
  // glTF images that are files: Godot loads them from the uri, relative to the model (GLTFDocument::_parse_images).
  for (const f of project.ext(".gltf", ".glb")) {
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    const model = readModel(project.abs(f));
    models.set(f, model);
    for (const im of model.images) {
      const p = im.embedded ? null : imageUriPath(dir, im.uri);
      if (p) used.add(p);
    }
  }
  used3dCache.set(project, { texts, models, used });
  return used;
}

// ---- inventory --------------------------------------------------------------------------------------------------

/**
 * The size a texture is imported at: process/size_limit (0 = no cap) scales the longer side down to the limit and
 * the other side in proportion, as ResourceImporterTexture does.
 */
export function importedSize(width, height, limit) {
  if (!(limit > 0) || Math.max(width, height) <= limit) return { width, height };
  return width >= height ? { width: limit, height: Math.floor((height * limit) / width) } : { width: Math.floor((width * limit) / height), height: limit };
}

// The cap ResourceImporterTexture applies when process/size_limit is 0: WebP's for lossy, Basis Universal's, else
// the largest size a GPU shows.
const fallbackLimit = (mode) => (mode === 1 ? 16383 : mode === 4 ? 16384 : 32768);

export function textureInventory(project) {
  const used3d = texturesUsedIn3D(project);
  const forcePng = project.setting("rendering/textures/lossless_compression/force_png") === true;
  const list = [];
  for (const f of project.ext(...IMAGE_EXT)) {
    const info = imageInfo(project.abs(f));
    if (!info || !info.width) continue;
    const imp = project.importOf(f);
    const importer = imp?.importer ?? null;
    if (importer && importer !== "texture" && !/texture|image|cubemap|3d|layered/.test(String(importer))) continue;
    const direct = DIRECT.has(info.format);
    const mode = imp ? imp.param("compress/mode") : undefined;
    const compressed = info.compressed === true || mode === 2 || mode === 4;
    // A DDS file brings its own mipmaps; an imported texture has the ones its import makes.
    const mipmaps = imp ? (LAYERED.has(importer) ? imp.param("mipmaps/generate") !== false : imp.param("mipmaps/generate") === true) : info.mipmaps === true;
    const detect = imp ? imp.param("detect_3d/compress_to") : undefined;
    const highQuality = imp ? imp.param("compress/high_quality") === true : false;
    const in3d = used3d.has(f);
    const hdr = info.format === "exr" || info.format === "hdr";
    // width and height stay the source's; the GPU holds the imported size.
    const sizeLimit = Number(imp?.param("process/size_limit")) || 0;
    const gpu = { ...info, ...importedSize(info.width, info.height, imp ? sizeLimit || fallbackLimit(mode) : 0) };
    // A gray image keeps 1 or 2 bytes per pixel where the import keeps its format: VRAM Uncompressed and lossless
    // (measured in Godot 4.7.2: a gray PNG imported lossless loads as L8, WebP or PNG alike). Lossy WebP is RGB8/RGBA8.
    const lossless = mode === 0 || mode === undefined;
    const keepFormat = mode === 3 || lossless;
    const fixed = direct ? { width: gpu.width, height: gpu.height, alpha: info.alpha, layers: info.layers } : gpu; // a DDS re-exported block-compressed
    list.push({ path: f, width: info.width, height: info.height, sizeLimit, alpha: info.alpha, channels: info.channels, bytes: info.bytes, imported: !!imp, direct, importer, mode, compressed, mipmaps, highQuality, hdr, keepFormat, detect3d: detect, in3d, vram: vramBytes(gpu, { compressed, mipmaps, hdr, highQuality, keepFormat }), vramIfFixed: in3d ? vramBytes(fixed, { compressed: true, mipmaps: true, hdr, highQuality }) : null });
  }
  return list;
}

export function analyzeTextures(project) {
  const out = [];
  const list = textureInventory(project);
  if (list.length === 0) return { findings: out, inventory: list, vramBytes: 0 };
  const total = list.reduce((a, t) => a + t.vram, 0);
  // Imported textures (the textures fix sets their compression) and DDS files (loaded as they are: re-exported).
  // A texture without its .import yet is reported apart: it has no settings to change until it is imported.
  const uncompressed3d = list.filter((t) => t.in3d && !t.compressed && (t.imported || t.direct) && t.width * t.height >= 128 * 128);
  if (uncompressed3d.length) {
    const now = uncompressed3d.reduce((a, t) => a + t.vram, 0);
    const then = uncompressed3d.reduce((a, t) => a + t.vramIfFixed, 0);
    uncompressed3d.sort((a, b) => b.vram - a.vram);
    const fixable = uncompressed3d.some((t) => t.imported && t.importer === "texture");
    const dds = uncompressed3d.filter((t) => t.direct).length;
    out.push({
      id: "textures/uncompressed-3d",
      severity: now - then > 256 * 1048576 ? "high" : now - then > 32 * 1048576 ? "medium" : "low",
      category: "memory",
      title: `${uncompressed3d.length} textures on 3D materials are not VRAM-compressed (${mb(now)} MB on the GPU)`,
      detail:
        "Lossless and lossy textures are stored small on disk but are uploaded uncompressed: 4 bytes per pixel. VRAM compression (S3TC/BPTC on desktop) is 4 to 8 times smaller on the GPU and samples faster. Godot switches a texture over the first time the editor sees it on a 3D material; a project built from the command line or by an agent never gets that pass. Godot has no texture streaming, so every texture of a loaded scene stays in VRAM." +
        (dds ? ` ${dds} of them are DDS files with uncompressed pixels: Godot loads a DDS as it is, without an import, so export it again as BC1 (no alpha), BC3 or BC7, or use a PNG and let Godot compress it.` : ""),
      evidence: uncompressed3d.slice(0, 8).map((t) => ({ file: t.path, size: `${t.width}x${t.height}`, vram_mb: mb(t.vram), after_mb: mb(t.vramIfFixed) })),
      metric: { textures: uncompressed3d.length, vram_mb: mb(now), after_mb: mb(then), saved_mb: mb(now - then) },
      fix: fixable ? { fix: "textures" } : null,
      gain: `${mb(now - then)} MB of VRAM`,
      risk: "reimport",
    });
  }
  // Only importers with a mipmaps/generate option: not texture_atlas (an AtlasTexture draws from the atlas file,
  // which has its own import) nor image (an Image resource, no texture).
  const noMips = list.filter((t) => t.in3d && t.imported && !t.mipmaps && t.width >= 64 && !NO_MIPMAP_OPTION.has(t.importer));
  if (noMips.length) {
    // The textures fix edits the texture importer's files (fixTextures); a layered import is set by hand.
    const fixable = noMips.some((t) => t.importer === "texture");
    const layered = noMips.filter((t) => LAYERED.has(t.importer)).length;
    out.push({
      id: "textures/no-mipmaps-3d",
      severity: noMips.length >= 20 ? "medium" : "low",
      category: "quality",
      title: `${noMips.length} textures on 3D materials have no mipmaps`,
      detail:
        "Without mipmaps a distant surface samples the full-size texture: it shimmers as the camera moves and misses the texture cache on every pixel. Mipmaps cost a third more memory and fix both." +
        (layered ? ` ${layered === noMips.length ? (layered === 1 ? "It is" : "They are") : layered === 1 ? "One is" : `${layered} are`} imported as a cubemap, texture array or 3D texture, which the textures fix does not edit: turn on mipmaps/generate in ${layered === 1 ? "its" : "their"} import settings (the Import dock) and re-import.` : ""),
      evidence: noMips.slice(0, 8).map((t) => ({ file: t.path, size: `${t.width}x${t.height}` })),
      fix: fixable ? { fix: "textures" } : null,
      gain: "stable distant surfaces, faster sampling",
      risk: "reimport",
    });
  }
  // A texture whose import already caps it at 4096 or less is settled.
  const huge = list.filter((t) => Math.max(t.width, t.height) > 4096 && !(t.sizeLimit > 0 && t.sizeLimit <= 4096));
  if (huge.length) {
    // The textures fix edits only what it can see is used in 3D (fixTextures); a cap for 2D textures is set by hand.
    const fixable = huge.some((t) => t.imported && t.in3d && t.importer === "texture");
    out.push({ id: "textures/oversized", severity: "medium", category: "memory", title: `${huge.length} textures are larger than 4096 pixels`, detail: `An 8192x8192 texture is 85 MB compressed with mipmaps and 341 MB without compression. Set process/size_limit in its import settings${fixable ? " (the textures fix sets 4096 for the textures used in 3D; re-import after)" : ""}, or split it.`, evidence: huge.slice(0, 8).map((t) => ({ file: t.path, size: `${t.width}x${t.height}`, vram_mb: mb(t.vram), in3d: t.in3d })), fix: fixable ? { fix: "textures", size_limit: 4096 } : null, risk: "visual" });
  }
  // DDS and KTX files never get an .import; every other texture does once Godot has seen the project.
  const importable = list.filter((t) => !t.direct);
  const notImported = importable.filter((t) => !t.imported);
  if (notImported.length > 0 && notImported.length === importable.length) out.push({ id: "textures/not-imported", severity: "info", category: "memory", title: "The project has not been imported yet", detail: "No .import files: run `godot --headless --import` once, then audit again so the import settings can be checked.", fix: null, risk: "none" });
  else {
    const new3d = notImported.filter((t) => t.in3d);
    if (new3d.length) out.push({ id: "textures/not-imported", severity: "info", category: "memory", title: `${new3d.length} textures on 3D materials have no .import file yet`, detail: "They were added after the last import, so their compression and mipmaps cannot be checked and the textures fix cannot set them. Run `godot --headless --import` (optimizer_bench with reimport does it), then audit again.", evidence: new3d.slice(0, 8).map((t) => ({ file: t.path, size: `${t.width}x${t.height}` })), metric: { textures: new3d.length }, fix: null, risk: "none" });
  }
  // Models with embedded textures.
  let embedded = 0;
  let embeddedBytes = 0;
  const worst = [];
  for (const f of project.ext(".glb")) {
    const m = readModel(project.abs(f));
    const big = m.images.filter((im) => im.embedded && im.width);
    if (!big.length) continue;
    const v = big.reduce((a, im) => a + vramBytes(im, { compressed: false, mipmaps: true }), 0);
    embedded += big.length;
    embeddedBytes += v;
    worst.push({ file: f, textures: big.length, largest: `${Math.max(...big.map((i) => i.width))}px`, vram_mb_if_uncompressed: mb(v) });
  }
  if (embedded >= 8 && embeddedBytes > 64 * 1048576) {
    worst.sort((a, b) => b.vram_mb_if_uncompressed - a.vram_mb_if_uncompressed);
    out.push({ id: "textures/embedded-in-models", severity: "low", category: "memory", title: `${embedded} textures are embedded in .glb files`, detail: "Godot extracts them on import and compresses them for 3D, but models that share a texture each carry their own copy: the same pixels are in VRAM several times. Export shared textures as files next to the models.", evidence: worst.slice(0, 6), fix: null, risk: "none" });
  }
  return { findings: out, inventory: list, vramBytes: total };
}
