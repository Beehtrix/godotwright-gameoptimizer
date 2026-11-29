// Target-hardware rules: what changes when the game ships on phones, the web, a Steam Deck or a headset instead of a
// desktop PC. Every setting, default and renderer limit here was checked against the Godot 4.7 class reference and
// the engine source (main/main.cpp, the export plugins, the renderers). Quiet for target desktop.
import { parseSections } from "../godot/tscn.mjs";
import { xformAabb } from "../godot/variant.mjs";
import { textureInventory } from "./textures.mjs";

const RENDERERS = { forward_plus: "Forward+", mobile: "Mobile", gl_compatibility: "Compatibility" };
const str = (v) => (typeof v === "string" && v ? v : null);

/** True when the project's engine version (config/features) is at least major.minor; true when unknown. */
export function versionAtLeast(project, major, minor) {
  const v = project.engineVersion;
  if (!v) return true;
  const [a, b] = v.split(".").map(Number);
  return a > major || (a === major && b >= minor);
}

/**
 * The renderer a target runs. Godot reads rendering_method through feature overrides: on Android and iOS (feature
 * "mobile") rendering_method.mobile wins, default "mobile"; on the web rendering_method.web, default and only choice
 * "gl_compatibility" (main.cpp). Desktop, Steam Deck and PC VR run rendering_method itself.
 */
export function targetRenderer(project, target) {
  if (target === "mobile") return str(project.setting("rendering/renderer/rendering_method.mobile")) ?? "mobile";
  if (target === "web") return str(project.setting("rendering/renderer/rendering_method.web")) ?? "gl_compatibility";
  return project.renderer;
}

/** The presets of export_presets.cfg: [{name, platform, option(key)}]. Platform names are the exporters' ("Android", "iOS", "Web"). */
export function exportPresets(project) {
  const text = project.text("export_presets.cfg");
  if (!text) return [];
  const sections = parseSections(text, { ini: true });
  return sections
    .filter((s) => /^preset\.\d+$/.test(s.tag))
    .map((s) => {
      const opts = sections.find((o) => o.tag === `${s.tag}.options`);
      return { name: str(s.get("name")) ?? s.tag, platform: str(s.get("platform")) ?? "", option: (k) => opts?.get(k) };
    });
}

const presetEvidence = (list) => list.map((p) => ({ file: "export_presets.cfg", preset: p.name, platform: p.platform }));
const MOBILE_PLATFORMS = new Set(["Android", "iOS", "visionOS"]);

/**
 * Whether a preset ships S3TC/BPTC textures, from the exporters' get_preset_features (Godot 4.3 and 4.5):
 * Windows Desktop and Linux ("Linux/X11" before 4.3) with texture_format/s3tc_bptc (default true), macOS with
 * binary_format/architecture universal or x86_64 (default universal), Web with vram_texture_compression/for_desktop
 * (default true). Android, iOS and visionOS push only ETC2/ASTC. A platform this list does not know counts as one
 * that may.
 */
function presetShipsS3tc(p) {
  if (MOBILE_PLATFORMS.has(p.platform)) return false;
  if (p.platform === "Windows Desktop" || p.platform === "Linux" || p.platform === "Linux/X11") return p.option("texture_format/s3tc_bptc") !== false;
  if (p.platform === "macOS") return p.option("binary_format/architecture") !== "arm64";
  if (p.platform === "Web") return p.option("vram_texture_compression/for_desktop") !== false;
  return true;
}

/**
 * Whether the game exports S3TC/BPTC (desktop) textures: true when a preset of export_presets.cfg does, false when
 * the file has presets and none does (an Android-only game), undefined without presets. The settings rule and the
 * textures fix only ask for rendering/textures/vram_compression/import_s3tc_bptc when it is not false.
 */
export function exportsDesktop(project) {
  const presets = exportPresets(project);
  if (!presets.length) return undefined;
  return presets.some(presetShipsS3tc);
}

