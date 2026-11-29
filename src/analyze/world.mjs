// Rules over the flattened world: draw calls, instancing, visibility ranges, shadows, lights, physics, streaming.
import { aabbRadius, aabbCenter } from "../godot/variant.mjs";
import { hasOrigin } from "../fix/origin.mjs";
import { nonFiniteFinding } from "../world.mjs";

const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e4 ? Math.round(n / 1e3) + "k" : String(Math.round(n)));

/** The distance at which a sphere of radius r covers `pixels` of a 1080p screen with a 75° vertical field of view. */
export function distanceForPixels(radius, pixels = 6, fovDeg = 75, screenHeight = 1080) {
  const k = screenHeight / (2 * Math.tan((fovDeg * Math.PI) / 360));
  return (2 * radius * k) / pixels;
}

// What the fixes act on. The rules count with the same predicates, so running the step a finding points at settles it.

/** Shadow casters with a smaller radius (metres) stop casting in the ranges fix; world/tiny-shadow-casters counts them. */
export const TINY_SHADOW_RADIUS = 0.35;
/** The shortest visibility range the ranges fix writes (metres). */
export const MIN_RANGE = 30;
/** Omni lights up to this range move from cube to dual paraboloid shadows in the lights fix (`paraboloid`). */
export const PARABOLOID_MAX_RANGE = 25;

/** A mesh the ranges fix can edit: a node of its own in a scene file, not a mesh inside a placed model, not skinned. */
export const rangeable = (o) => o.kind === "mesh" && !!o.aabb && !o.modelPath && !o.skinned;

/** A shadowed omni light with cube shadows (OmniLight3D.SHADOW_CUBE = 1) that the lights fix switches to dual paraboloid. */
export const paraboloidCandidate = (l) => l.kind === "light" && l.type === "OmniLight3D" && !!l.shadow && l.shadowMode === 1 && l.range <= PARABOLOID_MAX_RANGE;

const sectionKey = (o) => `${o.scene}|${o.local}`;

/** The runtime kit file whose presence keeps world/sdfgi-open-world quiet: GOQuality switches SDFGI per tier. */
const QUALITY_KIT = "addons/gameoptimizer/go_quality.gd";
export const SDFGI_OPEN_WORLD = { id: "world/sdfgi-open-world", title: "SDFGI is on" };

/**
 * The environment object of a flattened scene that world/sdfgi-open-world speaks about (SDFGI on, the world wider
 * than 300 m), or null, whether or not the runtime kit is installed. The audit runs the world rules only for a scene
 * with meshes, multimeshes or lights.
 */
export function sdfgiOpenWorld(flat, summary) {
  if (!flat || !summary || summary.meshInstances + summary.multimeshes + summary.lights === 0) return null;
  const extent = summary.extent ? Math.max(summary.extent[0], summary.extent[2]) : 0;
  const env = flat.objects.find((o) => o.kind === "environment");
  return env?.sdfgi && extent > 300 ? env : null;
}

/**
 * The node sections the ranges fix edits, by scene file and node path. One section can be many objects (a scene
 * placed many times): it gets the largest radius of its objects, and its first object decides whether it already has
 * a range and casts shadows. Each entry: {o, r, hasRange}.
 */
export function rangeSections(flat) {
  const out = new Map();
  for (const o of flat.objects) {
    if (!rangeable(o)) continue;
    const key = sectionKey(o);
    const r = aabbRadius(o.aabb);
    const e = out.get(key);
    if (!e) out.set(key, { o, r, hasRange: o.visEnd > 0 });
    else if (r > e.r) e.r = r;
  }
  return out;
}

/** GOWorldPolicy is registered and on: it ranges and unshadows every mesh as it enters the tree, inside models too. */
export function worldPolicyOn(project) {
  const autoload = project?.setting?.("autoload/GOWorldPolicy");
  if (typeof autoload !== "string" || !/go_world_policy\.gd$/.test(autoload) || !project.exists("addons/gameoptimizer/go_world_policy.gd")) return false;
  try {
    // The policy reads this file with JSON.parse_string and keeps its defaults (enabled) when it is not a Dictionary.
    const p = JSON.parse(project.text("addons/gameoptimizer/world_policy.json") ?? "null");
    return !(p && typeof p === "object" && p.enabled === false);
  } catch {
    return true;
  }
}

