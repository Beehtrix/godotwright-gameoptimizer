// The world model: every scene flattened into the objects the renderer and the physics engine will see, with world
// transforms, boxes, triangle counts and surfaces. Built from the files alone; Godot is not needed.
import { ResourceFile } from "./godot/tscn.mjs";
import { IDENTITY, toTransform, mulTransform, xformAabb, unionAabb, refId, isCall, aabbRadius, transformScale, invertTransform } from "./godot/variant.mjs";
import { readModel } from "./godot/glb.mjs";

const MESH_NODES = new Set(["MeshInstance3D", "SoftBody3D"]);
const LIGHTS = new Set(["DirectionalLight3D", "OmniLight3D", "SpotLight3D"]);
const BODIES = new Set(["StaticBody3D", "RigidBody3D", "CharacterBody3D", "AnimatableBody3D", "VehicleBody3D", "Area3D", "PhysicalBone3D"]);
const CSG = new Set(["CSGBox3D", "CSGSphere3D", "CSGCylinder3D", "CSGTorus3D", "CSGPolygon3D", "CSGMesh3D", "CSGCombiner3D"]);
const PARTICLES = new Set(["GPUParticles3D", "CPUParticles3D"]);
const OTHER = new Set(["OccluderInstance3D", "VoxelGI", "LightmapGI", "ReflectionProbe", "Decal", "FogVolume", "WorldEnvironment", "Camera3D", "GridMap", "Label3D", "Sprite3D", "AnimatedSprite3D", "SubViewport", "NavigationRegion3D", "Skeleton3D", "AnimationPlayer", "AnimationTree", "VisibleOnScreenEnabler3D", "VisibleOnScreenNotifier3D", "AudioStreamPlayer3D"]);
// Node classes of Godot 4.7 that are no Node3D (the class reference): a Node3D under one of them neither moves nor
// hides with what is above it (Node3D takes its parent only when that is a Node3D). Classes ending in 2D are none
// either. A class not known here (a GDExtension type) counts as a Node3D, as before.
const NOT_NODE3D = new Set(
  ("Node Viewport SubViewport Window CanvasLayer ParallaxBackground ParallaxLayer WorldEnvironment AnimationMixer AnimationPlayer AnimationTree AudioStreamPlayer Timer HTTPRequest " +
    "InstancePlaceholder MissingNode MultiplayerSpawner MultiplayerSynchronizer NavigationAgent3D ResourcePreloader ShaderGlobalsOverride StatusIndicator AcceptDialog ConfirmationDialog " +
    "FileDialog Popup PopupMenu PopupPanel CanvasItem CanvasGroup CanvasModulate BackBufferCopy Control Container BoxContainer HBoxContainer VBoxContainer GridContainer " +
    "MarginContainer CenterContainer PanelContainer ScrollContainer SplitContainer HSplitContainer VSplitContainer TabContainer FlowContainer HFlowContainer VFlowContainer " +
    "AspectRatioContainer FoldableContainer SubViewportContainer GraphEdit GraphElement GraphFrame GraphNode Label RichTextLabel LineEdit TextEdit CodeEdit Button BaseButton " +
    "CheckBox CheckButton LinkButton MenuButton OptionButton ColorPickerButton TextureButton ColorPicker ColorRect TextureRect NinePatchRect ReferenceRect Panel ItemList Tree " +
    "MenuBar TabBar Range ProgressBar TextureProgressBar ScrollBar HScrollBar VScrollBar Slider HSlider VSlider SpinBox Separator HSeparator VSeparator VideoStreamPlayer " +
    "TileMap TileMapLayer TouchScreenButton VirtualJoystick").split(" ")
);
/** Whether a node of this class is a Node3D, so that its Node3D children take its transform and visibility. */
export function isNode3D(type) {
  return !type || !(NOT_NODE3D.has(type) || type.endsWith("2D"));
}
/** Scene files Godot imports from 3D models: an instance of one is a model with a Node3D root (see emitModel). */
const MODEL_SCENES = /\.(glb|gltf|fbx|blend|dae|obj)$/i;

function n(v, d) {
  return typeof v === "number" ? v : d;
}
function vec3(v, d) {
  return isCall(v, "Vector3") ? v.args : d;
}
function vec2(v, d) {
  return isCall(v, "Vector2") ? v.args : d;
}