/** Why ETC2/ASTC import is needed for this target, or null: Godot refuses the export without it (export plugins). */
export function etc2Need(project, target) {
  if (project.setting("rendering/textures/vram_compression/import_etc2_astc") === true) return null;
  const presets = exportPresets(project);
  if (target === "mobile") return { severity: "high", presets: presets.filter((p) => MOBILE_PLATFORMS.has(p.platform)), why: "Android and iOS exports are refused without ETC2/ASTC import (unless the editor runs on an ARM machine)." };
  if (target === "vr") {
    const android = presets.filter((p) => p.platform === "Android");
    // A PC-only VR project (desktop presets, no Android) does not need it.
    if (presets.length && !android.length) return null;
    return { severity: android.length ? "high" : "medium", presets: android, why: "Standalone headsets are Android: their export is refused without ETC2/ASTC import (unless the editor runs on an ARM machine)." };
  }
  if (target === "web") {
    const mobileWeb = presets.filter((p) => p.platform === "Web" && p.option("vram_texture_compression/for_mobile") === true);
    if (!mobileWeb.length) return null;
    return { severity: "high", presets: mobileWeb, why: "A Web preset with vram_texture_compression/for_mobile is refused without ETC2/ASTC import." };
  }
  return null;
}

/** Settings a target adds to the recommended ones: [{path, value, why, visual}]. Empty for desktop. */
export function targetSettings(project, target) {
  const out = [];
  if (!target || target === "desktop") return out;
  const need = etc2Need(project, target);
  if (need) out.push({ path: "rendering/textures/vram_compression/import_etc2_astc", value: true, why: need.why, visual: false });
  if (target === "vr" && project.setting("xr/openxr/enabled") === true) {
    // Godot's XR docs: foveation level High, combined with dynamic foveation; on Mobile and Forward+ the main
    // viewport also needs vrs_mode XR (rendering/vrs/mode = 2) for foveation to take effect.
    if ((project.setting("xr/openxr/foveation_level") ?? 0) < 3) out.push({ path: "xr/openxr/foveation_level", value: 3, why: "Foveated rendering draws the edges of each eye at lower resolution, where the lens blurs them anyway. Godot's XR docs recommend High.", visual: true });
    if (project.setting("xr/openxr/foveation_dynamic") !== true) out.push({ path: "xr/openxr/foveation_dynamic", value: true, why: "Lowers foveation to Low while the GPU has headroom and raises it to the set level under load.", visual: true });
    const rd = [project.renderer, targetRenderer(project, "mobile")].some((r) => r !== "gl_compatibility");
    if (rd && (project.setting("rendering/vrs/mode") ?? 0) !== 2) out.push({ path: "rendering/vrs/mode", value: 2, why: "On Mobile and Forward+ foveation only takes effect when the main viewport's VRS mode is XR.", visual: true });
  }
  return out;
}

// What each renderer lacks, from the 4.7 class reference notes ("only supported in the Forward+ rendering method").
const MISSING = {
  mobile: { sdfgi: "SDFGI", ssao: "SSAO", ssil: "SSIL", ssr: "SSR", volumetricFog: "volumetric fog", VoxelGI: "VoxelGI", taa: "TAA", fsr: "FSR upscaling (falls back to bilinear)" },
  gl_compatibility: { sdfgi: "SDFGI", ssil: "SSIL", ssr: "SSR", volumetricFog: "volumetric fog", VoxelGI: "VoxelGI", Decal: "decals", taa: "TAA", fsr: "FSR upscaling (falls back to bilinear)", screenSpaceAA: "FXAA/SMAA" },
};

/** Effects the scenes and settings use that `renderer` does not draw: [{effect, scene?, node?, setting?}]. */
function missingEffects(project, ctx, renderer) {
  const lacks = MISSING[renderer];
  if (!lacks) return [];
  const out = [];
  const seen = new Set();
  const add = (key, e) => {
    if (!lacks[key] || seen.has(key + (e.scene ?? ""))) return;
    seen.add(key + (e.scene ?? ""));
    out.push({ effect: lacks[key], ...e });
  };
  for (const s of ctx.scenes ?? []) {
    for (const o of s.flat.objects) {
      if (o.kind === "environment") for (const k of ["sdfgi", "ssao", "ssil", "ssr", "volumetricFog"]) if (o[k]) add(k, { scene: s.scene, node: o.path });
      if (o.type === "VoxelGI" || o.type === "Decal") add(o.type, { scene: s.scene, node: o.path });
    }
  }
  if (project.setting("rendering/anti_aliasing/quality/use_taa") === true) add("taa", { setting: "rendering/anti_aliasing/quality/use_taa" });
  if (project.setting("rendering/scaling_3d/mode") === 1) add("fsr", { setting: "rendering/scaling_3d/mode" });
  if ((project.setting("rendering/anti_aliasing/quality/screen_space_aa") ?? 0) > 0) add("screenSpaceAA", { setting: "rendering/anti_aliasing/quality/screen_space_aa" });
  return out;
}

