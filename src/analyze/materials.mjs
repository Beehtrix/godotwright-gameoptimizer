// Material rules: alpha blending on many instances, identical materials saved as separate resources, and
// double-sided materials on closed meshes. Only what the scene and resource files prove: materials inside imported
// models (.glb) and materials made in code are not read here.
import { ResourceFile } from "../godot/tscn.mjs";
import { refId } from "../godot/variant.mjs";

const BASE = new Set(["StandardMaterial3D", "ORMMaterial3D"]);
const MATERIALS = new Set([...BASE, "ShaderMaterial"]);
const PRIMITIVES = new Set(["BoxMesh", "SphereMesh", "CapsuleMesh", "CylinderMesh", "PrismMesh", "TorusMesh", "PlaneMesh", "QuadMesh", "TextMesh", "RibbonTrailMesh", "TubeTrailMesh"]);
// BaseMaterial3D enums (Godot 4.7 class reference).
const TRANSPARENCY_ALPHA = 1;
const CULL_DISABLED = 2;
const DISTANCE_FADE_PIXEL_ALPHA = 1;

const ALPHA_MIN = 50; // instances on alpha-blended materials before the rule speaks
const DUPLICATES_MIN = 8; // redundant copies before the rule speaks
const DOUBLE_SIDED_MIN = 20; // instances of closed meshes drawn double-sided

/**
 * Property lookup for the objects of a flattened scene, with the overrides that the scenes instancing them write
 * and those of every scene in an inheritance chain (the outermost scene wins, as in Godot). props(i) returns get(key) → {value, file} or undefined: `file` is the
 * scene that wrote the value, because its ExtResource and SubResource ids belong to that file.
 */
