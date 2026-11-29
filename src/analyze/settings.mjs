// Project settings rules. Every path and default here was checked against the Godot 4.7 class reference.
import { parseSections } from "../godot/tscn.mjs";
import { targetSettings, targetRenderer } from "./targets.mjs";
import { physicsCallsOutsidePhysics } from "./scripts.mjs";

// texture_filter values that ask for anisotropic filtering. BaseMaterial3D.TextureFilter (StandardMaterial3D,
// ORMMaterial3D, SpriteBase3D, Label3D): 4 and 5. CanvasItem.TextureFilter (CanvasItem, CanvasTexture) and
// VisualShaderNodeTextureParameter.TextureFilter: 5 and 6. Decal and light projector filters: 4 and 5.
const ANISO_3D = new Set(["StandardMaterial3D", "ORMMaterial3D", "Sprite3D", "AnimatedSprite3D", "Label3D"]);
const ANISO_HINT = /\bfilter_(?:nearest|linear)_mipmap_anisotropic\b/;

/**
 * The first place the project asks for anisotropic filtering, or null. Only there does
 * rendering/textures/default_filters/anisotropic_filtering_level change anything: materials, sprites, shaders and
 * the decal and projector filters default to mipmaps without it (BaseMaterial3D.texture_filter = 3, a spatial
 * shader's default sampler is FILTER_LINEAR_MIPMAP, and the glTF and FBX importers never set an anisotropic filter).
 */
export function anisotropicUse(project) {
  for (const key of ["rendering/textures/decals/filter", "rendering/textures/light_projectors/filter"]) {
    const v = project.setting(key);
    if (v === 4 || v === 5) return { setting: key, value: v };
  }
  for (const f of project.ext(".gdshader", ".gdshaderinc")) if (ANISO_HINT.test(project.text(f) ?? "")) return { file: f };
  for (const f of project.ext(".tres", ".tscn")) {
    const text = project.text(f);
    if (!text || !/texture_filter|_mipmap_anisotropic/.test(text)) continue;
    const sections = parseSections(text);
    const head = sections.find((x) => x.tag === "gd_resource");
    for (const sec of sections) {
      const type = sec.tag === "resource" ? head?.attrs.type : sec.attrs.type;
      if (!type) continue; // a node of an instanced scene: its class is not in this file
      if (type === "Shader" && ANISO_HINT.test(sec.rawOf("code") ?? "")) return { file: f, resource: type };
      const v = sec.get("texture_filter");
      if (typeof v !== "number" || !(ANISO_3D.has(type) ? v === 4 || v === 5 : v === 5 || v === 6)) continue;
      return { file: f, ...(sec.tag === "node" ? { node: String(sec.attrs.name) } : { resource: type }), texture_filter: v };
    }
  }
  return null;
}

/** Settings the `settings` fix writes: safe for any 3D project, no visible change unless noted. ctx.target adds the target's own. */
export function recommendedSettings(project, ctx = {}) {
  const rec = [];
  const cur = (p) => project.setting(p);
  const is3d = ctx.is3d !== false;
  const target = ctx.target ?? "desktop";
  const openWorld = !!ctx.openWorld;
  const want = (path, value, why, { when = true, visual = false } = {}) => {
    if (!when) return;
    const now = cur(path);
    if (JSON.stringify(now) === JSON.stringify(value)) return;
    rec.push({ path, value, current: now === undefined ? null : now, why, visual });
  };
  // Target settings apply to 2D games too: an Android export needs ETC2/ASTC whatever it draws.
  for (const t of targetSettings(project, target)) want(t.path, t.value, t.why, { visual: t.visual });
  if (!is3d) return rec;
  const rd = targetRenderer(project, target) !== "gl_compatibility";
  // The stock web templates are built without occlusion culling (no raycast module).
  want("rendering/occlusion_culling/use_occlusion_culling", true, "Occluders do nothing while this is off. It costs nothing without occluders, and lets baked ones hide what is behind buildings and terrain.", { when: cur("rendering/occlusion_culling/use_occlusion_culling") !== true && target !== "web" });
  want("rendering/textures/vram_compression/import_s3tc_bptc", true, "Needed for VRAM-compressed textures on desktop.", { when: cur("rendering/textures/vram_compression/import_s3tc_bptc") !== true && ctx.exportsDesktop !== false });
  // The level only applies where a material, sprite, shader or the decal and projector filters ask for anisotropic.
  const aniso = (cur("rendering/textures/default_filters/anisotropic_filtering_level") ?? 2) < 3 && target !== "mobile" ? anisotropicUse(project) : null;
  want("rendering/textures/default_filters/anisotropic_filtering_level", 4, `16x anisotropic filtering for the textures that use it (${aniso?.file ?? aniso?.setting}): they stay sharp at grazing angles. Nearly free on desktop GPUs.`, { when: !!aniso, visual: true });
  want("rendering/anti_aliasing/quality/use_debanding", true, "Removes the banding in skies and fog gradients for almost nothing.", { when: rd && cur("rendering/anti_aliasing/quality/use_debanding") !== true, visual: true });
  // Not physics/3d/run_on_separate_thread: Godot's docs say it "restricts API access to only physics process", so it
  // can break scripts. It is its own finding, with risk gameplay (analyzeSettings).
  want("physics/3d/physics_engine", "Jolt Physics", "Jolt is several times faster than Godot Physics with many bodies and is the default for new projects.", { when: (cur("physics/3d/physics_engine") ?? "DEFAULT") === "DEFAULT" && ctx.manyBodies && versionAtLeast(project, 4, 4) });
  want("rendering/limits/spatial_indexer/threaded_cull_minimum_instances", 500, "Culling goes multithreaded from this many instances; open worlds are always past it.", { when: openWorld && (cur("rendering/limits/spatial_indexer/threaded_cull_minimum_instances") ?? 1000) > 500 });
  want("rendering/mesh_lod/lod_change/threshold_pixels", 1.0, "Above 1 pixel the automatic mesh LODs visibly pop; the quality tiers change this per tier at run time instead.", { when: (cur("rendering/mesh_lod/lod_change/threshold_pixels") ?? 1) > 4 });
  return rec;
}

