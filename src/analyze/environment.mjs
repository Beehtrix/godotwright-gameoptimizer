// Environment rules: screen effects and GI that cost the same on every GPU, the froxel buffer of volumetric fog,
// SSR ray marching and VoxelGI grids. Every property, default, enum value and setting path here was checked
// against the Godot 4.7 class reference and the engine source from 4.3-stable to master.
import { ResourceFile } from "../godot/tscn.mjs";
import { refId, isCall } from "../godot/variant.mjs";
import { eachNode } from "./physics.mjs";

const mb = (b) => Math.round(b / 1048576);

// The effects GOQuality switches per tier (quality_tiers.json: off on low, only volumetric fog on medium) and
// GOGovernor drops first when frames run long. SSAO and glow are cheaper and stay on in every tier.
const COSTLY = [
  { key: "ssr_enabled", name: "ssr" },
  { key: "ssil_enabled", name: "ssil" },
  { key: "volumetric_fog_enabled", name: "volumetric_fog" },
  { key: "sdfgi_enabled", name: "sdfgi" },
];
const SSR_STEPS_DEFAULT = 64; // Environment.ssr_max_steps
const FOG_DEFAULT = 64; // rendering/environment/volumetric_fog/volume_size and volume_depth
const VOXEL_SUBDIV_512 = 3; // VoxelGI.Subdiv.SUBDIV_512
const VOXEL_SUBDIV_DEFAULT = 1; // SUBDIV_128

/** The renderer the target hardware runs: web and mobile have their own overrides of rendering_method. */
export function renderer(project, target) {
  if (target === "web") return project.setting("rendering/renderer/rendering_method.web") ?? "gl_compatibility";
  if (target === "mobile") return project.setting("rendering/renderer/rendering_method.mobile") ?? "mobile";
  return project.renderer;
}

/** A sub_resource or a text .tres that a property points to: {key, type, file, section}. */
function resolveResource(project, cache, sc, scenePath, value) {
  const id = refId(value);
  if (id === null) return null;
  if (value.$ === "SubResource") {
    const sub = sc.file.sub.get(id);
    return sub ? { key: `${scenePath}::${id}`, type: String(sub.attrs.type), file: scenePath, section: sub } : null;
  }
  const ext = sc.file.ext.get(id);
  const path = ext ? project.resolveExt(ext.attrs) : null;
  return path ? loadTres(project, cache, path) : null;
}

function loadTres(project, cache, path) {
  if (cache.has(path)) return cache.get(path);
  let out = null;
  const text = /\.tres$/i.test(path) ? project.text(path) : null;
  if (text) {
    const f = new ResourceFile(text);
    const section = f.sections.find((s) => s.tag === "resource");
    if (section) out = { key: path, type: String(f.head?.attrs.type ?? ""), file: path, section };
  }
  cache.set(path, out);
  return out;
}

/**
 * Every Environment the project's scenes use, through WorldEnvironment.environment, Camera3D.environment or the
 * fallback rendering/environment/defaults/default_environment: [{key, file, section, users: [{file, node}]}].
 */
export function environmentsInUse(project, world) {
  const cache = new Map();
  const envs = new Map();
  const use = (res, user) => {
    if (!res || res.type !== "Environment") return;
    if (!envs.has(res.key)) envs.set(res.key, { ...res, users: [] });
    envs.get(res.key).users.push(user);
  };
  for (const f of project.ext(".tscn")) {
    if (f.startsWith("addons/")) continue;
    const sc = world.scene(f);
    if (!sc) continue;
    for (const node of sc.nodes.list) {
      if (node.type && node.type !== "WorldEnvironment" && node.type !== "Camera3D") continue;
      if (!node.section.has("environment")) continue; // override sections of instanced ones count too
      use(resolveResource(project, cache, sc, f, node.section.get("environment")), { file: f, node: node.path });
    }
  }
  const fallback = project.setting("rendering/environment/defaults/default_environment");
  if (typeof fallback === "string" && fallback) {
    const path = fallback.startsWith("uid://") ? project.uidPath(fallback) : project.rel(fallback);
    if (path) use(loadTres(project, cache, path), { file: "project.godot", setting: "rendering/environment/defaults/default_environment" });
  }
  return [...envs.values()];
}

/** Environment keys whose SDFGI world/sdfgi-open-world already reports (same test as src/analyze/world.mjs). */
function sdfgiReported(project, world, scenes) {
  const keys = new Set();
  const cache = new Map();
  for (const { flat, summary } of scenes ?? []) {
    if (!flat || !summary || summary.meshInstances + summary.multimeshes + summary.lights === 0) continue;
    const extent = summary.extent ? Math.max(summary.extent[0], summary.extent[2]) : 0;
    const env = flat.objects.find((o) => o.kind === "environment");
    if (!env?.sdfgi || extent <= 300) continue;
    const sc = world.scene(env.scene);
    const section = sc?.nodes.byPath.get(env.local)?.section;
    const res = section && resolveResource(project, cache, sc, env.scene, section.get("environment"));
    if (res) keys.add(res.key);
  }
  return keys;
}