export function objectProps(world, flat) {
  const objs = flat.objects;
  const parent = new Int32Array(objs.length).fill(-1);
  const open = [];
  for (let i = 0; i < objs.length; i++) {
    while (open.length && i >= objs[open[open.length - 1]].span[1]) open.pop();
    parent[i] = open.length ? open[open.length - 1] : -1;
    const o = objs[i];
    if (o.kind === "instance" && o.span && o.span[1] > o.span[0]) open.push(i);
  }
  const nodeAt = (scene, path) => world.scene(scene)?.nodes.byPath.get(path) ?? null;
  // An inherited scene and the scenes it inherits from share node paths. From file `from` down its chain of base
  // scenes, up to `until` (the file whose sections are already a layer) or a scene that inherits nothing: what each
  // file writes on the node at `path`, the deepest base first, so the file nearer the top wins (as in Godot).
  const inherited = (out, from, until, path) => {
    const chain = [];
    const seen = new Set();
    // Only text scenes have sections; a model (.glb) at the base of the chain is read by the world model instead.
    for (let f = from; f && f !== until && !seen.has(f) && /\.tscn$/i.test(f); ) {
      seen.add(f);
      const root = world.scene(f)?.nodes.root;
      if (!root?.instance) break;
      chain.push(f);
      f = root.instance;
    }
    for (let k = chain.length - 1; k >= 0; k--) {
      const node = nodeAt(chain[k], path);
      if (node && (node.isOverride || node.parent === null)) out.push({ section: node.section, file: chain[k] });
    }
  };
  // Layers of sections for object i, innermost first.
  const layers = (i) => {
    const o = objs[i];
    const out = [];
    const own = o.section ?? nodeAt(o.scene, o.local)?.section;
    if (own) out.push({ section: own, file: o.scene });
    let last = o.scene;
    for (let p = parent[i]; p >= 0; p = parent[p]) {
      const inst = objs[p];
      const inner = o.path === inst.path ? "." : o.path.startsWith(inst.path + "/") ? o.path.slice(inst.path.length + 1) : null;
      if (inner === null) break;
      // The instanced scene may itself inherit: its own overrides sit between the base and the instancing scene.
      inherited(out, inst.target, last, inner);
      const node = nodeAt(inst.scene, inner === "." ? inst.local : `${inst.local}/${inner}`);
      if (node && (inner === "." || node.isOverride)) out.push({ section: node.section, file: inst.scene });
      last = inst.scene;
    }
    // An inherited top scene: it and every scene between it and the base override the base's nodes at the same paths.
    inherited(out, flat.scene, last, o.path || ".");
    return out;
  };
  return (i) => {
    const ls = layers(i);
    return (key) => {
      for (let k = ls.length - 1; k >= 0; k--) if (ls[k].section.has(key)) return { value: ls[k].section.get(key), file: ls[k].file };
      return undefined;
    };
  };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Resolves resource references to their sections: SubResource in the file that wrote it, ExtResource to a .tres. */
class Resources {
  constructor(world) {
    this.world = world;
    this.project = world.project;
    this.files = new Map();
    this.materials = new Map();
  }
  file(path) {
    if (this.files.has(path)) return this.files.get(path);
    let rf = this.world.scene(path)?.file ?? null;
    if (!rf && /\.tres$/i.test(path)) {
      const t = this.project.text(path);
      if (t !== null && /^\[gd_resource/.test(t)) rf = new ResourceFile(t);
    }
    this.files.set(path, rf);
    return rf;
  }
  /** {key, type, section, file} for a reference `value` written in `file`, or null. */
  ref(file, value) {
    const id = refId(value);
    if (id === null) return null;
    const rf = this.file(file);
    if (!rf) return null;
    if (value.$ === "SubResource") {
      const s = rf.sub.get(id);
      return s ? { key: `${file}::${id}`, type: String(s.attrs.type), section: s, file } : null;
    }
    const ext = rf.ext.get(id);
    const path = ext ? this.project.resolveExt(ext.attrs) : null;
    if (!path) return null;
    const res = this.file(path);
    const section = res?.sections.find((s) => s.tag === "resource") ?? null;
    return { key: path, type: String(res?.head?.attrs.type ?? ext.attrs.type ?? ""), section, file: path };
  }
  at(hit) {
    return hit ? this.ref(hit.file, hit.value) : null;
  }
  /** The material of each surface of a mesh resource (null where unknown); null when the mesh is not readable. */
  surfaces(mesh) {
    if (!mesh?.section) return null;
    if (PRIMITIVES.has(mesh.type)) return [this.ref(mesh.file, mesh.section.get("material"))];
    const list = mesh.section.get("_surfaces");
    if (!Array.isArray(list) || !list.length) return null;
    return list.map((s) => (s && typeof s === "object" ? this.ref(mesh.file, s.material) : null));
  }
  /** What the renderer does with a material: alpha-blended (and why), double-sided, opaque. */
  material(m) {
    if (this.materials.has(m.key)) return this.materials.get(m.key);
    let info = { key: m.key, type: m.type, file: m.file, base: false };
    if (BASE.has(m.type) && m.section) {
      const get = (k, d) => (typeof m.section.get(k) === "number" ? m.section.get(k) : d);
      const transparency = get("transparency", 0);
      const fade = get("distance_fade_mode", 0);
      const alpha = transparency === TRANSPARENCY_ALPHA ? "transparency = TRANSPARENCY_ALPHA" : transparency === 0 && fade === DISTANCE_FADE_PIXEL_ALPHA ? "distance_fade_mode = DISTANCE_FADE_PIXEL_ALPHA" : null;
      info = { ...info, base: true, alpha, doubleSided: get("cull_mode", 0) === CULL_DISABLED, opaque: transparency === 0 && fade !== DISTANCE_FADE_PIXEL_ALPHA, texture: m.section.has("albedo_texture") };
    }
    this.materials.set(m.key, info);
    return info;
  }
}

/** A primitive mesh that is closed: from outside, its back faces are never seen. */
function closedPrimitive(mesh) {
  if (!mesh?.section) return false;
  const get = (k) => mesh.section.get(k);
  switch (mesh.type) {
    case "BoxMesh":
    case "CapsuleMesh":
    case "PrismMesh":
    case "TorusMesh":
      return true;
    case "SphereMesh":
      return get("is_hemisphere") !== true;
    case "CylinderMesh":
      return get("cap_top") !== false && get("cap_bottom") !== false;
    default:
      return false;
  }
}

/** Every mesh node and MultiMesh of the audited scenes with the materials it draws with and how many copies. */
export function materialUses(world, scenes, res = new Resources(world)) {
  const uses = [];
  for (const { scene, flat } of scenes ?? []) {
    const props = objectProps(world, flat);
    flat.objects.forEach((o, i) => {
      if ((o.kind !== "mesh" && o.kind !== "multimesh") || o.modelPath) return;
      const weight = o.kind === "multimesh" ? o.count : 1;
      if (!weight) return;
      const get = props(i);
      let mesh;
      if (o.kind === "multimesh") {
        const mm = res.at(get("multimesh"));
        mesh = mm?.section ? res.ref(mm.file, mm.section.get("mesh")) : null;
      } else mesh = res.at(get("mesh"));
      const override = res.at(get("material_override"));
      // A mesh that is not readable here (.obj, .res, a model) still shows its overrides: look at up to 8.
      const surfaces = res.surfaces(mesh) ?? Array(8).fill(null);
      const mats = new Map();
      if (override) mats.set(override.key, override);
      else
        surfaces.forEach((m, s) => {
          const own = o.kind === "mesh" ? res.at(get(`surface_material_override/${s}`)) : null;
          const use = own ?? m;
          if (use) mats.set(use.key, use);
        });
      uses.push({ scene, node: o.path, file: o.scene, weight, mesh, closed: closedPrimitive(mesh), materials: [...mats.values()].map((m) => res.material(m)) });
    });
  }
  return uses;
}

/** Totals per material over the uses that pass `test`, largest first, and the instances that use any of them. */
function byMaterial(uses, test) {
  const out = new Map();
  let total = 0;
  for (const u of uses) {
    if (u.materials.some((m) => test(m, u))) total += u.weight;
    for (const m of u.materials) {
      if (!test(m, u)) continue;
      if (!out.has(m.key)) out.set(m.key, { m, instances: 0, nodes: 0, scenes: new Set(), meshes: new Set(), example: u.node });
      const e = out.get(m.key);
      e.instances += u.weight;
      e.nodes++;
      e.scenes.add(u.scene);
      if (u.mesh?.type) e.meshes.add(u.mesh.type);
    }
  }
  return { list: [...out.values()].sort((a, b) => b.instances - a.instances), total };
}

const where = (key) => key.replace(/::.*/, "");

function alphaFinding(uses) {
  const { list, total } = byMaterial(uses, (m) => m.base && m.alpha);
  if (total < ALPHA_MIN) return null;
  return {
    id: "materials/alpha-blend-on-many",
    severity: total >= 300 ? "medium" : "low",
    category: "rendering",
    title: `${total} mesh instances draw with alpha blending (${plural(list.length, "material")})`,
    detail:
      "An alpha-blended StandardMaterial3D or ORMMaterial3D (transparency = TRANSPARENCY_ALPHA, or distance_fade_mode = DISTANCE_FADE_PIXEL_ALPHA on an opaque one) goes to the transparent pass: Godot sorts those instances back to front every frame, they skip the depth prepass, so every layer behind them is shaded and blended again (overdraw), and they cast no shadows. Foliage, fences and grates have hard edges: TRANSPARENCY_ALPHA_SCISSOR (with alpha_scissor_threshold) or TRANSPARENCY_ALPHA_HASH are drawn in the opaque pass with the depth prepass and cast shadows. Where blending is needed, TRANSPARENCY_ALPHA_DEPTH_PRE_PASS draws the solid part in the depth prepass and casts shadows. For a fade with distance, DISTANCE_FADE_PIXEL_DITHER or DISTANCE_FADE_OBJECT_DITHER stay opaque. Glass and water need real blending: keep those, they are rarely many.",
    evidence: list.slice(0, 10).map((e) => ({ material: e.m.key, file: where(e.m.key), type: e.m.type, why: e.m.alpha, instances: e.instances, alpha_from: e.m.texture ? "texture" : "color", scenes: [...e.scenes].slice(0, 4), example: e.example })),
    metric: { instances: total, materials: list.length },
    fix: null,
    gain: "less overdraw and sorting; shadows from foliage and fences",
    risk: "visual",
  };
}

function doubleSidedFinding(uses) {
  const { list, total } = byMaterial(uses, (m, u) => m.base && m.doubleSided && m.opaque && u.closed);
  if (total < DOUBLE_SIDED_MIN) return null;
  return {
    id: "materials/double-sided-many",
    severity: "low",
    category: "rendering",
    title: `${total} closed meshes are drawn double-sided (${plural(list.length, "material")} with cull_mode = CULL_DISABLED)`,
    detail:
      "With cull_mode = CULL_DISABLED Godot rasterizes both faces of every triangle, in the depth prepass, in each shadow pass and in the color pass. These materials are opaque and sit on closed primitive meshes (box, sphere, capsule, cylinder with caps, prism, torus), whose back faces are never seen from outside. The Mobile renderer has no depth prepass, so there the back faces can be fully shaded before the front faces cover them. CULL_BACK (the default) draws the same picture. Leaves, cards, cloth and other thin geometry need CULL_DISABLED; a closed mesh the camera goes inside needs CULL_FRONT or flip_faces instead.",
    evidence: list.slice(0, 10).map((e) => ({ material: e.m.key, file: where(e.m.key), instances: e.instances, meshes: [...e.meshes], scenes: [...e.scenes].slice(0, 4), example: e.example })),
    metric: { instances: total, materials: list.length },
    fix: null,
    gain: "half the triangles rasterized for these meshes",
    risk: "visual",
  };
}

/** Every path and uid named in the project's text resources and scripts: a .tres nobody names is never loaded. */
function namedResources(project) {
  const named = new Set();
  for (const f of project.ext(".tscn", ".tres", ".gd", ".cs", ".godot")) {
    const t = project.text(f);
    if (!t) continue;
    for (const m of t.matchAll(/["']((?:res|uid):\/\/[^"']+)["']/g)) named.add(m[1]);
  }
  return named;
}

/** Material sections of the project grouped by identical properties (resource_name aside). */
export function duplicateMaterials(project, world) {
  const res = new Resources(world);
  const groups = new Map();
  const add = (file, rf, section, type, label) => {
    const props = section.props
      .filter((p) => p.key !== "resource_name")
      .map((p) => {
        const raw = p.raw.trim().replace(/(ExtResource|SubResource)\(\s*"([^"]*)"\s*\)/g, (_, kind, id) => {
          if (kind === "SubResource") return `Sub(${file}::${id})`;
          const ext = rf.ext.get(id);
          return `Ext(${(ext && project.resolveExt(ext.attrs)) ?? `${file}#${id}`})`;
        });
        return `${p.key}=${raw}`;
      })
      .sort();
    const key = type + "\n" + props.join("\n");
    if (!groups.has(key)) groups.set(key, { type, props, items: [] });
    groups.get(key).items.push({ file, at: label });
  };
  for (const f of project.ext(".tscn", ".tres")) {
    if (f.startsWith("addons/")) continue;
    const t = project.text(f);
    if (!t || !/type="(?:StandardMaterial3D|ORMMaterial3D|ShaderMaterial)"/.test(t)) continue;
    const rf = res.file(f);
    if (!rf) continue;
    for (const s of rf.sections) {
      if (s.tag === "sub_resource" && MATERIALS.has(String(s.attrs.type))) add(f, rf, s, String(s.attrs.type), `${f}::${s.attrs.id}`);
    }
    const type = String(rf.head?.attrs.type ?? "");
    const body = rf.sections.find((s) => s.tag === "resource");
    if (rf.head?.tag === "gd_resource" && MATERIALS.has(type) && body) add(f, rf, body, type, f);
  }
  let named = null;
  const used = (item) => {
    if (item.at !== item.file) return true; // a sub-resource: saved because something in its file uses it
    named ??= namedResources(project);
    const uid = /^\[gd_resource[^\]]*uid="(uid:\/\/[^"]+)"/.exec(project.text(item.file) ?? "")?.[1];
    return named.has(`res://${item.file}`) || (uid && named.has(uid));
  };
  return [...groups.values()]
    .map((g) => ({ ...g, items: g.items.filter(used) }))
    .filter((g) => g.items.length >= 2)
    .sort((a, b) => b.items.length - a.items.length);
}