/** Triangles and box of a primitive mesh resource, from its type and properties (Godot's defaults where unset). */
export function primitiveMesh(type, get) {
  switch (type) {
    // The counts follow the generators in scene/resources/3d/primitive_meshes.cpp: rows run from 0 to rings + 1
    // (subdivisions + 1), and every quad of a row is two triangles.
    case "BoxMesh": {
      const s = vec3(get("size"), [1, 1, 1]);
      const w = n(get("subdivide_width"), 0) + 1;
      const h = n(get("subdivide_height"), 0) + 1;
      const d = n(get("subdivide_depth"), 0) + 1;
      // Front and back, left and right, top and bottom: two faces of w*h, h*d and d*w quads.
      return { triangles: 4 * (w * h + h * d + d * w), aabb: [-s[0] / 2, -s[1] / 2, -s[2] / 2, s[0] / 2, s[1] / 2, s[2] / 2] };
    }
    case "SphereMesh": {
      const r = n(get("radius"), 0.5);
      const h = n(get("height"), 1);
      return { triangles: n(get("radial_segments"), 64) * (n(get("rings"), 32) + 1) * 2, aabb: [-r, -h / 2, -r, r, h / 2, r] };
    }
    case "CapsuleMesh": {
      const r = n(get("radius"), 0.5);
      const h = n(get("height"), 2);
      // Top hemisphere, cylinder and bottom hemisphere, rings + 1 rows each.
      return { triangles: n(get("radial_segments"), 64) * (n(get("rings"), 8) + 1) * 6, aabb: [-r, -h / 2, -r, r, h / 2, r] };
    }
    case "CylinderMesh": {
      const top = n(get("top_radius"), 0.5);
      const bottom = n(get("bottom_radius"), 0.5);
      const r = Math.max(top, bottom);
      const h = n(get("height"), 2);
      const seg = n(get("radial_segments"), 64);
      const caps = (get("cap_top") !== false && top > 0 ? seg : 0) + (get("cap_bottom") !== false && bottom > 0 ? seg : 0);
      return { triangles: seg * (n(get("rings"), 4) + 1) * 2 + caps, aabb: [-r, -h / 2, -r, r, h / 2, r] };
    }
    case "PlaneMesh":
    case "QuadMesh": {
      const s = vec2(get("size"), type === "QuadMesh" ? [1, 1] : [2, 2]);
      const tris = (n(get("subdivide_width"), 0) + 1) * (n(get("subdivide_depth"), 0) + 1) * 2;
      const flat = type === "QuadMesh" && n(get("orientation"), 2) === 2;
      return { triangles: tris, aabb: flat ? [-s[0] / 2, -s[1] / 2, 0, s[0] / 2, s[1] / 2, 0] : [-s[0] / 2, 0, -s[1] / 2, s[0] / 2, 0, s[1] / 2] };
    }
    case "PrismMesh": {
      const s = vec3(get("size"), [1, 1, 1]);
      return { triangles: 8, aabb: [-s[0] / 2, -s[1] / 2, -s[2] / 2, s[0] / 2, s[1] / 2, s[2] / 2] };
    }
    case "TorusMesh": {
      const r = n(get("outer_radius"), 1);
      return { triangles: n(get("rings"), 64) * n(get("ring_segments"), 32) * 2, aabb: [-r, -r / 2, -r, r, r / 2, r] };
    }
    case "TextMesh":
      return { triangles: 2000, aabb: [-1, -0.5, -0.1, 1, 0.5, 0.1] };
    case "RibbonTrailMesh":
    case "TubeTrailMesh":
      return { triangles: 200, aabb: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] };
    default:
      return null;
  }
}

/** Triangles, surfaces and box of an ArrayMesh written as text (`_surfaces = [{...}]`). */
function arrayMeshInfo(section) {
  const surfaces = section.get("_surfaces");
  if (!Array.isArray(surfaces)) return { triangles: null, surfaces: 1, aabb: null };
  let triangles = 0;
  let aabb = null;
  for (const s of surfaces) {
    const prim = n(s.primitive, 3);
    const count = n(s.index_count, 0) || n(s.vertex_count, 0);
    triangles += prim === 3 ? Math.floor(count / 3) : prim === 4 ? Math.max(0, count - 2) : 0;
    if (isCall(s.aabb, "AABB")) {
      const a = s.aabb.args;
      aabb = unionAabb(aabb, [a[0], a[1], a[2], a[0] + a[3], a[1] + a[4], a[2] + a[5]]);
    }
  }
  return { triangles, surfaces: surfaces.length, aabb, lods: surfaces.some((s) => Array.isArray(s.lods) && s.lods.length > 0) };
}

export class World {
  constructor(project) {
    this.project = project;
    this.scenes = new Map(); // res path → {path, file, nodes} (null: no text scene)
    this.meshInfoCache = new Map();
    this.resourceFiles = new Map(); // res path of a .tres → ResourceFile (null: none)
    // A value of a property written in one file and used on a node of another (an override): the file it came from.
    // ExtResource and SubResource ids belong to the file that writes them, so a reference resolves there.
    this.owners = new WeakMap();
    this.warnings = [];
  }

