// World partition: cuts a world scene into chunk scenes on a grid and puts a GOStreamer where each container was.
// Small things go into detail chunks with a short load radius; things large enough to be seen from far go into far
// chunks with a long one, so the skyline stays while the detail streams.
import { ResourceFile, makeSection } from "../godot/tscn.mjs";
import { aabbRadius, unionAabb, xformAabb, invertTransform, mulTransform, num, refId, IDENTITY } from "../godot/variant.mjs";
import { World } from "../world.mjs";
import { autoCellSize, validateCellSize } from "../costmap.mjs";
import { distanceForPixels } from "../analyze/world.mjs";

const REF = /\b(ExtResource|SubResource)\("([^"]+)"\)/g;
const NODE_PATH = /NodePath\("([^"]*)"\)/g;
// File names Windows refuses, with any extension.
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const numOr = (v, d) => (typeof v === "number" ? v : d);
/** A file name from a node path or a resource id: letters and digits of any script, the rest becomes "_". */
const safeName = (s) => String(s).replace(/[^\p{L}\p{M}\p{N}_]/gu, "_") || "_";
const depthOf = (path) => (path === "." ? 0 : path.split("/").length);

/**
 * The world model, plus what partition needs that the audit does not: the world transform of every node of the
 * scene itself (the model emits no object for a plain Node3D, so a container has none), which nodes are hidden, and
 * the properties of each mesh node that a stand-in must copy to look the same.
 */
class PartitionWorld extends World {
  constructor(project) {
    super(project);
    this.nodeTransforms = new Map(); // node path in the top scene → world transform
    this.hidden = new Set(); // node paths from the top scene that are not drawn: visible = false there or above
  }
  emitNode(objects, base, type, prop, hasProp, sc, path, t) {
    const at = objects.length;
    super.emitNode(objects, base, type, prop, hasProp, sc, path, t);
    if (base.depth === 0) this.nodeTransforms.set(base.local, t);
    const up = base.path.includes("/") ? base.path.slice(0, base.path.lastIndexOf("/")) : ".";
    if (base.visible === false || (base.path !== "." && this.hidden.has(up))) this.hidden.add(base.path);
    const o = objects[at];
    if (!o || o.kind !== "mesh") return;
    const ref = (k) => this.refKey(path, sc.file, prop(k));
    const surfaces = [];
    for (let i = 0; i < Math.max(8, o.surfaces); i++) surfaces.push(ref(`surface_material_override/${i}`));
    o.look = { override: ref("material_override"), overlay: ref("material_overlay"), surfaces, castShadow: numOr(prop("cast_shadow"), 1), transparency: numOr(prop("transparency"), 0), layers: numOr(prop("layers"), 1) };
  }
}

/**
 * The lowest depth (segments below the root of the top scene) that a NodePath written on a node at depth `from`
 * passes through. A %Name segment jumps to the owner's unique node: to `uniqueDepth`, or out of reach (-Infinity)
 * when that owner is the top scene. An absolute path does not depend on where the node is (Infinity).
 */
function lowestDepth(from, raw, uniqueDepth) {
  const names = raw.split(":")[0];
  if (names.startsWith("/")) return Infinity;
  let d = from;
  let low = from;
  for (const seg of names.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") d--;
    else if (seg.startsWith("%")) {
      if (uniqueDepth === null) return -Infinity;
      d = uniqueDepth;
    } else d++;
    low = Math.min(low, d);
  }
  return low;
}

function refsIn(section) {
  const ext = new Set();
  const sub = new Set();
  const scan = (text) => {
    for (const m of text.matchAll(REF)) (m[1] === "ExtResource" ? ext : sub).add(m[2]);
  };
  scan(section.header());
  for (const p of section.props) scan(p.raw);
  return { ext, sub };
}

/** Containers: plain Node3D nodes of the scene itself with many children. */
function findContainers(file, minChildren, only) {
  const children = new Map();
  const byPath = new Map();
  for (const s of file.nodes) {
    const path = s.attrs.parent === undefined ? "." : ResourceFile.nodePath(s);
    byPath.set(path, s);
    if (s.attrs.parent !== undefined) {
      const parent = String(s.attrs.parent);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push({ path, section: s });
    }
  }
  const out = [];
  for (const [path, list] of children) {
    const s = byPath.get(path);
    if (!s || path === "." || list.length < minChildren) continue;
    if (only && !only.includes(path)) continue;
    if (s.attrs.type !== "Node3D" || s.has("script") || s.attrs.instance) continue;
    out.push({ path, section: s, children: list });
  }
  return { containers: out, children, byPath };
}