function versionAtLeast(project, major, minor) {
  const v = project.engineVersion;
  if (!v) return true;
  const [a, b] = v.split(".").map(Number);
  return a > major || (a === major && b >= minor);
}

const ON_TARGET = { mobile: "phones and tablets", web: "the web", steamdeck: "the Steam Deck", vr: "VR headsets" };
const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}` : list[0]);

/** What settings/recommended is about: a 3D game (open world or not) or, for a 2D game, only the target's needs. */
function recommendedDetail(rec, ctx, is3d) {
  const on = ON_TARGET[ctx.target] ? ` on ${ON_TARGET[ctx.target]}` : "";
  const what = is3d ? `Safe engine settings for a 3D game${ctx.openWorld ? " with an open world" : ""}${on}.` : `Settings a game needs${on || " on its target hardware"}, 2D or 3D.`;
  const looks = rec.filter((r) => r.visual).map((r) => r.path.slice(r.path.lastIndexOf("/") + 1));
  const look = !looks.length ? "None of them changes how the game looks." : looks.length === rec.length ? "Each of them changes how the game looks; the reasons say how." : `${and(looks)} change${looks.length === 1 ? "s" : ""} how the game looks; the others do not.`;
  return `${what} ${look}`;
}

export function analyzeSettings(project, ctx = {}) {
  const out = [];
  const cur = (p) => project.setting(p);
  const is3d = ctx.is3d !== false;
  const rec = recommendedSettings(project, ctx);
  if (rec.length) {
    out.push({
      id: "settings/recommended",
      severity: "medium",
      category: "settings",
      title: `${rec.length} project settings hold the game back`,
      detail: recommendedDetail(rec, ctx, is3d),
      evidence: rec.map((r) => ({ setting: r.path, now: r.current, set: r.value, why: r.why, ...(r.visual ? { visual: true } : {}) })),
      fix: { fix: "settings" },
      risk: rec.some((r) => r.visual) ? "visual-safe" : "safe",
    });
  }
  if (!is3d) return out;
  // The physics thread: worth it with many bodies, but only physics process may then use the physics server's state
  // (GodotPhysicsServer3D and JoltPhysicsServer3D::space_get_direct_state and body_get_direct_state return null with
  // an error outside the sync window around physics process). Quiet when a script uses it anywhere else.
  if (ctx.manyBodies && cur("physics/3d/run_on_separate_thread") !== true && physicsCallsOutsidePhysics(project).length === 0) {
    const jolt = cur("physics/3d/physics_engine") === "Jolt Physics" || rec.some((r) => r.path === "physics/3d/physics_engine");
    out.push({
      id: "physics/run-on-separate-thread",
      severity: "low",
      category: "physics",
      title: "3D physics steps on the main thread in a scene with 200 or more bodies",
      detail: `physics/3d/run_on_separate_thread moves the physics step to its own thread, off the main thread's frame time. Godot's docs: it "restricts API access to only physics process". Outside it (in _process, _input, a timer or a button handler) direct_space_state and body_get_direct_state then return null with an error ("Space state is inaccessible right now", "Body state is inaccessible right now"), so ray and shape queries from there fail. No script of this project makes such calls outside _physics_process. The settings fix leaves it alone because it changes what the game's code may do: set it by hand, play the game and watch the debugger for those errors.${jolt ? " With Jolt Physics, errors and warnings then name nodes as <unknown>." : ""}`,
      evidence: [{ setting: "physics/3d/run_on_separate_thread", now: cur("physics/3d/run_on_separate_thread") ?? null, set: true }],
      fix: null,
      gain: "the physics step leaves the main thread's frame time",
      risk: "gameplay",
    });
  }
  const scale = cur("rendering/scaling_3d/scale") ?? 1;
  const mode = cur("rendering/scaling_3d/mode") ?? 0;
  const msaa = cur("rendering/anti_aliasing/quality/msaa_3d") ?? 0;
  const taa = cur("rendering/anti_aliasing/quality/use_taa") === true;
  const w = cur("display/window/size/viewport_width") ?? 1152;
  const h = cur("display/window/size/viewport_height") ?? 648;
  if (msaa >= 2 && (taa || mode === 2)) out.push({ id: "settings/msaa-with-temporal-aa", severity: "medium", category: "settings", title: "MSAA and temporal anti-aliasing are both on", detail: "MSAA 4x multiplies the cost of every pixel edge and FSR2/TAA already resolve the same edges. Use one: FSR2 or TAA for an open world with foliage, MSAA for clean geometry.", fix: null, risk: "visual" });
  if (msaa >= 3) out.push({ id: "settings/msaa-8x", severity: "medium", category: "settings", title: "MSAA 8x", detail: "8x costs far more than 4x for a difference few players can see. The quality tiers use 4x at most.", fix: null, risk: "visual" });
  if (w * h >= 2560 * 1440 && scale >= 1 && mode === 0 && !ctx.hasQualityKit) {
    out.push({ id: "settings/native-high-resolution", severity: "medium", category: "settings", title: `Renders 3D at ${w}x${h} with no upscaler`, detail: "Pixel cost is the largest part of a Forward+ frame. FSR2 at 67% scale draws 45% of the pixels and reconstructs the rest; it also anti-aliases. GOQuality's tiers set scale, upscaler and sharpness together, and GOGovernor moves the scale at run time to hold the frame rate.", fix: { fix: "install" }, risk: "visual" });
  }
  const ticks = cur("physics/common/physics_ticks_per_second") ?? 60;
  if (ticks > 60 && cur("physics/common/physics_interpolation") === true) out.push({ id: "settings/high-physics-tick", severity: "low", category: "physics", title: `${ticks} physics ticks per second with interpolation on`, detail: "Physics interpolation already makes 60 ticks look smooth at any frame rate; every extra tick runs all _physics_process code and the physics step again. Keep the high rate only if the simulation itself needs it (fast vehicles, flight models).", fix: null, risk: "gameplay" });
  if ((cur("display/window/vsync/vsync_mode") ?? 1) === 0 && (cur("application/run/max_fps") ?? 0) === 0) out.push({ id: "settings/uncapped-fps", severity: "low", category: "settings", title: "V-Sync off and no frame cap", detail: "The GPU runs flat out in menus and light scenes: heat, fan noise and uneven frame pacing. Set application/run/max_fps or let GOQuality apply the player's choice.", fix: null, risk: "none" });
  const atlas = cur("rendering/lights_and_shadows/positional_shadow/atlas_size") ?? 4096;
  if (atlas > 8192) out.push({ id: "settings/shadow-atlas-size", severity: "low", category: "shadows", title: `Positional shadow atlas of ${atlas}`, detail: "16384 is 1 GB of depth at 32 bits. 4096 with 16 bits is enough for most scenes; raise it per tier.", fix: null, risk: "visual" });
  if (project.renderer === "gl_compatibility" && ctx.openWorld) out.push({ id: "settings/compatibility-renderer", severity: "info", category: "settings", title: "Compatibility renderer", detail: "No clustered lighting, FSR2, SDFGI, volumetric fog or pipeline precompilation here. Fine for low-end targets; a heavy open world on desktop wants Forward+.", fix: null, risk: "none" });
  return out;
}