/** The light box Godot culls with (Light3D::get_aabb): a cube of the range for omni, the cone's box for spot. */
function lightBox(o, world) {
  const r = o.range;
  if (o.type === "OmniLight3D") return [o.transform[9] - r, o.transform[10] - r, o.transform[11] - r, o.transform[9] + r, o.transform[10] + r, o.transform[11] + r];
  const section = o.section ?? world?.scene(o.scene)?.nodes.byPath.get(o.local)?.section;
  const angle = ((typeof section?.get("spot_angle") === "number" ? section.get("spot_angle") : 45) * Math.PI) / 180;
  const local = angle > Math.PI / 2 ? [-r, -r, -r, r, r, r] : [-Math.sin(angle) * r, -Math.sin(angle) * r, -r, Math.sin(angle) * r, Math.sin(angle) * r, 0];
  return xformAabb(o.transform, local);
}

const overlaps = (a, b) => a[0] <= b[3] && a[3] >= b[0] && a[1] <= b[4] && a[4] >= b[1] && a[2] <= b[5] && a[5] >= b[2];
const dist = (a, b) => Math.hypot(a.transform[9] - b.transform[9], a.transform[10] - b.transform[10], a.transform[11] - b.transform[11]);

/**
 * Lights of one type that can reach a mesh at the same time. Lights with a distance fade are culled beyond it, so of
 * those only the most that sit within one fade distance of each other count (a lower bound: stays quiet when unsure).
 */
function simultaneous(lights) {
  const fixed = lights.filter((l) => !l.distanceFade).length;
  const faded = lights.filter((l) => l.distanceFade);
  let most = 0;
  for (const a of faded) {
    let n = 0;
    for (const b of faded) if (dist(a, b) <= b.fadeEnd) n++;
    if (n > most) most = n;
  }
  return fixed + most;
}

/** Meshes that more omni or spot lights reach than the renderer applies per mesh. */
function crowdedMeshes(ctx, limit) {
  const out = [];
  for (const s of ctx.scenes ?? []) {
    const objects = s.flat.objects;
    const lightmapped = objects.some((o) => o.type === "LightmapGI");
    // Static lights are skipped on lightmapped meshes (Light3D.BAKE_STATIC), so they do not count against the limit.
    const lights = objects.filter((o) => o.kind === "light" && o.type !== "DirectionalLight3D" && o.visible && !(lightmapped && o.bake === 1)).map((o) => ({ ...o, box: lightBox(o, ctx.world) }));
    if (lights.filter((l) => l.type === "OmniLight3D").length <= limit && lights.filter((l) => l.type === "SpotLight3D").length <= limit) continue;
    for (const o of objects) {
      if ((o.kind !== "mesh" && o.kind !== "multimesh") || !o.visible || !o.aabb) continue;
      const hit = lights.filter((l) => overlaps(l.box, o.aabb));
      if (hit.length <= limit) continue;
      const omni = simultaneous(hit.filter((l) => l.type === "OmniLight3D"));
      const spot = simultaneous(hit.filter((l) => l.type === "SpotLight3D"));
      if (omni > limit || spot > limit) out.push({ scene: s.scene, node: o.path, ...(o.kind === "multimesh" ? { multimesh: o.count } : {}), omni, spot });
    }
  }
  return out.sort((a, b) => Math.max(b.omni, b.spot) - Math.max(a.omni, a.spot));
}