export function fixPartition(project, tx, { scene, cellSize, loadRadius, farRadius, minChildren = 24, nodes, pixels = 6, far = true, proxies = true } = {}) {
  validateCellSize(cellSize);
  if (!project.exists("addons/gameoptimizer/go_streamer.gd") && !tx.writes.has("addons/gameoptimizer/go_streamer.gd")) {
    return { partitioned: 0, error: "The runtime kit is not installed. Run fix `install` first: the chunks are loaded by addons/gameoptimizer/go_streamer.gd." };
  }
  const world = new PartitionWorld(project);
  const flat = world.flatten(scene);
  const text = tx.writes.get(scene) ?? project.text(scene);
  const file = new ResourceFile(text);
  const { containers, children } = findContainers(file, minChildren, nodes);
  if (containers.length === 0) return { partitioned: 0, message: `No container to partition: no plain Node3D with ${minChildren} or more children in ${scene}.` };
  // What refers to nodes by path: those nodes stay. A NodePath that names a child in any of its segments (a unique
  // name too: %Name) keeps that child.
  const pinned = new Set();
  for (const c of file.connections) for (const k of ["from", "to"]) pinned.add(String(c.attrs[k] ?? ""));
  const referencedNames = new Set();
  for (const m of text.matchAll(NODE_PATH)) for (const seg of m[1].split(":")[0].split("/")) referencedNames.add(seg.replace(/^%/, ""));
  const isPinned = (path) => {
    for (const p of pinned) if (p === path || p.startsWith(path + "/")) return true;
    return referencedNames.has(path.slice(path.lastIndexOf("/") + 1));
  };
  // A node that a scene file instances, when it is a text scene the model can read.
  const instanceOf = (s) => {
    const id = refId(s.attrs.instance);
    const ext = id === null ? null : file.ext.get(id);
    const target = ext ? project.resolveExt(ext.attrs, scene) : null;
    return target && /\.tscn$/i.test(target) ? target : null;
  };
  // How many levels above its root the NodePaths inside an instanced scene reach (0: they stay inside it).
  const climbs = new Map();
  const climbOf = (target, stack = new Set()) => {
    if (climbs.has(target)) return climbs.get(target);
    const sc = stack.has(target) || stack.size > 24 ? null : world.scene(target);
    let up = 0;
    if (sc) {
      stack.add(target);
      for (const node of sc.nodes.list) {
        const at = depthOf(node.path);
        for (const p of node.section.props) for (const m of p.raw.matchAll(NODE_PATH)) up = Math.max(up, -lowestDepth(at, m[1], 0));
        if (node.instance && /\.tscn$/i.test(node.instance)) up = Math.max(up, climbOf(node.instance, stack) - at);
      }
      stack.delete(target);
      climbs.set(target, up);
    }
    return up;
  };
  /**
   * Whether a container child has to stay for what it refers to. In a chunk its nodes are owned by the chunk's root
   * and sit one level deeper (under the chunk node), and node_paths exports are resolved when the chunk is
   * instantiated, before it is in the tree. So a unique name in it (%Name is looked up in the owner) and a NodePath
   * of it that leaves it would no longer resolve.
   */
  const mustStay = (ch) => {
    const depth = depthOf(ch.path);
    const stack = [ch];
    while (stack.length) {
      const n = stack.pop();
      const s = n.section;
      if (s.get("unique_name_in_owner") === true) return true;
      const at = depthOf(n.path);
      // A node of this scene is owned by its root, so %Name from it means a unique node of the whole scene. A section
      // without type or instance edits a node inside an instance, which that instance owns.
      const ownedHere = s.attrs.type !== undefined || s.attrs.instance !== undefined;
      for (const p of s.props) for (const m of p.raw.matchAll(NODE_PATH)) if (lowestDepth(at, m[1], ownedHere ? null : depth) < depth) return true;
      const target = instanceOf(s);
      if (target && at - climbOf(target) < depth) return true;
      stack.push(...(children.get(n.path) ?? []));
    }
    return false;
  };
  // Objects by the node path they belong to.
  const boundsOf = new Map(); // top-scene path of a container child → world box
  for (const o of flat.objects) {
    if (!o.aabb) continue;
    if (o.kind !== "mesh" && o.kind !== "multimesh" && o.kind !== "light" && o.kind !== "particles" && o.kind !== "csg") continue;
    for (const c of containers) {
      if (!o.path.startsWith(c.path + "/")) continue;
      const rest = o.path.slice(c.path.length + 1);
      const child = c.path + "/" + rest.split("/")[0];
      boundsOf.set(child, unionAabb(boundsOf.get(child), o.aabb));
    }
  }
  let all = null;
  for (const b of boundsOf.values()) all = unionAabb(all, b);
  const cell = cellSize ?? autoCellSize(all);
  const nearRadius = loadRadius ?? cell * 2.5;
  const streamerScript = "res://addons/gameoptimizer/go_streamer.gd";
  const sceneDir = scene.includes("/") ? scene.slice(0, scene.lastIndexOf("/")) : "";
  const base = scene.slice(scene.lastIndexOf("/") + 1).replace(/\.tscn$/, "");
  const chunkRoot = `${sceneDir ? sceneDir + "/" : ""}${base}_chunks`;
  const removeSections = new Set();
  const report = [];
  const sharedWritten = new Map(); // sub id → res path of the extracted .tres
  let totalChunks = 0;
  let totalMoved = 0;
  /** Writes a file this fix makes. Two contents for one path would lose one of them, so that is refused. */
  const put = (path, content) => {
    const before = tx.writes.get(project.rel(path));
    if (before !== undefined && before !== content) throw new Error(`partition: two different files would be written to ${path}`);
    tx.write(path, content);
  };
  /**
   * An [ext_resource] header of `owner` (a res-relative path) for a file this fix writes in another folder. Godot reads
   * a path without a scheme that is not absolute from the folder of the file that names it (ResourceLoaderText), so a
   * relative path is written as the res:// path it means there; type, uid and id stay as they are.
   */
  const extHeader = (sec, owner) => {
    const p = sec.attrs.path;
    // String::is_absolute_path: starts with / or \, or holds :/ or :\ (a scheme or a drive letter).
    if (typeof p !== "string" || !p || /^[/\\]|:[/\\]/.test(p)) return sec.header();
    const at = project.resolvePath(p, owner);
    if (at === ".." || at.startsWith("../")) return sec.header(); // outside the project: no res:// path names it
    return makeSection("ext_resource", { ...sec.attrs, path: `res://${at}` }).header();
  };
  // Names are compared in lower case: a case-insensitive file system (Windows, macOS) folds "Rock" and "rock" into
  // one file. What an earlier partition left in the chunk folder counts too.
  const onDisk = new Map();
  for (const f of project.files) if (f.toLowerCase().startsWith(chunkRoot.toLowerCase() + "/")) onDisk.set(f.toLowerCase(), f);
  const sharedNames = new Set();
  /** The shared-folder path for a resource: `name`.tres, or name_2, name_3... when that file holds something else. */
  const sharedPath = (name, content) => {
    for (let k = 1; ; k++) {
      const n = k === 1 ? name : `${name}_${k}`;
      if (sharedNames.has(n.toLowerCase()) || RESERVED.test(n)) continue;
      const path = `${chunkRoot}/shared/${n}.tres`;
      const there = onDisk.get(path.toLowerCase());
      if (there !== undefined && (there !== path || project.text(there) !== content)) continue;
      sharedNames.add(n.toLowerCase());
      return path;
    }
  };

  // A sub-resource that more than one chunk uses (or a chunk and the world scene, see below) becomes a file of its
  // own, so they share one copy (and the renderer can still batch across chunks). One that a single chunk uses is
  // written into that chunk.
  const useCount = new Map();
  const closure = (ids) => {
    const out = new Set();
    const visit = (id) => {
      if (out.has(id)) return;
      const sub = file.sub.get(id);
      if (!sub) return;
      out.add(id);
      for (const d of refsIn(sub).sub) visit(d);
    };
    for (const id of ids) visit(id);
    return out;
  };
  const isShared = (id) => (useCount.get(id) ?? 0) > 1;
  const subOrder = new Map([...file.sub.keys()].map((id, i) => [id, i]));
  const extracting = new Set();
  const extractShared = (id) => {
    if (sharedWritten.has(id)) return sharedWritten.get(id);
    if (extracting.has(id)) throw new Error(`partition: sub-resource ${id} of ${scene} refers to itself`);
    extracting.add(id);
    const sub = file.sub.get(id);
    const deps = [...closure(refsIn(sub).sub)].sort((x, y) => subOrder.get(x) - subOrder.get(y));
    const extLines = [];
    const exts = new Set(refsIn(sub).ext);
    const swapId = new Map();
    const inline = [];
    for (const d of deps) {
      if (isShared(d)) {
        const nid = `sh_${swapId.size + 1}`;
        swapId.set(d, nid);
        extLines.push(`[ext_resource type="${file.sub.get(d).attrs.type}" path="res://${extractShared(d)}" id="${nid}"]`);
      } else {
        inline.push(file.sub.get(d));
        for (const e of refsIn(file.sub.get(d)).ext) exts.add(e);
      }
    }
    for (const e of exts) if (file.ext.get(e)) extLines.push(extHeader(file.ext.get(e), scene));
    const swap = (t) => t.replace(/SubResource\("([^"]+)"\)/g, (m, sid) => (swapId.has(sid) ? `ExtResource("${swapId.get(sid)}")` : m));
    const lines = [`[gd_resource type="${sub.attrs.type}" load_steps=${inline.length + extLines.length + 1} format=3]`, ""];
    if (extLines.length) lines.push(...extLines, "");
    for (const x of inline) lines.push(x.header(), ...x.props.map((p) => swap(`${p.key} = ${p.raw}`)), "");
    lines.push("[resource]", ...sub.props.map((p) => swap(`${p.key} = ${p.raw}`)), "");
    const content = lines.join("\n");
    const path = sharedPath(safeName(id), content);
    sharedWritten.set(id, path);
    extracting.delete(id);
    put(path, content);
    return path;
  };
  const plans = []; // per container: cells with their sections, built first so use counts are known
  // A resource of another scene file (a mesh inside house.tscn) is copied to the shared folder for the stand-ins.
  const foreign = new Map();
  const foreignFile = (scenePath) => world.scene(scenePath)?.file ?? null;
  const extractForeign = (scenePath, id) => {
    const key = `${scenePath}::${id}`;
    if (foreign.has(key)) return foreign.get(key);
    const f = foreignFile(scenePath);
    const sub = f.sub.get(id);
    const deps = [];
    const seen = new Set([id]);
    const exts = new Set(refsIn(sub).ext);
    const visit = (x) => {
      for (const d of refsIn(x).sub) {
        if (seen.has(d) || !f.sub.get(d)) continue;
        seen.add(d);
        visit(f.sub.get(d));
        deps.push(f.sub.get(d));
        for (const e of refsIn(f.sub.get(d)).ext) exts.add(e);
      }
    };
    visit(sub);
    const lines = [`[gd_resource type="${sub.attrs.type}" load_steps=${deps.length + exts.size + 1} format=3]`, ""];
    for (const e of exts) if (f.ext.get(e)) lines.push(extHeader(f.ext.get(e), scenePath));
    if (exts.size) lines.push("");
    for (const x of deps) lines.push(x.header(), ...x.props.map((p) => `${p.key} = ${p.raw}`), "");
    lines.push("[resource]", ...sub.props.map((p) => `${p.key} = ${p.raw}`), "");
    const content = lines.join("\n");
    // Named after the scene file, so two scenes named house.tscn in different folders get two files.
    const sceneName = safeName(scenePath.slice(scenePath.lastIndexOf("/") + 1).replace(/\.tscn$/i, ""));
    const path = sharedPath(`${sceneName}__${safeName(id)}`, content);
    foreign.set(key, path);
    put(path, content);
    return path;
  };
  /**
   * Where a stand-in finds a mesh or material: {path, type}, {world: sub id, type} or {foreign: [scene, sub id],
   * type}, or null when it cannot be referenced from outside. Nothing is written until a stand-in is.
   */
  const resourceRef = (key, fallbackType) => {
    if (!key) return null;
    const at = key.indexOf("::");
    if (at < 0) return key.includes("#") ? null : { path: key, type: fallbackType };
    const scenePath = key.slice(0, at);
    const id = key.slice(at + 2);
    const sub = (scenePath === scene ? file : foreignFile(scenePath))?.sub.get(id);
    if (!sub) return null;
    return scenePath === scene ? { world: id, type: String(sub.attrs.type) } : { foreign: [scenePath, id], type: String(sub.attrs.type) };
  };
  /**
   * What a stand-in draws for a mesh: the mesh with the node's material, overlay, shadow mode, transparency and
   * layers. Null when a MultiMesh cannot look the same (it has one material_override for every surface, no
   * per-surface overrides).
   */
  const standInLook = (o) => {
    if (o.kind !== "mesh" || o.skinned || o.modelPath || !o.look) return null;
    const mesh = resourceRef(o.meshKey, "Mesh");
    if (!mesh) return null;
    const look = o.look;
    let key = look.override;
    if (!key) {
      const set = look.surfaces.filter(Boolean);
      if (set.length) {
        if (set.length !== o.surfaces || look.surfaces.slice(0, o.surfaces).some((k) => k !== set[0])) return null;
        key = set[0];
      }
    }
    const material = key ? resourceRef(key, "Material") : null;
    const overlay = look.overlay ? resourceRef(look.overlay, "Material") : null;
    if ((key && !material) || (look.overlay && !overlay)) return null;
    return { mesh, material, overlay, castShadow: look.castShadow, transparency: look.transparency, layers: look.layers };
  };

  // The drawn objects of every container child.
  const drawnOf = new Map();
  const lightReach = new Map();
  for (const o of flat.objects) {
    if (o.kind !== "mesh" && o.kind !== "multimesh" && o.kind !== "light") continue;
    for (const c of containers) {
      if (!o.path.startsWith(c.path + "/")) continue;
      const child = c.path + "/" + o.path.slice(c.path.length + 1).split("/")[0];
      if (o.kind === "light") {
        // A light is seen as far as it shines: to the end of its distance fade, or for ever without one.
        const reach = o.distanceFade ? o.fadeEnd : 4000;
        lightReach.set(child, Math.max(lightReach.get(child) ?? 0, reach));
        continue;
      }
      if (!drawnOf.has(child)) drawnOf.set(child, []);
      drawnOf.get(child).push(o);
    }
  }
  /** From how far an object is seen: where it is smaller than `pixels`, or its visibility range if that is nearer. */
  const seenFromOf = (o) => {
    const r = o.aabb ? aabbRadius(o.aabb) : 0;
    const bySize = distanceForPixels(r, pixels);
    return o.visEnd > 0 ? Math.min(bySize, o.visEnd + r) : bySize;
  };
  // Pass 1: assign every movable child to a cell and a layer. Inner containers first: a container that is streamed
  // inside another one keeps the child of the outer container that holds it in the world scene, so its nodes are
  // in its own chunks only.
  const streamed = new Set();
  const holdsStreamed = (path) => streamed.has(path) || [...streamed].some((p) => p.startsWith(path + "/"));
  const proxyRefs = new Set(); // sub-resource ids of the world scene that stand-ins use: always shared
  for (const c of [...containers].sort((a, b) => depthOf(b.path) - depthOf(a.path))) {
    const inv = invertTransform(world.nodeTransforms.get(c.path) ?? IDENTITY);
    const cells = new Map();
    let moved = 0;
    let kept = 0;
    for (const ch of c.children) {
      const s = ch.section;
      const wb = boundsOf.get(ch.path);
      if (!wb || s.attrs.owner !== undefined || (!s.attrs.type && !s.attrs.instance) || isPinned(ch.path) || holdsStreamed(ch.path) || mustStay(ch)) {
        kept++;
        continue;
      }
      const lb = xformAabb(inv, wb);
      const cx = Math.floor((lb[0] + lb[3]) / 2 / cell);
      const cz = Math.floor((lb[2] + lb[5]) / 2 / cell);
      const drawn = drawnOf.get(ch.path) ?? [];
      const lit = lightReach.get(ch.path) ?? 0;
      const seenFrom = Math.max(lit, ...drawn.map(seenFromOf));
      // What of this child is still seen beyond the load radius. If all of that can be drawn by a stand-in (plain
      // meshes with a mesh and material that can be referenced), the child streams with the detail and the
      // stand-in shows its large parts while it is not loaded. Otherwise it goes to a far chunk as it is.
      const farParts = drawn.filter((o) => seenFromOf(o) > nearRadius);
      let standIn = null;
      // A stand-in has no lights: a child whose light still shines beyond the load radius stays a real far chunk.
      if (proxies && far && farParts.length > 0 && lit <= nearRadius) {
        standIn = [];
        for (const o of farParts) {
          // A hidden mesh is not drawn, so its stand-in draws nothing either.
          if (world.hidden.has(o.path)) continue;
          const look = standInLook(o);
          if (!look) {
            standIn = null;
            break;
          }
          standIn.push({ o, ...look });
        }
      }
      const layer = far && seenFrom > nearRadius && !standIn ? "far" : "near";
      const key = `${cx},${cz},${layer}`;
      if (!cells.has(key)) cells.set(key, { cx, cz, layer, items: [], aabb: null, maxSeen: 0, standIns: new Map(), standInSeen: 0 });
      const e = cells.get(key);
      e.items.push(ch);
      e.aabb = unionAabb(e.aabb, lb);
      e.maxSeen = Math.max(e.maxSeen, seenFrom);
      for (const part of standIn ?? []) {
        const gk = [part.mesh, part.material, part.overlay, part.castShadow, part.transparency, part.layers].map((x) => JSON.stringify(x)).join("|");
        if (!e.standIns.has(gk)) e.standIns.set(gk, { mesh: part.mesh, material: part.material, overlay: part.overlay, castShadow: part.castShadow, transparency: part.transparency, layers: part.layers, items: [], seen: 0, radius: 0 });
        const g = e.standIns.get(gk);
        g.items.push(mulTransform(inv, part.o.transform));
        g.seen = Math.max(g.seen, seenFromOf(part.o));
        e.standInSeen = Math.max(e.standInSeen, seenFromOf(part.o));
      }
      moved++;
    }
    if (moved === 0 || moved < minChildren) continue;
    streamed.add(c.path);
    for (const e of cells.values()) {
      e.nodes = [];
      e.ext = new Set();
      const direct = new Set();
      for (const ch of e.items) {
        const stack = [ch];
        while (stack.length) {
          const n = stack.shift();
          e.nodes.push(n);
          const r = refsIn(n.section);
          for (const x of r.ext) e.ext.add(x);
          for (const x of r.sub) direct.add(x);
          stack.unshift(...(children.get(n.path) ?? []));
        }
      }
      e.subs = closure(direct);
      for (const id of e.subs) useCount.set(id, (useCount.get(id) ?? 0) + 1);
      for (const g of e.standIns.values()) for (const r of [g.mesh, g.material, g.overlay]) if (r?.world) proxyRefs.add(r.world);
    }
    plans.push({ c, cells, moved, kept });
  }
  plans.sort((a, b) => containers.indexOf(a.c) - containers.indexOf(b.c));
  for (const id of closure(proxyRefs)) useCount.set(id, (useCount.get(id) ?? 0) + 2);
  // What stays in the world scene counts as one more user. A sub-resource that the world and a chunk both use is one
  // object while they are one scene (SceneState::instantiate hands every node the same Ref), so it goes to the shared
  // folder and the world loads that file too, instead of keeping a copy of its own. One with resource_local_to_scene
  // is duplicated for every scene that is instantiated anyway: the world adds no use for it, only for what it holds.
  const movedSections = new Set(plans.flatMap((p) => [...p.cells.values()].flatMap((e) => e.nodes.map((n) => n.section))));
  const worldDirect = new Set();
  for (const s of file.sections) {
    if (s.tag === "ext_resource" || s.tag === "sub_resource" || movedSections.has(s)) continue;
    for (const x of refsIn(s).sub) worldDirect.add(x);
  }
  const worldSubs = closure(worldDirect);
  for (const id of worldSubs) if (file.sub.get(id).get("resource_local_to_scene") !== true) useCount.set(id, (useCount.get(id) ?? 0) + 1);
  let standInScenes = 0;
  // One folder and manifest per container. Names that come out the same ("Trees 1" and "Trees_1", or two names in a
  // script other than Latin), also on a case-insensitive file system, get _2, _3...; a container whose name needs no
  // change keeps it. A folder or manifest already on disk is taken unless it is this container's own.
  const folderNames = new Set(["shared"]);
  const folderOf = new Map();
  const folderFree = (name, c) => {
    if (folderNames.has(name.toLowerCase()) || RESERVED.test(name)) return false;
    const manifest = `${chunkRoot}/${name}.gostream.json`;
    if (onDisk.get(manifest.toLowerCase()) === manifest) {
      try {
        const m = JSON.parse(project.text(manifest));
        return m.container === c.path && m.source_scene === `res://${scene}`;
      } catch {
        return false;
      }
    }
    const folder = `${chunkRoot}/${name}/`.toLowerCase();
    return !onDisk.has(manifest.toLowerCase()) && ![...onDisk.keys()].some((f) => f.startsWith(folder));
  };
  const plain = (c) => safeName(c.path) === c.path;
  for (const { c } of [...plans].sort((a, b) => Number(plain(b.c)) - Number(plain(a.c)))) {
    const name = safeName(c.path);
    let k = 1;
    while (!folderFree(k === 1 ? name : `${name}_${k}`, c)) k++;
    folderOf.set(c, k === 1 ? name : `${name}_${k}`);
    folderNames.add(folderOf.get(c).toLowerCase());
  }
  const editables = file.sections.filter((s) => s.tag === "editable");
  // Pass 2: write the chunk scenes and the manifests.
  for (const { c, cells, moved, kept } of plans) {
    const safe = folderOf.get(c);
    const chunks = [];
    const prefix = c.path + "/";
    for (const e of cells.values()) {
      const id = `c_${e.cx}_${e.cz}${e.layer === "far" ? "_far" : ""}`.replace(/-/g, "m");
      const path = `${chunkRoot}/${safe}/${id}.tscn`;
      const extLines = [];
      const swapId = new Map();
      const inline = [];
      const exts = new Set(e.ext);
      for (const sid of [...e.subs].sort((x, y) => subOrder.get(x) - subOrder.get(y))) {
        if (isShared(sid)) {
          const nid = `sh_${swapId.size + 1}`;
          swapId.set(sid, nid);
          extLines.push(`[ext_resource type="${file.sub.get(sid).attrs.type}" path="res://${extractShared(sid)}" id="${nid}"]`);
        } else {
          inline.push(file.sub.get(sid));
          for (const x of refsIn(file.sub.get(sid)).ext) exts.add(x);
        }
      }
      // A shared resource's own dependencies live in its file, not here.
      const inlineIds = new Set(inline.map((x) => String(x.attrs.id)));
      for (const x of exts) if (file.ext.get(x)) extLines.push(extHeader(file.ext.get(x), scene));
      const swap = (t) => t.replace(/SubResource\("([^"]+)"\)/g, (m, sid) => (swapId.has(sid) ? `ExtResource("${swapId.get(sid)}")` : m));
      const lines = [`[gd_scene load_steps=${extLines.length + inline.length + 1} format=3]`, ""];
      if (extLines.length) lines.push(...extLines, "");
      for (const x of inline) {
        // Only keep an inlined dependency if something in this chunk still points at it.
        if (!inlineIds.has(String(x.attrs.id))) continue;
        lines.push(x.header(), ...x.props.map((p) => swap(`${p.key} = ${p.raw}`)), "");
      }
      lines.push(`[node name="${id}" type="Node3D"]`, "");
      for (const n of e.nodes) {
        const s = n.section;
        removeSections.add(s);
        const parent = String(s.attrs.parent);
        const newParent = parent === c.path ? "." : parent.slice(prefix.length);
        lines.push(swap(s.header().replace(/ parent="[^"]*"/, ` parent="${newParent}"`)));
        if (s.props.length) lines.push(swap(s.props.map((p) => `${p.key} = ${p.raw}`).join("\n")));
        lines.push("");
      }
      // Editable children of an instance that moves ([editable path=...]) are marked in the chunk, relative to its
      // root: Godot applies the mark by path when it instantiates the scene and keeps the overrides when it saves.
      for (const s of editables) {
        const at = String(s.attrs.path ?? "");
        if (!e.items.some((ch) => at === ch.path || at.startsWith(ch.path + "/"))) continue;
        removeSections.add(s);
        lines.push(`[editable path=${JSON.stringify(at.slice(prefix.length))}]`, "");
      }
      put(path, lines.join("\n"));
      const entry = { id: `${safe}/${id}`, scene: `res://${path}`, center: [(e.aabb[0] + e.aabb[3]) / 2, (e.aabb[1] + e.aabb[4]) / 2, (e.aabb[2] + e.aabb[5]) / 2].map(round), aabb: e.aabb.map(round), cost: e.nodes.length };
      if (e.layer === "far") {
        const fr = farRadius ?? Math.min(4000, Math.max(nearRadius * 1.5, Math.round(e.maxSeen)));
        entry.load_radius = round(fr);
        entry.unload_radius = round(fr + cell * 0.75);
        entry.layer = "far";
      }
      if (e.standIns.size) {
        // The stand-in: one MultiMesh per mesh and material, nothing else. Shown while the chunk is not loaded.
        const ext = new Map(); // res path → id
        const extLines2 = [];
        const refOf = (r) => {
          const path = r.world ? extractShared(r.world) : r.foreign ? extractForeign(...r.foreign) : r.path;
          if (!ext.has(path)) {
            ext.set(path, `r_${ext.size + 1}`);
            extLines2.push(`[ext_resource type="${r.type}" path="res://${path}" id="${ext.get(path)}"]`);
          }
          return `ExtResource("${ext.get(path)}")`;
        };
        const subs = [];
        const nodes2 = [];
        let k = 0;
        for (const g of e.standIns.values()) {
          k++;
          const o0 = g.items[0];
          const origin = [o0[9], o0[10], o0[11]];
          const buf = [];
          let reach = 0;
          for (const t of g.items) {
            buf.push(t[0], t[1], t[2], t[9] - origin[0], t[3], t[4], t[5], t[10] - origin[1], t[6], t[7], t[8], t[11] - origin[2]);
            reach = Math.max(reach, Math.hypot(t[9] - origin[0], t[11] - origin[2]));
          }
          subs.push(`[sub_resource type="MultiMesh" id="mm_${k}"]`, "transform_format = 1", `instance_count = ${g.items.length}`, `mesh = ${refOf(g.mesh)}`, `buffer = PackedFloat32Array(${buf.map(num).join(", ")})`, "");
          nodes2.push(`[node name="StandIn${k}" type="MultiMeshInstance3D" parent="."]`, `transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${origin.map(num).join(", ")})`, `multimesh = SubResource("mm_${k}")`);
          if (g.material) nodes2.push(`material_override = ${refOf(g.material)}`);
          if (g.overlay) nodes2.push(`material_overlay = ${refOf(g.overlay)}`);
          if (g.castShadow !== 1) nodes2.push(`cast_shadow = ${num(g.castShadow)}`);
          if (g.transparency !== 0) nodes2.push(`transparency = ${num(g.transparency)}`);
          if (g.layers !== 1) nodes2.push(`layers = ${num(g.layers)}`);
          if (g.seen < 3600) nodes2.push(`visibility_range_end = ${num(Math.round(g.seen + reach))}`, `visibility_range_end_margin = ${num(Math.max(2, Math.round(g.seen * 0.08)))}`);
          nodes2.push("");
        }
        const proxyPath = `${chunkRoot}/${safe}/${id}_standin.tscn`;
        put(proxyPath, [`[gd_scene load_steps=${extLines2.length + k + 1} format=3]`, "", ...extLines2, "", ...subs, `[node name="${id}_standin" type="Node3D"]`, "", ...nodes2].join("\n"));
        entry.lod_scene = `res://${proxyPath}`;
        entry.lod_radius = round(Math.min(4000, e.standInSeen + cell));
        standInScenes++;
      }
      chunks.push(entry);
    }
    const manifestPath = `${chunkRoot}/${safe}.gostream.json`;
    put(manifestPath, JSON.stringify({ version: 1, cell_size: cell, load_radius: round(nearRadius), unload_radius: round(nearRadius + cell * 0.75), source_scene: `res://${scene}`, container: c.path, chunks }, null, 1) + "\n");
    // The container becomes the streamer, in place: same name, same transform, same remaining children.
    let extId = [...file.ext.entries()].find(([, s]) => s.attrs.path === streamerScript)?.[0];
    if (!extId) {
      extId = file.newExtId("go");
      file.addResourceSection(makeSection("ext_resource", { type: "Script", path: streamerScript, id: extId }));
    }
    c.section.set("script", `ExtResource("${extId}")`);
    c.section.set("manifest_path", `"res://${manifestPath}"`);
    totalChunks += chunks.length;
    totalMoved += moved;
    report.push({ container: c.path, moved, kept, chunks: chunks.length, far_chunks: chunks.filter((x) => x.layer === "far").length, far_radius_max: Math.max(0, ...chunks.map((x) => x.load_radius ?? 0)), manifest: manifestPath });
  }
  if (totalMoved === 0) return { partitioned: 0, message: "Nothing could be moved: too few container children can leave the world scene. Children stay when a connection or a NodePath refers to them, when they hold a node with a unique name (%Name) or a NodePath that points out of them, or when they hold a streamed container." };
  // Drop the moved nodes, then resources nothing refers to any more.
  file.sections = file.sections.filter((s) => !removeSections.has(s));
  // The world refers to what went to the shared folder by that file (ResourceLoader caches by path, so the world, its
  // chunks and their stand-ins hold one object); its own copy is then unused and dropped below.
  const toShared = (id) => worldSubs.has(id) && sharedWritten.has(id);
  const worldExt = new Map(); // sub id → id of the world's ext_resource for its shared file
  const toExt = (t) =>
    t.replace(/SubResource\("([^"]+)"\)/g, (m, sid) => {
      if (!toShared(sid)) return m;
      if (!worldExt.has(sid)) {
        const nid = file.newExtId("sh");
        file.addResourceSection(makeSection("ext_resource", { type: String(file.sub.get(sid).attrs.type), path: `res://${sharedWritten.get(sid)}`, id: nid }));
        worldExt.set(sid, nid);
      }
      return `ExtResource("${worldExt.get(sid)}")`;
    });
  for (const s of [...file.sections]) {
    if (s.tag === "ext_resource" || (s.tag === "sub_resource" && toShared(String(s.attrs.id)))) continue;
    for (const p of s.props) {
      const t = toExt(p.raw);
      if (t !== p.raw) s.set(p.key, t);
    }
  }
  for (let pass = 0; pass < 6; pass++) {
    const used = { ext: new Set(), sub: new Set() };
    for (const s of file.sections) {
      const r = refsIn(s);
      for (const x of r.ext) used.ext.add(x);
      for (const x of r.sub) used.sub.add(x);
    }
    const before = file.sections.length;
    file.sections = file.sections.filter((s) => !((s.tag === "ext_resource" && !used.ext.has(String(s.attrs.id))) || (s.tag === "sub_resource" && !used.sub.has(String(s.attrs.id)))));
    if (file.sections.length === before) break;
  }
  file.reindex();
  file.bumpLoadSteps();
  tx.write(scene, file.toString());
  return {
    partitioned: report.length,
    chunks: totalChunks,
    stand_ins: standInScenes,
    nodes_moved: totalMoved,
    cell_size: cell,
    load_radius: round(nearRadius),
    containers: report,
    chunk_folder: chunkRoot,
    note: "Each container is now a GOStreamer that loads its chunks around the active camera. While a chunk is not loaded, its stand-in draws the parts that are large enough to be seen from there (meshes only: no physics, lights or scripts). Code that looked up moved nodes by path must wait for GOStreamer.chunk_loaded or use groups. Tune load_radius, frame_budget_ms and predictive on the streamer nodes.",
  };
}

const round = (v) => Math.round(v * 100) / 100;
export { mulTransform, num };