const where = (e) => ({ file: e.file, ...(e.file !== e.key ? { resource: e.key } : {}), used_by: e.users.slice(0, 3).map((u) => (u.node ? `${u.file}:${u.node}` : `${u.file}:${u.setting}`)) });

/** The cell grid of a VoxelGI (VoxelGI::get_estimated_cell_size): the longest axis gets 64 << subdiv cells. */
export function voxelGrid(size, subdiv) {
  const cells = 1 << (6 + subdiv);
  const longest = size.indexOf(Math.max(...size));
  return size.map((s, i) => {
    if (i === longest) return cells;
    let n = cells;
    let axis = size[longest];
    while (axis / 2 >= s && n > 1) {
      axis /= 2;
      n >>= 1;
    }
    return n;
  });
}

/** GPU memory of a baked VoxelGI: an RGBA8 3D texture with a mip per octree level, plus an R8 distance field. */
export function voxelBytes(grid, subdiv) {
  let bytes = grid[0] * grid[1] * grid[2]; // distance field
  for (let level = 0; level <= 6 + subdiv; level++) bytes += Math.max(1, grid[0] >> level) * Math.max(1, grid[1] >> level) * Math.max(1, grid[2] >> level) * 4;
  return bytes;
}

export function analyze(project, ctx) {
  const out = [];
  const world = ctx.world;
  if (!world || renderer(project, ctx.target) !== "forward_plus") return out; // these effects and VoxelGI are Forward+ only
  const envs = environmentsInUse(project, world);
  const flag = (e, k) => e.section.get(k) === true;

  // ---- costly effects without tiers -----------------------------------------------------------------------------
  if (!ctx.hasQualityKit) {
    const reported = sdfgiReported(project, world, ctx.scenes);
    const heavy = [];
    for (const e of envs) {
      const on = COSTLY.filter((c) => flag(e, c.key) && !(c.name === "sdfgi" && reported.has(e.key))).map((c) => c.name);
      if (on.length >= 2) heavy.push({ e, on });
    }
    if (heavy.length) {
      const most = Math.max(...heavy.map((h) => h.on.length));
      out.push({
        id: "environment/expensive-effects",
        severity: most >= 3 ? "medium" : "low",
        category: "post-processing",
        title: `${heavy.length === 1 ? "An environment turns" : `${heavy.length} environments turn`} on ${most} of the costliest screen effects, with no quality tiers`,
        detail:
          "SSR, SSIL, volumetric fog and SDFGI each add their own GPU passes to every frame, and together they are one fixed cost for every GPU: what runs at 60 fps on the machine they were tuned on does not on integrated or older graphics. The quality tiers of GOQuality switch them per tier (all four off on low, only volumetric fog on medium, as authored from high up) and GOGovernor turns volumetric fog, SSR and SSIL off first when frames run long. A tier never turns on an effect the environment does not use.",
        evidence: heavy.slice(0, 10).map((h) => ({ ...where(h.e), effects: h.on })),
        metric: { environments: heavy.length, most_effects: most },
        fix: { fix: "install" },
        gain: "the low and medium tiers drop these passes; the frame cost follows the player's GPU",
        risk: "none",
      });
    }

    // ---- volumetric fog froxel buffer ---------------------------------------------------------------------------
    const fogEnvs = envs.filter((e) => flag(e, "volumetric_fog_enabled"));
    const size = project.setting("rendering/environment/volumetric_fog/volume_size") ?? FOG_DEFAULT;
    const depth = project.setting("rendering/environment/volumetric_fog/volume_depth") ?? FOG_DEFAULT;
    // The buffer is size * ratio by size / ratio by depth froxels (render_forward_clustered.cpp): size² * depth.
    const factor = (size * size * depth) / FOG_DEFAULT ** 3;
    if (fogEnvs.length && (size > FOG_DEFAULT || depth > FOG_DEFAULT) && factor >= 2) {
      out.push({
        id: "environment/volumetric-fog-resolution",
        severity: factor >= 8 ? "medium" : "low",
        category: "post-processing",
        title: `Volumetric fog buffer of ${size}x${size}x${depth} froxels, ${Math.round(factor * 10) / 10} times the default`,
        detail: `Volumetric fog is computed in a froxel buffer of about volume_size² x volume_depth cells, every frame, and every cell runs the fog, light and FogVolume work (then the filter, when use_filter is on). The project raises rendering/environment/volumetric_fog/volume_size to ${size} and volume_depth to ${depth} (the default is 64 and 64). Lower them back, keep Environment.volumetric_fog_length short for detail, or let the quality tiers set the buffer per tier (48 on low and medium, 64 on high, up to 128 on cinematic).`,
        evidence: [{ file: "project.godot", setting: "rendering/environment/volumetric_fog/volume_size", value: size }, { file: "project.godot", setting: "rendering/environment/volumetric_fog/volume_depth", value: depth }, ...fogEnvs.slice(0, 4).map(where)],
        metric: { froxels: size * size * depth, times_default: Math.round(factor * 10) / 10 },
        fix: { fix: "install" },
        gain: "the fog compute passes shrink with the froxel count",
        risk: "visual",
      });
    }
  }

  // ---- SSR ray march length ---------------------------------------------------------------------------------------
  const longSsr = envs.filter((e) => flag(e, "ssr_enabled") && (e.section.get("ssr_max_steps") ?? SSR_STEPS_DEFAULT) > 2 * SSR_STEPS_DEFAULT);
  if (longSsr.length) {
    const steps = Math.max(...longSsr.map((e) => e.section.get("ssr_max_steps")));
    out.push({
      id: "environment/ssr-max-steps",
      severity: "low",
      category: "post-processing",
      title: `Screen-space reflections march up to ${steps} steps per pixel`,
      detail: `ssr_max_steps is ${steps} (the default is ${SSR_STEPS_DEFAULT}): every reflective pixel can take that many steps through the depth buffer, every frame, and the quality tiers do not change it. A ray stops at its first hit, so the rays that find nothing take every step. Keep it at 64 or below; reflection probes cover what SSR misses.`,
      evidence: longSsr.slice(0, 10).map((e) => ({ ...where(e), ssr_max_steps: e.section.get("ssr_max_steps") })),
      metric: { environments: longSsr.length, max_steps: steps },
      fix: null,
      risk: "visual",
    });
  }

  // ---- VoxelGI at 512 subdivisions --------------------------------------------------------------------------------
  for (const s of ctx.scenes ?? []) {
    const gis = [];
    eachNode(world, s.scene, (n) => {
      if (n.type !== "VoxelGI") return;
      const subdiv = typeof n.prop("subdiv") === "number" ? n.prop("subdiv") : VOXEL_SUBDIV_DEFAULT;
      if (subdiv !== VOXEL_SUBDIV_512) return;
      const v = n.prop("size");
      const size = isCall(v, "Vector3") ? v.args : [20, 20, 20];
      const grid = voxelGrid(size, subdiv);
      gis.push({ file: n.file, node: n.path, grid, bytes: voxelBytes(grid, subdiv), baked: n.prop("data") != null });
    });
    if (!gis.length) continue;
    const total = gis.reduce((a, g) => a + g.bytes, 0);
    out.push({
      scene: s.scene,
      id: "environment/voxelgi-subdiv-512",
      severity: total >= 512 * 1048576 || gis.length >= 3 ? "medium" : "low",
      category: "gi",
      title: `${gis.length} VoxelGI at 512 subdivisions (about ${mb(total)} MB of GPU memory)`,
      detail: "512 is the slowest VoxelGI setting; the Godot docs warn it can stall lower-end GPUs. Each baked VoxelGI is uploaded as a 3D texture of its cell grid, 4 bytes a cell with a mip per level plus a 1-byte distance field, so the memory grows with the cube of the subdivision: 128 is 1/64 of 512. Use 128 or 256, split a large area into smaller VoxelGI nodes, or bake a LightmapGI for static levels. The project setting rendering/global_illumination/gi/use_half_resolution renders the GI buffers at half resolution, which the docs call a significant gain.",
      evidence: gis.slice(0, 10).map((g) => ({ file: g.file, node: g.node, cells: g.grid.join("x"), mb: mb(g.bytes), baked: g.baked })),
      metric: { voxel_gi: gis.length, vram_mb: mb(total) },
      fix: null,
      risk: "visual",
    });
  }
  return out;
}