export function analyze(project, ctx = {}) {
  const target = ctx.target ?? "desktop";
  if (target === "desktop") return [];
  const out = [];
  const main = project.renderer;
  const runs = targetRenderer(project, target);
  const platformPresets = exportPresets(project).filter((p) => (target === "mobile" ? MOBILE_PLATFORMS.has(p.platform) : target === "web" && p.platform === "Web"));

  // ---- renderer ---------------------------------------------------------------------------------------------
  if (target === "mobile" && runs === "forward_plus") {
    out.push({ id: "target/renderer-not-for-target", severity: ctx.is3d ? "high" : "medium", category: "settings", title: "Phones run this project with Forward+", detail: "rendering/renderer/rendering_method.mobile is set to forward_plus, so Android and iOS use Forward+, which Godot describes as not suitable for older devices or mobile: a higher base cost per frame than the Mobile renderer. Set it back to mobile (its default) or gl_compatibility for low-end phones.", evidence: [{ setting: "rendering/renderer/rendering_method.mobile", now: runs, set: "mobile" }, ...presetEvidence(platformPresets)], fix: null, risk: "visual" });
  } else if (target === "web" && runs !== "gl_compatibility") {
    out.push({ id: "target/renderer-not-for-target", severity: "high", category: "settings", title: `The web build asks for ${RENDERERS[runs] ?? runs}`, detail: "Browsers run Godot through WebGL 2: the only renderer the web export supports is Compatibility (rendering_method.web accepts nothing else until WebGPU support exists). Remove rendering/renderer/rendering_method.web or set it to gl_compatibility.", evidence: [{ setting: "rendering/renderer/rendering_method.web", now: runs, set: "gl_compatibility" }, ...presetEvidence(platformPresets)], fix: null, risk: "none" });
  } else if (target === "vr" && main === "forward_plus" && ctx.is3d) {
    out.push({ id: "target/renderer-not-for-target", severity: "low", category: "settings", title: "A VR game on Forward+", detail: "Godot's XR documentation recommends the Mobile renderer for desktop VR and for standalone headsets: XR runs on Forward+ but it is not well optimized for it yet. Try rendering_method mobile and compare with optimizer_bench.", evidence: [{ setting: "rendering/renderer/rendering_method", now: main, set: "mobile" }], fix: null, risk: "visual" });
  }
  if (runs !== main && (target === "mobile" || target === "web") && RENDERERS[runs]) {
    const missing = ctx.is3d ? missingEffects(project, ctx, runs) : [];
    const effects = new Set(missing.map((m) => m.effect)).size;
    out.push({
      id: "target/renderer-differs",
      severity: missing.length ? "medium" : "info",
      category: "settings",
      title: effects ? `${effects} ${effects === 1 ? "effect does" : "effects do"} nothing on ${target}: it runs ${RENDERERS[runs]}, the editor ${RENDERERS[main] ?? main}` : `On ${target} the game runs ${RENDERERS[runs]}, not ${RENDERERS[main] ?? main}`,
      detail: `Godot picks the renderer per platform through feature overrides (rendering_method.${target === "web" ? "web" : "mobile"}), so what you see and measure in the editor is not what players get. ${missing.length ? `${RENDERERS[runs]} does not draw the effects listed: the scenes look different there, and the desktop numbers include their cost. ` : ""}Run the game with \`--rendering-method ${runs}\` (or set rendering_method to it while developing) to see and benchmark the ${target} renderer.`,
      evidence: [{ setting: "rendering/renderer/rendering_method", now: main, [target]: runs }, ...missing.slice(0, 9)],
      fix: null,
      risk: "visual",
    });
  }

  // ---- textures ---------------------------------------------------------------------------------------------
  const need = etc2Need(project, target);
  if (need) {
    out.push({ id: "target/etc2-astc-off", severity: need.severity, category: "memory", title: "ETC2/ASTC texture import is off", detail: `${need.why} Godot checks rendering/textures/vram_compression/import_etc2_astc before it exports; with it on, the importer also writes the ETC2/ASTC copies of every VRAM-compressed texture (re-import after). The settings fix turns it on.`, evidence: [{ setting: "rendering/textures/vram_compression/import_etc2_astc", now: project.setting("rendering/textures/vram_compression/import_etc2_astc") ?? false, set: true }, ...presetEvidence(need.presets)], fix: { fix: "settings" }, risk: "reimport" });
  }
  if (target === "mobile") {
    // process/size_limit caps a texture at import (0 = no cap); a cap of 2048 or less already does the job.
    const capped = (t) => {
      const limit = project.importOf(t.path)?.param("process/size_limit") ?? 0;
      return limit > 0 && limit <= 2048;
    };
    const big = textureInventory(project).filter((t) => Math.max(t.width, t.height) > 2048 && !capped(t));
    if (big.length) {
      big.sort((a, b) => b.vram - a.vram);
      const mb = (b) => Math.round((b / 1048576) * 10) / 10;
      // The textures fix caps only what it edits (fixTextures): imported with the texture importer, used in 3D.
      const fixable = big.some((t) => t.imported && t.in3d && t.importer === "texture");
      const direct = big.filter((t) => t.direct).length;
      const fresh = big.filter((t) => !t.direct && !t.imported).length;
      const all = direct === big.length;
      const what = [
        direct ? ` ${all ? (direct === 1 ? "It is a DDS or KTX file" : "They are DDS or KTX files") : direct === 1 ? "One is a DDS or KTX file" : `${direct} are DDS or KTX files`}: Godot loads those as they are, with no import settings, so export ${direct === 1 ? "it" : "them"} again at 2048 pixels or less.` : "",
        all ? "" : ` Cap ${direct ? "the others" : "them"} with process/size_limit = 2048 in the import settings${fixable ? " (the textures fix does it for imported textures on 3D materials; re-import after)" : ""}, or split them.`,
        fresh ? ` ${fresh === 1 ? "One has" : `${fresh} have`} no .import file yet: import the project first (godot --headless --import), then cap ${fresh === 1 ? "it" : "them"}.` : "",
      ].join("");
      out.push({ id: "target/mobile-texture-size", severity: big.some((t) => Math.max(t.width, t.height) > 4096) ? "medium" : "low", category: "memory", title: `${big.length} textures are larger than 2048 pixels on a phone build`, detail: `On phones the GPU shares memory with the CPU and the OS, and a phone screen rarely shows more than 2048 texels of one texture across. A 4096 texture costs four times the memory of a 2048 one.${what}`, evidence: big.slice(0, 8).map((t) => ({ file: t.path, size: `${t.width}x${t.height}`, vram_mb: mb(t.vram), in3d: t.in3d })), metric: { textures: big.length, vram_mb: mb(big.reduce((a, t) => a + t.vram, 0)) }, fix: fixable ? { fix: "textures", size_limit: 2048 } : null, risk: "visual" });
    }
  }

  // ---- lights per mesh --------------------------------------------------------------------------------------
  // Mobile: 8 omni and 8 spot lights per mesh (MAX_RDL_CULL); Compatibility: rendering/limits/opengl/max_lights_per_object.
  if (ctx.is3d && (runs === "mobile" || runs === "gl_compatibility")) {
    const limit = runs === "mobile" ? 8 : (project.setting("rendering/limits/opengl/max_lights_per_object") ?? 8);
    const crowded = crowdedMeshes(ctx, limit);
    if (crowded.length) {
      out.push({ id: "target/lights-per-mesh", severity: "medium", category: "shadows", title: `${crowded.length} meshes are reached by more than ${limit} omni or spot lights (${RENDERERS[runs]} limit)`, detail: `${runs === "mobile" ? "The Mobile renderer applies at most 8 omni and 8 spot lights to each mesh" : `Compatibility applies at most ${limit} omni and ${limit} spot lights to each mesh (rendering/limits/opengl/max_lights_per_object)`}, picked by box overlap: past that, lights flicker in and out as the camera moves. A large mesh (ground, a long wall, one MultiMesh for a whole area) collects every light over it. Split such meshes into pieces, give lights a distance fade (the lights fix), or bake static lights into a LightmapGI.`, evidence: crowded.slice(0, 8), metric: { meshes: crowded.length, limit }, fix: null, risk: "visual" });
    }
  }

  // ---- web --------------------------------------------------------------------------------------------------
  if (target === "web" && ctx.is3d) {
    const occluders = (ctx.scenes ?? []).flatMap((s) => s.flat.objects.filter((o) => o.kind === "occluder").map((o) => ({ scene: s.scene, node: o.path })));
    if (occluders.length || project.setting("rendering/occlusion_culling/use_occlusion_culling") === true) {
      out.push({ id: "target/web-occluders-ignored", severity: "info", category: "culling", title: "Occlusion culling does not exist in the web build", detail: "Godot's web export templates are built without the raycast module (it needs too much memory), so OccluderInstance3D nodes and use_occlusion_culling do nothing there. Visibility ranges and mesh LODs still work; custom templates built with module_raycast_enabled=yes bring occlusion culling back.", evidence: occluders.length ? occluders.slice(0, 6) : [{ setting: "rendering/occlusion_culling/use_occlusion_culling", now: true }], fix: null, risk: "none" });
    }
  }

  // ---- Steam Deck -------------------------------------------------------------------------------------------
  if (target === "steamdeck" && ctx.is3d && runs === "forward_plus" && !ctx.hasQualityKit) {
    const mode = project.setting("rendering/scaling_3d/mode") ?? 0;
    const scale = project.setting("rendering/scaling_3d/scale") ?? 1;
    if ((mode === 0 || mode === 5) && scale >= 1) {
      out.push({ id: "target/steamdeck-native-resolution", severity: "low", category: "settings", title: "Renders 3D at the Steam Deck's full 1280x800 with no upscaler", detail: "The Deck has a small integrated GPU, and pixel cost is the largest part of a Forward+ frame. FSR 1 (rendering/scaling_3d/mode = 1) at scale 0.77 draws 59% of the pixels and sharpens the result; FSR 2 (mode 2) also replaces TAA. GOQuality's tiers set scale and upscaler together, and GOGovernor moves the scale to hold the frame rate.", evidence: [{ setting: "rendering/scaling_3d/mode", now: mode }, { setting: "rendering/scaling_3d/scale", now: scale }], fix: { fix: "install" }, risk: "visual" });
    }
  }

  // ---- VR ---------------------------------------------------------------------------------------------------
  if (target === "vr" && ctx.is3d) {
    const taa = project.setting("rendering/anti_aliasing/quality/use_taa") === true;
    const mode = project.setting("rendering/scaling_3d/mode") ?? 0;
    if (taa || mode === 2 || mode === 4) {
      out.push({ id: "target/vr-temporal-aa", severity: "medium", category: "settings", title: "Temporal anti-aliasing in a VR game", detail: "TAA, FSR 2 and MetalFX temporal build each frame from the last ones. A headset camera never stops moving, and Godot notes that its TAA ghosts on particles and skinned meshes in motion; TAA only exists in Forward+, which the XR docs do not recommend for VR. Use MSAA 2x or 4x (rendering/anti_aliasing/quality/msaa_3d) instead; on PC runtimes MSAA turns OpenXR foveation off, so choose one there.", evidence: [taa ? { setting: "rendering/anti_aliasing/quality/use_taa", now: true } : { setting: "rendering/scaling_3d/mode", now: mode }], fix: null, risk: "visual" });
    }
    const fov = project.setting("xr/openxr/foveation_level") ?? 0;
    const msaa = project.setting("rendering/anti_aliasing/quality/msaa_3d") ?? 0;
    if (fov > 0 && msaa > 0) {
      out.push({ id: "target/vr-foveation-with-msaa", severity: "info", category: "settings", title: "OpenXR foveation is off on PC while MSAA is on", detail: "Godot disables foveated rendering on every platform but Android when msaa_3d is enabled. On a standalone headset both work; on PC VR choose foveation (more speed) or MSAA (cleaner edges).", evidence: [{ setting: "xr/openxr/foveation_level", now: fov }, { setting: "rendering/anti_aliasing/quality/msaa_3d", now: msaa }], fix: null, risk: "none" });
    }
  }
  return out;
}