function duplicateFinding(project, world) {
  const groups = duplicateMaterials(project, world);
  const extra = groups.reduce((a, g) => a + g.items.length - 1, 0);
  if (extra < DUPLICATES_MIN) return null;
  const copies = groups.reduce((a, g) => a + g.items.length, 0);
  return {
    id: "materials/duplicate-materials",
    severity: extra >= 50 ? "medium" : "low",
    category: "rendering",
    title: `${copies} materials are copies of ${plural(groups.length, "other")} (${extra} redundant)`,
    detail:
      "Each material resource is its own material for the renderer, even when every property is the same. Forward+ draws identical mesh and material pairs as one instanced draw only when the material is the same resource (the material id is part of its sort key), so copies split those batches. Forward+ and Mobile skip binding a material only when the next draw uses the same one, and each copy has its own uniform buffer. Save one of each as a .tres file and point every mesh at it (in the inspector: Save, then Quick Load the same file elsewhere).",
    evidence: groups.slice(0, 10).map((g) => ({ type: g.type, copies: g.items.length, file: g.items[0].file, at: g.items.slice(0, 6).map((i) => i.at), properties: g.props.slice(0, 3) })),
    metric: { copies, groups: groups.length, redundant: extra },
    fix: null,
    gain: "fewer draw calls where the copies sit on the same mesh; less material memory",
    risk: "safe",
  };
}