export const EXPLAIN = {
  environment: {
    title: "Screen effects, volumetric fog and GI in the Environment",
    findings: ["environment/"],
    text: "The Environment of a WorldEnvironment (or of a Camera3D, or the fallback in rendering/environment/defaults/default_environment) decides which full-screen passes run every frame. In Forward+ the costliest are SDFGI, SSIL, SSR and volumetric fog; Mobile and Compatibility ignore them. Their cost follows the pixel count and their own quality settings, not the scene, so a fixed set tuned on one GPU is too much for a weaker one. GOQuality (installed by optimizer_fix install) switches them per quality tier and never turns on an effect the environment does not use; GOGovernor turns volumetric fog, SSR and SSIL off first when the frame rate drops. Volumetric fog is computed in a froxel buffer of about volume_size² x volume_depth cells (rendering/environment/volumetric_fog/*, 64 and 64 by default): doubling both is 8 times the work. SSR marches up to ssr_max_steps steps per pixel (64 by default). A baked VoxelGI is a 3D texture of its cell grid, so its memory grows with the cube of subdiv: at 512 one VoxelGI can take hundreds of megabytes.",
    check: "optimizer_bench with tier low and tier ultra shows what the effects cost on this machine; optimizer_compare shows the picture per tier.",
  },
};