  scene(path) {
    if (this.scenes.has(path)) return this.scenes.get(path);
    const text = this.project.text(path);
    let out = null;
    if (text !== null && /^\[gd_scene/.test(text)) {
      const file = new ResourceFile(text);
      out = { path, file, nodes: this.buildTree(file, path) };
    }
    this.scenes.set(path, out);
    return out;
  }

  buildTree(file, scenePath) {
    const byPath = new Map();
    const list = [];
    for (const s of file.nodes) {
      const isRoot = s.attrs.parent === undefined;
      const path = isRoot ? "." : ResourceFile.nodePath(s);
      const node = {
        path,
        name: String(s.attrs.name),
        type: typeof s.attrs.type === "string" ? s.attrs.type : null,
        parent: isRoot ? null : String(s.attrs.parent),
        section: s,
        instance: null,
        children: [],
        groups: Array.isArray(s.attrs.groups) ? s.attrs.groups : [],
      };
      const inst = refId(s.attrs.instance);
      if (inst !== null) {
        const ext = file.ext.get(inst);
        if (ext) node.instance = this.project.resolveExt(ext.attrs, scenePath);
      }
      node.isOverride = !node.type && !node.instance && !isRoot;
      byPath.set(path, node);
      list.push(node);
      if (!isRoot) {
        const parent = byPath.get(node.parent);
        if (parent) parent.children.push(node);
        else node.orphanParent = true; // a node inside an instanced scene
      }
    }
    // Nodes of this file that Godot adds under a node of an instanced or inherited scene (editable children, a node
    // added under a node of the base scene): by the node of this file they hang from, the instance or the root.
    const addedUnder = new Map();
    for (const node of list) {
      if (node.parent === null || node.isOverride) continue;
      const parent = byPath.get(node.parent);
      if (parent && !parent.isOverride) continue;
      let at = node.parent;
      let anchor = null;
      for (;;) {
        const n = byPath.get(at);
        if (n && !n.isOverride) {
          anchor = n;
          break;
        }
        if (at === ".") break;
        at = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : ".";
      }
      if (!anchor || !anchor.instance) continue; // under a node that is not there: Godot leaves it out
      if (!addedUnder.has(anchor.path)) addedUnder.set(anchor.path, []);
      addedUnder.get(anchor.path).push(node);
    }
    return { list, byPath, root: list[0] ?? null, addedUnder };
  }

  /** A property value that a section of `file` (res path `path`) holds, remembered as written there. */
  own(value, path, file) {
    if (value !== null && typeof value === "object" && !this.owners.has(value)) this.owners.set(value, { path, file });
    return value;
  }
  /** The properties of a section as an override layer (key → value), each value remembering its file. */
  layerOf(section, path, file) {
    const m = new Map();
    for (const p of section.props) m.set(p.key, this.own(section.get(p.key), path, file));
    return m;
  }
  /** The file a reference value was written in: its own when it is an override, else the given one. */
  ownerOf(value, path, file) {
    return (value !== null && typeof value === "object" && this.owners.get(value)) || { path, file };
  }

  /** The text resource at a res path, parsed once (null when it is none). */
  resourceFile(path) {
    if (this.resourceFiles.has(path)) return this.resourceFiles.get(path);
    const t = /\.tres$/i.test(path) ? this.project.text(path) : null;
    const f = t ? new ResourceFile(t) : null;
    this.resourceFiles.set(path, f);
    return f;
  }

  /**
   * The resource a property points at: {key, type, section, path, file}. A SubResource is a section of the file that
   * wrote the reference; an ExtResource .tres is that file's [resource] section (section null when it is not text).
   */
  resource(scenePath, file, value) {
    const id = refId(value);
    if (id === null) return null;
    ({ path: scenePath, file } = this.ownerOf(value, scenePath, file));
    if (!file) return null;
    if (value.$ === "SubResource") {
      const sub = file.sub.get(id);
      return sub ? { key: `${scenePath}::${id}`, type: String(sub.attrs.type), section: sub, path: scenePath, file } : null;
    }
    const ext = file.ext.get(id);
    if (!ext) return null;
    const path = this.project.resolveExt(ext.attrs, scenePath);
    if (!path) return null;
    const rf = this.resourceFile(path);
    return { key: path, type: String(rf?.head?.attrs.type ?? ext.attrs.type ?? ""), section: rf?.sections.find((s) => s.tag === "resource") ?? null, path, file: rf };
  }

  /** Resolves a `mesh = ...` value to {key, triangles, surfaces, aabb, source}. */
  meshInfo(scenePath, file, value) {
    const id = refId(value);
    if (id === null) return null;
    ({ path: scenePath, file } = this.ownerOf(value, scenePath, file));
    if (!file) return null;
    if (value.$ === "SubResource") {
      const key = `${scenePath}::${id}`;
      if (this.meshInfoCache.has(key)) return this.meshInfoCache.get(key);
      const sub = file.sub.get(id);
      let info = null;
      if (sub) {
        const type = String(sub.attrs.type);
        const prim = primitiveMesh(type, (k) => sub.get(k));
        if (prim) info = { key, type, surfaces: 1, ...prim, material: this.refKey(scenePath, file, sub.get("material")), primitive: true };
        else if (type === "ArrayMesh") info = { key, type, ...arrayMeshInfo(sub) };
        else info = { key, type, triangles: null, surfaces: 1, aabb: null };
      }
      this.meshInfoCache.set(key, info);
      return info;
    }
    const ext = file.ext.get(id);
    if (!ext) return null;
    const path = this.project.resolveExt(ext.attrs, scenePath);
    if (!path) return null;
    if (this.meshInfoCache.has(path)) return this.meshInfoCache.get(path);
    let info = { key: path, type: String(ext.attrs.type ?? "Mesh"), triangles: null, surfaces: 1, aabb: null, path };
    if (/\.obj$/i.test(path)) {
      const t = this.project.text(path) ?? "";
      let tris = 0;
      let aabb = null;
      for (const line of t.split("\n")) {
        if (line.startsWith("f ")) tris += Math.max(1, line.trim().split(/\s+/).length - 3);
        else if (line.startsWith("v ")) {
          const p = line.split(/\s+/).slice(1, 4).map(Number);
          aabb = unionAabb(aabb, [...p, ...p]);
        }
      }
      info = { ...info, triangles: tris, aabb, surfaces: Math.max(1, (t.match(/^usemtl /gm) ?? []).length) };
    } else if (/\.tres$/i.test(path)) {
      const f = this.resourceFile(path);
      if (f) {
        const res = f.sections.find((s) => s.tag === "resource");
        const type = String(f.head?.attrs.type ?? "");
        const prim = res && primitiveMesh(type, (k) => res.get(k));
        if (prim) info = { ...info, type, ...prim, material: this.refKey(path, f, res.get("material")), primitive: true };
        else if (res) info = { ...info, type, ...arrayMeshInfo(res) };
      }
    }
    this.meshInfoCache.set(path, info);
    return info;
  }

  refKey(scenePath, file, value) {
    const id = refId(value);
    if (id === null) return null;
    ({ path: scenePath, file } = this.ownerOf(value, scenePath, file));
    if (value.$ === "SubResource") return `${scenePath}::${id}`;
    const ext = file?.ext.get(id);
    return ext ? this.project.resolveExt(ext.attrs, scenePath) : null;
  }

  /** The class of a scene's root, through inherited scenes. A model's root is a Node3D unless its import says. */
  rootType(path, depth = 0) {
    if (MODEL_SCENES.test(path)) {
      const t = this.project.importOf(path)?.param("nodes/root_type");
      return typeof t === "string" && t ? t : "Node3D";
    }
    const root = this.scene(path)?.nodes.root;
    if (!root) return null;
    if (root.type) return root.type;
    return root.instance && depth < 24 ? this.rootType(root.instance, depth + 1) : null;
  }
  /**
   * A property of a scene's root as its files write it (the base scene's for an inherited root), or undefined. An
   * instance node keeps these unless it sets its own: Godot does not save a value that equals the instanced one.
   */
  rootProp(path, key, depth = 0) {
    if (MODEL_SCENES.test(path)) return undefined;
    const sc = this.scene(path);
    const root = sc?.nodes.root;
    if (!root) return undefined;
    if (root.section.has(key)) return this.own(root.section.get(key), path, sc.file);
    return root.instance && depth < 24 ? this.rootProp(root.instance, key, depth + 1) : undefined;
  }

  /**
   * Flattens a scene into objects. Each object: {kind, type, path (node path from the top scene), scene (file that
   * owns the node section), local (path inside that file), transform, aabb (world), triangles, surfaces, ...}.
   * As in Godot: a Node3D takes the transform and visibility of its parent only when that is a Node3D (and the
   * transform not when it is top_level); the properties the scenes above set on nodes of an instanced or inherited
   * scene win, the outermost first; nodes added under nodes of an instanced scene are placed there.
   */
  flatten(scenePath, { maxObjects = 2_000_000 } = {}) {
    const objects = [];
    const stats = { nodes: 0, scripts: 0, instances: 0, depthLimit: false, truncated: false };
    const stack = new Set();
    const layer = (into, key, props) => {
      let m = into.get(key);
      if (!m) into.set(key, (m = new Map()));
      for (const [k, v] of props) m.set(k, v);
    };
    /**
     * Walks one scene file. `parentT` is the world transform of the Node3D its root hangs under (null when that is no
     * Node3D: the root's transform is then its world transform), `parentVisible` whether that one is visible in the
     * tree, `prefix` the root's path from the top scene, `overrides` what the scenes above set on its nodes (local
     * path → key → value). Returns, by local node path, the transform and visibility that node's children get.
     */
    const walkScene = (path, parentT, parentVisible, prefix, depth, overrides) => {
      if (depth > 24 || stack.has(path)) {
        stats.depthLimit = true;
        return null;
      }
      const sc = this.scene(path);
      if (!sc || !sc.nodes.root) return null;
      stack.add(path);
      const placed = new Map();
      const merge = (at, inner) => {
        if (inner) for (const [k, v] of inner) placed.set(k === "." ? at : at === "." ? k : `${at}/${k}`, v);
      };
      // This file's nodes under nodes inside the instance (or base scene) at `at`, placed from those nodes.
      const addInside = (at, inner, atHere) => {
        for (const o of sc.nodes.addedUnder.get(at) ?? []) {
          const rel = at === "." ? o.parent : o.parent.slice(at.length + 1);
          let rec = inner?.get(rel);
          // A node of a model that the reader does not keep (it has no mesh): from the nearest one it keeps.
          for (let up = rel; !rec && up !== "."; ) {
            up = up.includes("/") ? up.slice(0, up.lastIndexOf("/")) : ".";
            const r = inner?.get(up);
            if (r) {
              if (r.model) rec = r;
              break;
            }
          }
          if (!rec) {
            const w = `${path}: ${o.path} hangs under ${o.parent}, which ${inner ? "is not in the scene it instances" : "could not be read"}; it is left out.`;
            if (!this.warnings.includes(w)) this.warnings.push(w);
            continue;
          }
          visit(o, rec.t, rec.visible, atHere ? `${atHere}/${rel}` : rel, true);
        }
      };
      const visit = (node, pT, pVis, pPath, inside) => {
        if (node.isOverride) return;
        if (objects.length >= maxObjects) {
          stats.truncated = true;
          return;
        }
        const isRoot = node.parent === null;
        if (!isRoot || depth === 0) stats.nodes++; // the root of an instanced or inherited scene is the node above
        const s = node.section;
        const here = isRoot ? prefix : pPath === "." || pPath === "" ? node.name : `${pPath}/${node.name}`;
        const ov = overrides?.get(node.path);
        const inst = node.instance;
        const prop = (k) => (ov && ov.has(k) ? ov.get(k) : s.has(k) ? s.get(k) : inst ? this.rootProp(inst, k) : undefined);
        const hasProp = (k) => (ov && ov.has(k)) || s.has(k) || (inst ? this.rootProp(inst, k) !== undefined : false);
        const type = node.type;
        const spatial = isNode3D(type ?? (inst ? this.rootType(inst) : null));
        const local = toTransform(prop("transform"));
        const t = pT && prop("top_level") !== true ? (local === IDENTITY ? pT : mulTransform(pT, local)) : local;
        // Visible in the tree: this node and every Node3D above it, up to one whose parent is no Node3D.
        const visible = (!spatial || pVis !== false) && prop("visible") !== false;
        const mine = { t: spatial ? t : null, visible: spatial ? visible : true };
        placed.set(node.path, mine);
        const base = { type, path: here || ".", scene: path, local: node.path, depth, transform: t, script: this.refKey(path, sc.file, prop("script")), visible, groups: node.groups, inInstance: depth > 0 || inside, section: depth === 0 ? s : null };
        // An instance's script is counted once, on the root of the scene it instances (which gets this node's values).
        if (base.script && !inst) stats.scripts++;
        if (inst) {
          const at = isRoot ? "." : node.path;
          // What this file and the ones above set on nodes of the instanced (or inherited) scene, by their path in it.
          const childOv = new Map();
          if (isRoot) {
            layer(childOv, ".", this.layerOf(s, path, sc.file));
            for (const o of sc.nodes.list) if (o.isOverride) layer(childOv, o.path, this.layerOf(o.section, path, sc.file));
            if (overrides) for (const [k, m] of overrides) layer(childOv, k, m);
          } else {
            stats.instances++;
            const pre = node.path + "/";
            layer(childOv, ".", this.layerOf(s, path, sc.file));
            for (const o of sc.nodes.list) if (o.isOverride && o.path.startsWith(pre)) layer(childOv, o.path.slice(pre.length), this.layerOf(o.section, path, sc.file));
            if (ov) layer(childOv, ".", ov);
            if (overrides) for (const [k, m] of overrides) if (k.startsWith(pre)) layer(childOv, k.slice(pre.length), m);
          }
          let inner = null;
          if (/\.(glb|gltf)$/i.test(inst)) {
            inner = this.emitModel(objects, inst, t, here, base, childOv);
            stats.nodes += inner.size - 1;
            if (base.script) stats.scripts++;
          } else if (/\.(tscn|scn)$/i.test(inst)) {
            if (!isRoot) objects.push({ ...base, kind: "instance", target: inst, aabb: null });
            const mark = objects.length;
            inner = walkScene(inst, pT, pVis, here, depth + 1, childOv);
            if (!isRoot) objects[mark - 1].span = [mark, objects.length];
          } else {
            // A model Godot imports as a scene that this reader cannot open (.fbx, .blend, .dae): still a placed copy.
            objects.push({ ...base, kind: "instance", target: inst, aabb: null, model: MODEL_SCENES.test(inst) });
            if (base.script) stats.scripts++;
          }
          const rec = inner?.get(".") ?? mine;
          placed.set(node.path, rec);
          merge(node.path, inner);
          for (const c of node.children) visit(c, rec.t, rec.visible, here, inside);
          addInside(at, inner, here);
          return;
        }
        this.emitNode(objects, base, type, prop, hasProp, sc, path, t);
        for (const c of node.children) visit(c, mine.t, mine.visible, here, inside);
      };
      visit(sc.nodes.root, parentT, parentVisible, prefix, false);
      stack.delete(path);
      return placed;
    };
    walkScene(scenePath, IDENTITY, true, "", 0, null);
    return { scene: scenePath, objects, stats };
  }

  /**
   * A glTF model placed as a scene: its instance object, then one mesh object per mesh node. `ov` holds what the
   * scenes above set on the model's nodes, by node path ("." the root): an inherited scene or editable children
   * override a mesh node's transform, visibility, shadow, visibility range and materials (the importer gives a
   * MeshInstance3D that casts shadows and has no range). Returns the model's node paths with the transform and
   * visibility their children get ({model: true}: a node without a mesh has the transform of the nearest one above
   * it that the reader keeps).
   */
  emitModel(objects, target, t, here, base, ov) {
    const model = readModel(this.project.abs(target));
    const imp = this.project.importOf(target);
    const lods = imp?.param("meshes/generate_lods");
    objects.push({ ...base, kind: "instance", target, aabb: model.aabb ? xformAabb(t, model.aabb) : null, model: true });
    const start = objects.length;
    // Godot names a model's nodes with . : @ / " % replaced by _ (String::validate_node_name).
    const godotPath = (p) => p.split("/").map((seg) => seg.replace(/[.:@/"%]/g, "_")).join("/");
    const get = (p, k) => {
      const m = ov?.get(p);
      return m && m.has(k) ? m.get(k) : undefined;
    };
    const nodes = new Map([[".", { t, visible: base.visible, model: true }]]);
    const known = new Map([["", { model: IDENTITY, world: t }]]); // the root and the mesh nodes: model and world transforms
    for (const it of model.instances) {
      const path = godotPath(it.node);
      const parts = path.split("/");
      let visible = base.visible;
      for (let k = 1; k <= parts.length; k++) {
        const at = parts.slice(0, k).join("/");
        if (get(at, "visible") === false) visible = false;
        if (k < parts.length && !nodes.has(at)) nodes.set(at, { t: null, visible, model: true });
      }
      const parent = parts.slice(0, -1).join("/");
      let anc = parent;
      while (anc && !known.has(anc)) anc = anc.includes("/") ? anc.slice(0, anc.lastIndexOf("/")) : "";
      const a = known.get(anc);
      const own = get(path, "transform");
      // An overridden transform replaces the node's own; it is placed exactly when its parent's transform is known.
      const rel = own !== undefined && anc === parent ? toTransform(own) : mulTransform(invertTransform(a.model), it.transform);
      const wt = mulTransform(a.world, rel);
      known.set(path, { model: it.transform, world: wt });
      nodes.set(path, { t: wt, visible, model: true });
      const mesh = model.meshes[it.mesh];
      let material = this.refKey(base.scene, null, get(path, "material_override"));
      for (let i = 0; i < 8 && !material; i++) material = this.refKey(base.scene, null, get(path, `surface_material_override/${i}`));
      objects.push({
        ...base,
        section: null,
        inInstance: true,
        kind: "mesh",
        type: "MeshInstance3D",
        path: here ? `${here}/${path}` : path,
        meshKey: `${target}#${it.mesh}`,
        materialKey: material ?? `${target}#m${it.materials.join(",")}`,
        triangles: it.triangles,
        surfaces: it.surfaces,
        aabb: mesh.aabb ? xformAabb(wt, mesh.aabb) : null,
        transform: wt,
        visible,
        castShadow: n(get(path, "cast_shadow"), 1) !== 0,
        visEnd: n(get(path, "visibility_range_end"), 0),
        visBegin: n(get(path, "visibility_range_begin"), 0),
        hasLods: lods !== false,
        skinned: it.skinned,
        modelPath: target,
        script: null,
      });
    }
    // A node without a mesh: the transform of the nearest node above it that is known.
    for (const [p, rec] of nodes) {
      if (rec.t) continue;
      let up = p;
      while (up && !known.has(up)) up = up.includes("/") ? up.slice(0, up.lastIndexOf("/")) : "";
      rec.t = known.get(up).world;
    }
    objects[start - 1].span = [start, objects.length];
    objects[start - 1].triangles = model.triangles;
    objects[start - 1].surfaces = model.surfaces;
    return nodes;
  }

  emitNode(objects, base, type, prop, hasProp, sc, path, t) {
    if (!type) return;
    if (MESH_NODES.has(type)) {
      const info = this.meshInfo(path, sc.file, prop("mesh"));
      let override = null;
      for (let i = 0; i < 8 && !override; i++) override = this.refKey(path, sc.file, prop(`surface_material_override/${i}`));
      const material = this.refKey(path, sc.file, prop("material_override")) ?? override ?? info?.material ?? null;
      objects.push({
        ...base,
        kind: "mesh",
        meshKey: info?.key ?? null,
        meshType: info?.type ?? null,
        materialKey: material,
        triangles: info?.triangles ?? null,
        surfaces: info?.surfaces ?? 1,
        aabb: info?.aabb ? xformAabb(t, info.aabb) : pointBox(t),
        localAabb: info?.aabb ?? null,
        castShadow: n(prop("cast_shadow"), 1) !== 0,
        visEnd: n(prop("visibility_range_end"), 0),
        visBegin: n(prop("visibility_range_begin"), 0),
        giMode: n(prop("gi_mode"), 1),
        hasLods: info?.lods ?? (info?.path ? undefined : false),
        skinned: hasProp("skeleton") && String(prop("skeleton")) !== "",
        primitive: !!info?.primitive,
        hasBlendShapes: false,
      });
      return;
    }
    if (type === "MultiMeshInstance3D") {
      // The MultiMesh: a sub-resource of the file that set it, or a .tres of its own.
      const res = this.resource(path, sc.file, prop("multimesh"));
      const mm = res?.section ?? null;
      const allocated = mm ? n(mm.get("instance_count"), 0) : 0;
      // visible_instance_count limits how many are drawn (-1: all of them); the buffer keeps its size.
      const shown = mm ? n(mm.get("visible_instance_count"), -1) : -1;
      const count = shown >= 0 ? Math.min(shown, allocated) : allocated;
      const info = mm ? this.meshInfo(res.path, res.file, mm.get("mesh")) : null;
      // The box of a MultiMesh: its instance origins, grown by the mesh's radius at the largest instance scale.
      let box = null;
      const buf = mm?.get("buffer");
      if (buf && buf.$ && count > 0 && n(mm.get("transform_format"), 0) === 1) {
        const data = buf.args;
        const stride = Math.round(data.length / allocated);
        if (stride >= 12) {
          let scale = 0;
          box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
          for (let k = 0, i = 0; k < count && i + 11 < data.length; k++, i += stride) {
            const p = [data[i + 3], data[i + 7], data[i + 11]];
            for (let a = 0; a < 3; a++) {
              if (p[a] < box[a]) box[a] = p[a];
              if (p[a] > box[a + 3]) box[a + 3] = p[a];
            }
            scale = Math.max(scale, Math.hypot(data[i], data[i + 4], data[i + 8]), Math.hypot(data[i + 1], data[i + 5], data[i + 9]), Math.hypot(data[i + 2], data[i + 6], data[i + 10]));
          }
          const grow = (info?.aabb ? aabbRadius(info.aabb) : 0.5) * (scale || 1);
          box = [box[0] - grow, box[1] - grow, box[2] - grow, box[3] + grow, box[4] + grow, box[5] + grow];
        }
      }
      objects.push({ ...base, kind: "multimesh", count, meshKey: info?.key ?? null, triangles: info?.triangles != null ? info.triangles * count : null, surfaces: info?.surfaces ?? 1, aabb: box ? xformAabb(t, box) : pointBox(t), castShadow: n(prop("cast_shadow"), 1) !== 0, visEnd: n(prop("visibility_range_end"), 0), visBegin: n(prop("visibility_range_begin"), 0) });
      return;
    }
    if (type === "GridMap" && this.emitGridMap(objects, base, prop, sc, path, t)) return;
    if (LIGHTS.has(type)) {
      objects.push({
        ...base,
        kind: "light",
        shadow: prop("shadow_enabled") === true,
        range: type === "OmniLight3D" ? n(prop("omni_range"), 5) : type === "SpotLight3D" ? n(prop("spot_range"), 5) : Infinity,
        distanceFade: prop("distance_fade_enabled") === true,
        fadeEnd: n(prop("distance_fade_begin"), 40) + n(prop("distance_fade_length"), 10),
        shadowMode: type === "DirectionalLight3D" ? n(prop("directional_shadow_mode"), 2) : type === "OmniLight3D" ? n(prop("omni_shadow_mode"), 1) : 0,
        shadowMaxDistance: n(prop("directional_shadow_max_distance"), 100),
        bake: n(prop("light_bake_mode"), 2),
        aabb: pointBox(t),
      });
      return;
    }
    if (BODIES.has(type)) {
      objects.push({ ...base, kind: "body", aabb: pointBox(t) });
      return;
    }
    if (type === "CollisionShape3D" || type === "CollisionPolygon3D") {
      const v = prop("shape");
      const res = this.resource(path, sc.file, v);
      let shapeType = null;
      let faces = 0;
      if (res?.section) {
        shapeType = res.type || null;
        const data = res.section.get("data");
        if (shapeType === "ConcavePolygonShape3D" && data && data.$) faces = Math.floor(data.args.length / 9);
      } else if (refId(v) !== null) shapeType = "external";
      objects.push({ ...base, kind: "collider", shapeType, faces, disabled: prop("disabled") === true, aabb: pointBox(t) });
      return;
    }
    if (CSG.has(type)) {
      objects.push({ ...base, kind: "csg", collision: prop("use_collision") === true, aabb: pointBox(t), triangles: 200, surfaces: 1 });
      return;
    }
    if (PARTICLES.has(type)) {
      objects.push({ ...base, kind: "particles", amount: n(prop("amount"), 8), hasAabb: hasProp("visibility_aabb"), lifetime: n(prop("lifetime"), 1), aabb: pointBox(t), surfaces: 1 });
      return;
    }
    if (type === "WorldEnvironment") {
      const env = this.resource(path, sc.file, prop("environment"))?.section ?? null;
      const flag = (k) => env?.get(k) === true;
      objects.push({ ...base, kind: "environment", sdfgi: flag("sdfgi_enabled"), ssao: flag("ssao_enabled"), ssil: flag("ssil_enabled"), ssr: flag("ssr_enabled"), glow: flag("glow_enabled"), volumetricFog: flag("volumetric_fog_enabled"), fog: flag("fog_enabled"), sdfgiCascades: n(env?.get("sdfgi_cascades"), 4), aabb: null });
      return;
    }
    if (type === "Camera3D") {
      objects.push({ ...base, kind: "camera", far: n(prop("far"), 4000), near: n(prop("near"), 0.05), fov: n(prop("fov"), 75), current: prop("current") === true, aabb: pointBox(t) });
      return;
    }
    if (type === "ReflectionProbe") {
      objects.push({ ...base, kind: "probe", updateAlways: n(prop("update_mode"), 0) === 1, aabb: pointBox(t) });
      return;
    }
    if (OTHER.has(type)) {
      objects.push({ ...base, kind: type === "OccluderInstance3D" ? "occluder" : type === "VoxelGI" || type === "LightmapGI" ? "gi" : "other", aabb: pointBox(t) });
      return;
    }
    if (base.script) objects.push({ ...base, kind: "scripted", aabb: null });
  }

  /**
   * A GridMap: its cells (data.cells, three int32 per cell: x and y as int16 in the first, z in the second, the item
   * in the low 16 bits of the third) drawn as Godot draws them, one MultiMesh per item and octant (cell_octant_size
   * cells a side), at cell * cell_size plus half a cell where cell_center_* is on, cell_scale times the item's mesh.
   * False when the cells or the MeshLibrary cannot be read (the node is then an "other" object, as before).
   */
  emitGridMap(objects, base, prop, sc, path, t) {
    const cells = prop("data")?.cells;
    const lib = this.resource(path, sc.file, prop("mesh_library"));
    if (!isCall(cells, "PackedInt32Array") || !lib?.section) return false;
    const size = vec3(prop("cell_size"), [2, 2, 2]);
    const octant = Math.max(1, n(prop("cell_octant_size"), 8));
    const offset = ["cell_center_x", "cell_center_y", "cell_center_z"].map((k, a) => (prop(k) === false ? 0 : size[a] / 2));
    const scale = n(prop("cell_scale"), 1);
    const items = new Map();
    const item = (id) => {
      if (!items.has(id)) {
        const mesh = lib.section.get(`item/${id}/mesh`);
        const info = mesh === undefined ? null : this.meshInfo(lib.path, lib.file, mesh);
        const mt = toTransform(lib.section.get(`item/${id}/mesh_transform`));
        items.set(id, info ? { info, radius: (info.aabb ? aabbRadius(xformAabb(mt, info.aabb)) + Math.hypot(mt[9], mt[10], mt[11]) : 0.5) * Math.abs(scale), shadow: n(lib.section.get(`item/${id}/mesh_cast_shadow`), 1) !== 0 } : null);
      }
      return items.get(id);
    };
    const groups = new Map(); // item|octant → {item, count, box}
    const a = cells.args;
    for (let i = 0; i + 2 < a.length; i += 3) {
      const id = a[i + 2] & 0xffff;
      const it = item(id);
      if (!it) continue;
      const c = [(a[i] << 16) >> 16, a[i] >> 16, (a[i + 1] << 16) >> 16];
      const key = `${id}|${c.map((v) => Math.floor(v / octant)).join(",")}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { it, count: 0, box: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity] }));
      g.count++;
      for (let k = 0; k < 3; k++) {
        const p = c[k] * size[k] + offset[k];
        g.box[k] = Math.min(g.box[k], p - g.it.radius);
        g.box[k + 3] = Math.max(g.box[k + 3], p + g.it.radius);
      }
    }
    for (const g of groups.values()) {
      const info = g.it.info;
      objects.push({ ...base, kind: "multimesh", gridMap: true, count: g.count, meshKey: info.key ?? null, triangles: info.triangles != null ? info.triangles * g.count : null, surfaces: info.surfaces ?? 1, aabb: xformAabb(t, g.box), castShadow: g.it.shadow, visEnd: 0, visBegin: 0 });
    }
    if (!groups.size) objects.push({ ...base, kind: "other", aabb: pointBox(t) });
    return true;
  }
}

function pointBox(t) {
  return [t[9], t[10], t[11], t[9], t[10], t[11]];
}

/** Totals over a flattened scene. */
export function summarize(flat) {
  const sum = { nodes: flat.stats.nodes, meshInstances: 0, uniqueMeshes: 0, multimeshes: 0, multimeshInstances: 0, triangles: 0, trianglesUnknown: 0, surfaces: 0, materials: 0, lights: 0, shadowLights: 0, bodies: 0, colliders: 0, trimeshColliders: 0, particles: 0, csg: 0, occluders: 0, scripts: flat.stats.scripts, instances: flat.stats.instances, bounds: null };
  const meshes = new Set();
  const mats = new Set();
  for (const o of flat.objects) {
    if (o.kind === "mesh") {
      sum.meshInstances++;
      if (o.triangles == null) sum.trianglesUnknown++;
      else sum.triangles += o.triangles;
      sum.surfaces += o.surfaces;
      if (o.meshKey) meshes.add(o.meshKey);
      if (o.materialKey) mats.add(o.materialKey);
      if (o.aabb) sum.bounds = unionAabb(sum.bounds, o.aabb);
    } else if (o.kind === "multimesh") {
      sum.multimeshes++;
      sum.multimeshInstances += o.count;
      sum.triangles += o.triangles ?? 0;
      sum.surfaces += o.surfaces;
      if (o.aabb) sum.bounds = unionAabb(sum.bounds, o.aabb);
    } else if (o.kind === "light") {
      sum.lights++;
      if (o.shadow) sum.shadowLights++;
    } else if (o.kind === "body") sum.bodies++;
    else if (o.kind === "collider") {
      sum.colliders++;
      if (o.shapeType === "ConcavePolygonShape3D") sum.trimeshColliders++;
    } else if (o.kind === "particles") sum.particles++;
    else if (o.kind === "csg") sum.csg++;
    else if (o.kind === "occluder") sum.occluders++;
  }
  sum.uniqueMeshes = meshes.size;
  sum.materials = mats.size;
  // Forward+ and Mobile draw identical mesh and material pairs in one instanced call when they sort together:
  // the number of distinct pairs is the floor of the draw calls per pass, the number of surfaces the ceiling.
  const pairs = new Map();
  for (const o of flat.objects) {
    if (o.kind === "mesh") pairs.set(`${o.meshKey}|${o.materialKey}`, o.surfaces);
  }
  sum.batches = [...pairs.values()].reduce((a, b) => a + b, 0) + sum.multimeshes;
  if (sum.bounds) sum.extent = [sum.bounds[3] - sum.bounds[0], sum.bounds[4] - sum.bounds[1], sum.bounds[5] - sum.bounds[2]].map((x) => Math.round(x * 10) / 10);
  return sum;
}

export { aabbRadius, transformScale };