/** Groups of identical meshes drawn as separate nodes that could be one MultiMesh per cell. */
export function instancingGroups(flat, { minCount = 12 } = {}) {
  const groups = new Map();
  for (const o of flat.objects) {
    // A node with a nan or inf transform has no cell to go to (world/non-finite-transform names it instead).
    if (o.kind !== "mesh" || !o.meshKey || o.inInstance || o.script || o.skinned || o.nonFinite) continue;
    if (o.depth !== 0 || !o.section) continue;
    const key = `${o.meshKey}|${o.materialKey ?? ""}|${o.castShadow ? 1 : 0}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(o);
  }
  return [...groups.entries()].filter(([, v]) => v.length >= minCount).map(([key, items]) => ({ key, meshKey: items[0].meshKey, count: items.length, triangles: items[0].triangles, items }));
}

/** Instanced scenes that repeat: the same .tscn or model placed many times. */
export function repeatedInstances(flat, { minCount = 12 } = {}) {
  const groups = new Map();
  for (const o of flat.objects) {
    if (o.kind !== "instance" || o.depth !== 0) continue;
    if (!groups.has(o.target)) groups.set(o.target, []);
    groups.get(o.target).push(o);
  }
  return [...groups.entries()].filter(([, v]) => v.length >= minCount).map(([target, items]) => ({ target, count: items.length, items }));
}

export function analyzeWorld(flat, summary, map, project) {
  const out = [];
  const scene = flat.scene;
  const add = (f) => out.push({ scene, ...f });
  const meshes = flat.objects.filter((o) => o.kind === "mesh");
  const extent = summary.extent ? Math.max(summary.extent[0], summary.extent[2]) : 0;
  const cameras = flat.objects.filter((o) => o.kind === "camera");
  const far = cameras.length ? Math.max(...cameras.map((c) => c.far)) : 4000;

  // Nodes with a nan or inf transform have no place in the world; the model leaves them out, this names them.
  const broken = nonFiniteFinding(flat);
  if (broken) out.push(broken);

  // ---- instancing ------------------------------------------------------------------------------------------
  const groups = instancingGroups(flat);
  if (groups.length) {
    const nodes = groups.reduce((a, g) => a + g.count, 0);
    groups.sort((a, b) => b.count - a.count);
    add({
      id: "world/repeated-mesh-nodes",
      severity: nodes >= 5000 ? "high" : "medium",
      category: "scene-tree",
      title: `${fmt(nodes)} identical meshes are separate nodes (${groups.length} kinds)`,
      detail:
        "Every MeshInstance3D is a node to instantiate when the scene loads, an instance to cull each frame and memory in the scene tree. Forward+ already draws identical meshes in few draw calls, so this is not about draw calls: it is about node count, culling work and load time, and it is what makes chunks cheap to stream. A single MultiMesh is culled as one box, so the fix makes one per world cell, each with its own visibility range. Measure it: on a small world the per-cell draws can cost more than the nodes did.",
      evidence: groups.slice(0, 6).map((g) => ({ mesh: g.meshKey, count: g.count, triangles_each: g.triangles })),
      metric: { nodes, kinds: groups.length },
      fix: { fix: "instancing", scene },
      gain: "fewer nodes and culled instances, faster scene load and chunk streaming",
      risk: "structural",
    });
  }
  const rep = repeatedInstances(flat);
  if (rep.length) {
    rep.sort((a, b) => b.count - a.count);
    const total = rep.reduce((a, r) => a + r.count, 0);
    add({
      id: "world/repeated-scene-instances",
      severity: total >= 1000 ? "high" : "medium",
      category: "streaming",
      title: `${fmt(total)} placed copies of ${rep.length} scenes or models live in one scene`,
      detail: "All of them are instantiated when the scene loads and stay in memory wherever the player is. Cut the scene into streamed chunks so only the copies near the camera exist.",
      evidence: rep.slice(0, 6).map((r) => ({ scene: r.target, count: r.count })),
      metric: { copies: total },
      fix: { fix: "partition", scene },
      gain: "load time and memory scale with what is near, not with the whole world",
      risk: "structural",
    });
  }

  // ---- visibility ranges ----------------------------------------------------------------------------------
  // The ranges fix edits node sections; meshes inside placed models and skinned meshes have none it can edit, so
  // they are counted apart and pointed at GOWorldPolicy, which ranges them as they enter the tree.
  const sections = rangeSections(flat);
  const sectionOf = (o) => (rangeable(o) ? sections.get(sectionKey(o)) : undefined);
  const policy = worldPolicyOn(project);
  // What the ranges fix cannot edit, in words: meshes inside placed models, skinned meshes, or both.
  const kinds = (models, skinned) => (models && skinned ? "meshes inside placed models and skinned meshes" : models ? "meshes inside placed models" : "skinned meshes");
  // Said in the finding that points at the ranges fix when what it cannot edit is a finding of its own after it.
  const inModels = (n, min) => (n >= min && !policy ? ` Another ${fmt(n)} are meshes inside placed models or skinned meshes, which have no node of their own for this fix to edit: once it has run, the audit points at the policy fix (GOWorldPolicy) for those.` : "");
  const where = (o) => (o.modelPath ? { model: o.modelPath } : { skinned: true });
  if (meshes.length >= 50 && extent > 200) {
    const tally = () => ({ n: 0, tris: 0, models: 0, examples: [] });
    const own = tally();
    const other = tally();
    const limit = Math.min(far, extent) * 0.6;
    for (const o of meshes) {
      if (!o.aabb) continue;
      const sec = sectionOf(o);
      if (sec ? sec.hasRange : o.visEnd > 0) continue;
      const r = sec ? sec.r : aabbRadius(o.aabb);
      if (r <= 0) continue;
      const d = distanceForPixels(r, 6);
      if (d >= limit) continue;
      if (sec && Math.max(MIN_RANGE, Math.round(d)) >= far * 0.9) continue; // the fix leaves ranges past 90% of the far plane
      const t = sec ? own : other;
      t.n++;
      t.tris += o.triangles ?? 0;
      if (o.modelPath) t.models++;
      if (t.examples.length < 5) t.examples.push({ node: o.path, radius_m: Math.round(r * 100) / 100, invisible_beyond_m: Math.round(d), ...(sec ? {} : where(o)) });
    }
    const base = { id: "world/no-visibility-range", category: "culling", risk: "visual-safe" };
    if (own.n >= 30) {
      add({
        ...base,
        severity: own.n >= 500 ? "high" : "medium",
        title: `${fmt(own.n)} small objects are drawn at any distance`,
        detail: `They have no visibility range, so they are culled only by the camera's far plane (${far} m) although they are smaller than 6 pixels long before that. A range sized from each object's own box removes them from the frame with a short fade, with no visible change.${inModels(other.n, 30)}`,
        evidence: own.examples,
        metric: { objects: own.n, triangles: own.tris, ...(other.n && !policy ? { in_models: other.n } : {}) },
        fix: { fix: "ranges", scene },
        gain: `up to ${fmt(own.n)} culled instances and ${fmt(own.tris)} triangles less in wide views`,
      });
    } else if (other.n >= 30 && !policy) {
      add({
        ...base,
        severity: other.n >= 500 ? "high" : "medium",
        title: `${fmt(other.n)} small ${kinds(other.models, other.n - other.models)} are drawn at any distance`,
        detail: `They have no visibility range, so they are culled only by the camera's far plane (${far} m) although they are smaller than 6 pixels long before that. The ranges fix edits node sections, and these have none it can edit: a mesh inside a placed model (an imported .glb or .gltf) has no node in the scene file, and the fix leaves skinned meshes alone. The policy fix registers GOWorldPolicy, which gives every mesh a range sized from its own box as it enters the tree.`,
        evidence: other.examples,
        metric: { objects: other.n, triangles: other.tris },
        fix: { fix: "policy" },
        gain: `up to ${fmt(other.n)} culled instances and ${fmt(other.tris)} triangles less in wide views`,
      });
    }
  }

  // ---- shadows ----------------------------------------------------------------------------------------------
  const tinyOwn = [];
  const tinyOther = [];
  for (const o of meshes) {
    if (!o.castShadow || !o.aabb) continue;
    const sec = sectionOf(o);
    if (sec && !sec.o.castShadow) continue;
    const r = sec ? sec.r : aabbRadius(o.aabb);
    if (r > 0 && r < TINY_SHADOW_RADIUS) (sec ? tinyOwn : tinyOther).push(o);
  }
  const tinyBase = { id: "world/tiny-shadow-casters", severity: "medium", category: "shadows", gain: "fewer shadow draws (up to 4 per object with a 4-split sun)", risk: "visual-safe" };
  const tinyWhy = "Each one is drawn again in every shadow cascade and every shadowed light that reaches it. Their shadows are a few texels wide and flicker; turning them off costs nothing visible.";
  if (tinyOwn.length >= 100) {
    add({
      ...tinyBase,
      title: `${fmt(tinyOwn.length)} objects smaller than 70 cm cast shadows`,
      detail: tinyWhy + inModels(tinyOther.length, 100),
      evidence: tinyOwn.slice(0, 5).map((o) => ({ node: o.path })),
      metric: { objects: tinyOwn.length, ...(tinyOther.length && !policy ? { in_models: tinyOther.length } : {}) },
      fix: { fix: "ranges", scene, shadows: true },
    });
  } else if (tinyOther.length >= 100 && !policy) {
    add({
      ...tinyBase,
      title: `${fmt(tinyOther.length)} ${kinds(tinyOther.some((o) => o.modelPath), tinyOther.some((o) => !o.modelPath))} smaller than 70 cm cast shadows`,
      detail: `${tinyWhy} The ranges fix edits node sections, and these have none it can edit (a mesh inside a placed model, an imported .glb or .gltf, has no node in the scene file, and the fix leaves skinned meshes alone): the policy fix registers GOWorldPolicy, which turns their shadows off as they enter the tree.`,
      evidence: tinyOther.slice(0, 5).map((o) => ({ node: o.path, ...where(o) })),
      metric: { objects: tinyOther.length },
      fix: { fix: "policy" },
    });
  }
  const lights = flat.objects.filter((o) => o.kind === "light");
  const positional = lights.filter((l) => l.type !== "DirectionalLight3D");
  const shadowed = positional.filter((l) => l.shadow);
  const noFade = positional.filter((l) => !l.distanceFade);
  if (positional.length >= 16 && noFade.length >= 8) {
    add({
      id: "world/lights-without-distance-fade",
      severity: shadowed.length >= 16 ? "high" : "medium",
      category: "lights",
      title: `${noFade.length} of ${positional.length} omni and spot lights never fade out (${shadowed.length} cast shadows)`,
      detail: "Without distance fade every light in the view is clustered and shaded however far away, and its shadow map is drawn. With distance fade a light and its shadow switch off beyond a distance that follows its range.",
      evidence: noFade.slice(0, 5).map((l) => ({ node: l.path, range_m: l.range, shadow: l.shadow })),
      metric: { lights: noFade.length, shadowed: shadowed.length },
      fix: { fix: "lights", scene },
      gain: "light and shadow cost follows what is near",
      risk: "visual-safe",
    });
  }
  // The lights fix switches only small lights (up to PARABOLOID_MAX_RANGE): dual paraboloid is lower quality, which
  // matters most on large ones. The finding points at it when that brings the cube shadows under the threshold (or
  // switches 12 or more); what stays after it is reported without a fix.
  const omniCube = shadowed.filter((l) => l.type === "OmniLight3D" && l.shadowMode === 1);
  const switchable = omniCube.filter(paraboloidCandidate);
  const large = omniCube.length - switchable.length;
  if (omniCube.length >= 12) {
    const fixable = switchable.length > 0 && (switchable.length >= 12 || large < 12);
    add({
      id: "world/many-cube-shadow-omnis",
      severity: "medium",
      category: "shadows",
      title: `${omniCube.length} omni lights use cube shadows`,
      detail: fixable
        ? `A cube shadow renders the scene six times per light. Dual paraboloid renders it twice, at a lower quality: the lights fix switches the ${switchable.length} that reach ${PARABOLOID_MAX_RANGE} m or less, where that matters least.${large ? ` The other ${large} reach further and keep cube shadows.` : ""}`
        : `A cube shadow renders the scene six times per light, dual paraboloid twice at a lower quality. ${large} of these reach more than ${PARABOLOID_MAX_RANGE} m, where that lower quality can show, so the lights fix leaves them alone. Keep shadows on the lights that need them, and set omni_shadow_mode to dual paraboloid by hand on the ones where it looks fine.`,
      evidence: (fixable ? switchable : omniCube).slice(0, 5).map((l) => ({ node: l.path, range_m: l.range })),
      metric: { lights: omniCube.length, switchable: switchable.length },
      fix: fixable ? { fix: "lights", scene, paraboloid: true } : null,
      risk: "visual",
    });
  }
  const sun = lights.filter((l) => l.type === "DirectionalLight3D" && l.shadow);
  if (sun.length > 1) {
    add({ id: "world/several-shadowed-suns", severity: "medium", category: "shadows", title: `${sun.length} directional lights cast shadows`, detail: "Each one renders all its cascades and they share the directional shadow atlas, which halves the resolution of each. Keep shadows on one.", evidence: sun.map((l) => ({ node: l.path })), fix: null, risk: "visual" });
  }
  for (const l of sun) {
    if (l.shadowMaxDistance > 500) add({ id: "world/sun-shadow-distance", severity: "low", category: "shadows", title: `Sun shadows reach ${l.shadowMaxDistance} m`, detail: "The cascades are stretched over that distance, so near shadows turn blurry and more objects are drawn into them. 150 to 300 m with 4 splits is the usual range for an open world; let fog and ambient light carry the rest.", evidence: [{ node: l.path }], fix: null, risk: "visual" });
  }

  // ---- geometry -----------------------------------------------------------------------------------------------
  // A mesh with LODs is drawn at the level its size on screen allows, which is what this finding asks for.
  const heavy = meshes.filter((o) => (o.triangles ?? 0) >= 100_000 && o.hasLods !== true);
  if (heavy.length) {
    add({ id: "world/heavy-meshes", severity: "medium", category: "geometry", title: `${heavy.length} mesh instances have 100k triangles or more`, detail: "Make sure these have LODs (import with generate_lods, or split them so parts can be culled).", evidence: heavy.slice(0, 5).map((o) => ({ node: o.path, triangles: o.triangles })), fix: null, risk: "none" });
  }
  const csg = flat.objects.filter((o) => o.kind === "csg");
  if (csg.length >= 8) {
    add({ id: "world/csg-in-level", severity: "medium", category: "geometry", title: `${csg.length} CSG nodes in the scene`, detail: "CSG shapes are rebuilt on the CPU when the scene loads and whenever they move, and each is its own draw. They are a prototyping tool: bake them to a mesh (Mesh > Bake Mesh Instance in the editor) before shipping.", evidence: csg.slice(0, 5).map((o) => ({ node: o.path })), fix: null, risk: "none" });
  }
  const occluders = flat.objects.filter((o) => o.kind === "occluder").length;
  const bigMeshes = meshes.filter((o) => o.aabb && aabbRadius(o.aabb) > 6).length;
  if (occluders === 0 && bigMeshes >= 40 && meshes.length >= 400) {
    // Baking occluders is editor work: no fix adds them. The setting is the settings fix's (settings/recommended).
    const on = project?.setting?.("rendering/occlusion_culling/use_occlusion_culling") === true;
    add({ id: "world/no-occluders", severity: "medium", category: "culling", title: "No occluders in a scene with many large objects", detail: `${bigMeshes} objects are larger than 12 m but nothing can hide what is behind them: Godot only culls against the view frustum unless occluders are baked. Add an OccluderInstance3D and bake it in the editor (terrain and buildings as occluders)${on ? "." : ", and turn on rendering/occlusion_culling/use_occlusion_culling."}`, fix: null, risk: "none" });
  }
  const particles = flat.objects.filter((o) => o.kind === "particles");
  const bigParticles = particles.filter((p) => p.amount >= 2000);
  if (bigParticles.length) add({ id: "world/heavy-particles", severity: "low", category: "particles", title: `${bigParticles.length} particle systems emit 2000 particles or more`, detail: "Check their visibility AABB and give them a visibility range so they stop simulating far away.", evidence: bigParticles.slice(0, 5).map((p) => ({ node: p.path, amount: p.amount })), fix: null, risk: "none" });

  // ---- physics --------------------------------------------------------------------------------------------------
  const trimesh = flat.objects.filter((o) => o.kind === "collider" && o.shapeType === "ConcavePolygonShape3D");
  if (trimesh.length >= 50) {
    const faces = trimesh.reduce((a, c) => a + c.faces, 0);
    add({ id: "world/many-trimesh-colliders", severity: "medium", category: "physics", title: `${trimesh.length} trimesh colliders (${fmt(faces)} faces)`, detail: "Concave shapes are the slowest to test and only work on static bodies. Use boxes, capsules or convex hulls for props; keep trimesh for terrain and large buildings.", evidence: trimesh.slice(0, 5).map((o) => ({ node: o.path, faces: o.faces })), fix: null, risk: "none" });
  }
  if (summary.bodies >= 2000) add({ id: "world/many-bodies", severity: "medium", category: "physics", title: `${fmt(summary.bodies)} physics bodies in one scene`, detail: "All of them are in the physics space at once. Streamed chunks add and remove their bodies with the chunk; far bodies can also be given no collision at all.", fix: { fix: "partition", scene }, risk: "structural" });

  // ---- scale ------------------------------------------------------------------------------------------------------
  if (summary.bounds) {
    const reach = Math.max(Math.abs(summary.bounds[0]), Math.abs(summary.bounds[3]), Math.abs(summary.bounds[2]), Math.abs(summary.bounds[5]));
    // Quiet once the world has a floating origin: a GOOrigin node in this scene, or a game script that adds one.
    if (reach > 8000 && !hasOrigin(project, scene)) add({ id: "world/far-from-origin", severity: reach > 20000 ? "high" : "medium", category: "precision", title: `Content up to ${fmt(reach)} m from the origin`, detail: "With single-precision floats, positions lose accuracy with distance: around 8 km shadows, physics and vertex positions start to jitter. The origin fix adds a GOOrigin node (the runtime kit's floating origin; run install first) under the scene's root: when the camera gets farther than its threshold (2000 m) from the origin, it moves the world back so the camera stays near 0,0,0, and GOStreamer chunks keep what they loaded. Positions your scripts keep themselves (waypoints, saves, network state) must follow GOOrigin.origin_shifted. The other way is a double-precision build of Godot, with its export templates and every GDExtension.", fix: { fix: "origin", scene }, risk: "structural" });
  }
  const loose = flat.objects.filter((o) => o.depth === 0 && (o.kind === "mesh" || o.kind === "instance" || o.kind === "multimesh")).length;
  if (extent >= 500 && loose >= 400) {
    const hot = map?.totals;
    add({
      id: "world/monolithic-scene",
      severity: loose >= 3000 || extent >= 2000 ? "high" : "medium",
      category: "streaming",
      title: `One scene holds a ${fmt(extent)} m world with ${fmt(loose)} placed objects`,
      detail: "Godot has no built-in world streaming: this scene is loaded, instantiated and kept in memory as a whole, and loading it blocks the main thread. Partition it into chunk scenes on a grid; GOStreamer loads the chunks around the camera on a thread and attaches them within a per-frame time budget.",
      metric: { extent_m: extent, objects: loose, worst_view_triangles: hot?.viewTrianglesMax, worst_view_draws: hot?.viewDrawsMax },
      fix: { fix: "partition", scene },
      gain: "memory, load time and culling cost follow the load radius instead of the map size",
      risk: "structural",
    });
  }
  if (far >= 4000 && extent > 1000 && !flat.objects.some((o) => o.kind === "environment" && (o.fog || o.volumetricFog))) {
    add({ id: "world/far-plane-without-fog", severity: "low", category: "culling", title: `Camera far plane at ${far} m and no fog`, detail: "Everything within the far plane is drawn. Distance fog lets you pull the far plane and the visibility ranges in without a visible edge.", fix: null, risk: "visual" });
  }
  // With the runtime kit installed GOQuality switches SDFGI per tier, which is what this finding asks for
  // (runtime/kit-not-applied lists it when no tier is ever applied).
  if (sdfgiOpenWorld(flat, summary) && !project?.exists?.(QUALITY_KIT)) add({ id: SDFGI_OPEN_WORLD.id, severity: "low", category: "gi", title: SDFGI_OPEN_WORLD.title, detail: "SDFGI is the costliest effect of the Forward+ renderer (several ms on a mid-range GPU). Keep it for the high tiers: the quality tiers of GOQuality switch it per tier, with use_half_resolution on the middle ones.", fix: { fix: "install" }, risk: "none" });
  const probes = flat.objects.filter((o) => o.kind === "probe" && o.updateAlways);
  if (probes.length) add({ id: "world/probes-update-always", severity: "medium", category: "gi", title: `${probes.length} reflection probes update every frame`, detail: "A probe in 'Always' mode renders the scene six more times. Use 'Once' unless the surroundings change.", evidence: probes.slice(0, 5).map((p) => ({ node: p.path })), fix: null, risk: "visual" });
  return out;
}

export { aabbCenter };