export const EXPLAIN = {
  targets: {
    title: "Target hardware: phones, web, Steam Deck, VR",
    findings: ["target/"],
    text: "Pass target (or set it in gameoptimizer.json) and the audit checks what changes on that hardware; desktop adds nothing. Renderer: Godot reads rendering_method through feature overrides, so Android and iOS run rendering_method.mobile (default Mobile) and the web runs rendering_method.web (only Compatibility exists there). Effects the target's renderer lacks are listed: Mobile has no SDFGI, SSAO, SSIL, SSR, volumetric fog, VoxelGI, TAA or FSR; Compatibility has no SDFGI, SSIL, SSR, volumetric fog, VoxelGI, decals, TAA, FSR or FXAA/SMAA. Mobile applies 8 omni and 8 spot lights per mesh, Compatibility max_lights_per_object (8): a big ground mesh under many lamps flickers. Android and iOS exports, and web exports for mobile browsers, are refused without rendering/textures/vram_compression/import_etc2_astc; the settings fix turns it on for mobile and VR. Phones: textures past 2048 pixels. Web: no occlusion culling in the stock templates. Steam Deck: 3D at native 1280x800 without FSR. VR: temporal AA smears with head motion; OpenXR foveation (level High, dynamic, and rendering/vrs/mode XR on Mobile and Forward+) is written by the settings fix and is off on PC runtimes while MSAA is on. export_presets.cfg is read as evidence (Android, iOS, Web presets), never to change the target.",
    check: "Benchmark with the renderer the target runs (`--rendering-method mobile` or `gl_compatibility`), ideally on the device. After the settings fix with import_etc2_astc, re-import so the ETC2/ASTC copies exist before exporting.",
  },
};