export function analyze(project, ctx = {}) {
  const out = [];
  const world = ctx.world;
  if (!world) return out;
  const uses = materialUses(world, ctx.scenes);
  const alpha = alphaFinding(uses);
  if (alpha) out.push(alpha);
  const dup = duplicateFinding(project, world);
  if (dup) out.push(dup);
  const sided = doubleSidedFinding(uses);
  if (sided) out.push(sided);
  return out;
}

export const EXPLAIN = {
  materials: {
    title: "Materials: transparency, shared resources, face culling",
    findings: ["materials/"],
    text: "Godot draws an opaque material in the depth prepass (Forward+, Compatibility) and the opaque pass, sorted to reuse state; Forward+ draws identical mesh and material pairs as one instanced call. An alpha-blended material (transparency = TRANSPARENCY_ALPHA, or distance_fade_mode = DISTANCE_FADE_PIXEL_ALPHA) leaves all of that: it is sorted back to front each frame, shaded again for every layer that overlaps (overdraw) and casts no shadows. Hard-edged cutouts (leaves, grass cards, fences, grates) look the same with TRANSPARENCY_ALPHA_SCISSOR or TRANSPARENCY_ALPHA_HASH, which stay opaque and cast shadows; TRANSPARENCY_ALPHA_DEPTH_PRE_PASS keeps soft edges and still casts shadows. Two material resources with the same properties are still two materials: Forward+ cannot batch across them and both renderers bind each one, so share one .tres. cull_mode = CULL_DISABLED rasterizes both faces of every triangle; closed meshes never show their back faces and only need it when the camera goes inside (then CULL_FRONT).",
    check: "Run optimizer_audit again: the counts drop as materials are changed or shared. optimizer_bench before and after shows draw calls and frame time at the stations with foliage; compare screenshots for the cutout edges (raise or lower alpha_scissor_threshold).",
  },
};
