// glTF 2.0 reader (.glb and .gltf): what a model costs to draw, without loading it in Godot.
import { readFileSync, openSync, readSync, closeSync, existsSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { imageInfoFromBuffer, imageInfo } from "./image.mjs";
import { xformAabb, unionAabb, mulTransform, IDENTITY } from "./variant.mjs";

function readGlbJson(path) {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(20);
    readSync(fd, head, 0, 20, 0);
    if (head.readUInt32LE(0) !== 0x46546c67) return null;
    const jsonLen = head.readUInt32LE(12);
    const json = Buffer.alloc(jsonLen);
    readSync(fd, json, 0, jsonLen, 20);
    const binStart = 20 + jsonLen + 8;
    return {
      doc: JSON.parse(json.toString("utf8")),
      readBin(offset, length) {
        const fd2 = openSync(path, "r");
        try {
          const b = Buffer.alloc(length);
          readSync(fd2, b, 0, length, binStart + offset);
          return b;
        } finally {
          closeSync(fd2);
        }
      },
    };
  } finally {
    closeSync(fd);
  }
}

function nodeMatrix(n) {
  if (n.matrix) {
    const m = n.matrix; // column-major 4x4
    return [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10], m[12], m[13], m[14]];
  }
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y - z * w) * sy, 2 * (x * z + y * w) * sz,
    2 * (x * y + z * w) * sx, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z - x * w) * sz,
    2 * (x * z - y * w) * sx, 2 * (y * z + x * w) * sy, (1 - 2 * (x * x + y * y)) * sz,
    tx, ty, tz,
  ];
}

/**
 * The path of a glTF image `uri` as Godot resolves it (GLTFDocument::_parse_images): uri_file_decode, joined to the
 * model's folder, simplified. Null for an embedded (data:) image, an absolute URI or a path that leaves the root.
 * `dir` is the model's folder, "" for the root.
 */
export function imageUriPath(dir, uri) {
  const rel = imageUriFile(uri);
  if (rel === null) return null;
  const p = posix.normalize((dir ? `${dir}/` : "") + rel);
  return p === "." || p === ".." || p.startsWith("../") ? null : p;
}

/** A glTF image `uri` decoded as Godot does, relative to the model's folder; null for data:, any scheme, or "/...". */
function imageUriFile(uri) {
  if (typeof uri !== "string" || uri === "" || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(uri) || uri.startsWith("/")) return null;
  return uriFileDecode(uri).replace(/\\/g, "/");
}

/**
 * String::uri_file_decode: %XX with digits or upper-case hex becomes that byte; a % without two such characters
 * after it is kept, a % with one is dropped; "+" stays. It never fails, unlike decodeURIComponent.
 */
function uriFileDecode(s) {
  const src = Buffer.from(s, "utf8");
  const out = [];
  const hex = (c) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46);
  for (let i = 0; i < src.length; i++) {
    if (src[i] === 0x25 && i + 2 < src.length) {
      if (hex(src[i + 1])) {
        if (hex(src[i + 2])) {
          out.push(parseInt(String.fromCharCode(src[i + 1], src[i + 2]), 16));
          i += 2;
        }
      } else out.push(src[i]);
    } else out.push(src[i]);
  }
  return Buffer.from(out).toString("utf8");
}

const cache = new Map(); // path → {stamps, out}

/** What a cached read depends on: size and change times of the file; null when it cannot be read. */
function stamp(path) {
  try {
    const s = statSync(path);
    return `${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch {
    return null;
  }
}

/**
 * Summary of a glTF model: meshes, instances with boxes in model space, triangles, surfaces, materials, images. A
 * result is reused while the model and the image files it read are unchanged (a long-running MCP server sees edits).
 */
export function readModel(path) {
  const hit = cache.get(path);
  if (hit && hit.stamps.every(([f, st]) => stamp(f) === st)) return hit.out;
  const deps = [path];
  let out = null;
  try {
    out = readModelUncached(path, deps);
  } catch (e) {
    out = { error: String(e.message ?? e), instances: [], meshes: [], triangles: 0, surfaces: 0, materials: 0, images: [], aabb: null };
  }
  cache.set(path, { stamps: deps.map((f) => [f, stamp(f)]), out });
  return out;
}

function readModelUncached(path, deps = []) {
  let doc;
  let readBin = null;
  if (/\.glb$/i.test(path)) {
    const g = readGlbJson(path);
    if (!g) throw new Error("not a GLB file");
    doc = g.doc;
    readBin = g.readBin;
  } else doc = JSON.parse(readFileSync(path, "utf8"));
  const acc = doc.accessors ?? [];
  const meshes = (doc.meshes ?? []).map((m, index) => {
    let triangles = 0;
    let vertices = 0;
    let aabb = null;
    const materials = [];
    for (const p of m.primitives ?? []) {
      const pos = acc[p.attributes?.POSITION];
      const count = p.indices !== undefined ? (acc[p.indices]?.count ?? 0) : (pos?.count ?? 0);
      const mode = p.mode ?? 4;
      triangles += mode === 4 ? Math.floor(count / 3) : mode === 5 || mode === 6 ? Math.max(0, count - 2) : 0;
      vertices += pos?.count ?? 0;
      if (pos?.min && pos?.max) aabb = unionAabb(aabb, [...pos.min, ...pos.max]);
      materials.push(p.material ?? -1);
    }
    return { index, name: m.name ?? `mesh_${index}`, surfaces: (m.primitives ?? []).length, triangles, vertices, aabb, materials, skinned: false };
  });
  const instances = [];
  const nodes = doc.nodes ?? [];
  const sceneDef = (doc.scenes ?? [])[doc.scene ?? 0];
  const gltf = gltfNodes(doc, meshes, path);
  // Node paths as Godot names them on import (GLTFDocument naming, version 2: the default since Godot 4.5).
  const paths = new Map();
  for (const g of godotTree({ gltf }, 2).nodes) if (g.gltf >= 0 && g.kind === "mesh") paths.set(g.gltf, g.path);
  const visit = (i, parentT, seen) => {
    const n = nodes[i];
    if (!n || seen.has(i)) return;
    seen.add(i);
    const t = mulTransform(parentT, nodeMatrix(n));
    if (n.mesh !== undefined && meshes[n.mesh]) {
      const m = meshes[n.mesh];
      if (n.skin !== undefined) m.skinned = true;
      instances.push({ node: paths.get(i) ?? gltf.nodes[i].name, mesh: n.mesh, transform: t, aabb: m.aabb ? xformAabb(t, m.aabb) : null, triangles: m.triangles, surfaces: m.surfaces, materials: m.materials, skinned: n.skin !== undefined });
    }
    for (const c of n.children ?? []) visit(c, t, seen);
  };
  for (const r of sceneDef?.nodes ?? []) visit(r, IDENTITY, new Set());
  const images = (doc.images ?? []).map((im, index) => {
    let info = null;
    try {
      if (im.bufferView !== undefined && readBin) {
        const bv = doc.bufferViews[im.bufferView];
        info = imageInfoFromBuffer(readBin(bv.byteOffset ?? 0, Math.min(bv.byteLength, 1 << 16)));
        if (info) info.bytes = bv.byteLength;
      } else if (im.uri && !im.uri.startsWith("data:")) {
        const rel = imageUriFile(im.uri);
        const f = rel ? join(dirname(path), rel) : null;
        if (f) deps.push(f);
        if (f && existsSync(f)) info = imageInfo(f);
      }
    } catch {
      /* unreadable image: leave it out */
    }
    // `name` is free text (Blender writes the file stem); `uri` is where the file is.
    return { index, name: im.name ?? im.uri ?? `image_${index}`, uri: typeof im.uri === "string" ? im.uri : null, embedded: im.bufferView !== undefined, ...(info ?? {}) };
  });
  let aabb = null;
  for (const it of instances) aabb = unionAabb(aabb, it.aabb);
  return {
    meshes,
    instances,
    aabb,
    triangles: instances.reduce((a, b) => a + b.triangles, 0),
    surfaces: instances.reduce((a, b) => a + b.surfaces, 0),
    materials: (doc.materials ?? []).length,
    materialInfo: (doc.materials ?? []).map((m) => ({ name: m.name, alphaMode: m.alphaMode ?? "OPAQUE", doubleSided: !!m.doubleSided })),
    images,
    skins: (doc.skins ?? []).length,
    animations: (doc.animations ?? []).length,
    lights: doc.extensions?.KHR_lights_punctual?.lights?.length ?? 0,
    gltf,
  };
}

// ---- the scene tree Godot's importer makes of a glTF file ---------------------------------------------------------

/** The glTF nodes as GLTFDocument::_parse_nodes reads them, the skins' joints, the scene's roots and its name. */
function gltfNodes(doc, meshes, path) {
  const raw = Array.isArray(doc.nodes) ? doc.nodes : [];
  const idx = (v, len) => (Number.isInteger(v) && v >= 0 && v < len ? v : -1);
  const nodes = raw.map((n) => {
    n = n && typeof n === "object" ? n : {};
    return {
      name: n.name === undefined || n.name === null ? "" : String(n.name),
      mesh: idx(n.mesh, meshes.length),
      skin: idx(n.skin, (doc.skins ?? []).length),
      camera: Number.isInteger(n.camera) ? n.camera : -1,
      light: Number.isInteger(n.extensions?.KHR_lights_punctual?.light) ? n.extensions.KHR_lights_punctual.light : -1,
      children: (Array.isArray(n.children) ? n.children : []).filter((c) => idx(c, raw.length) >= 0),
      parent: -1,
      matrix: nodeMatrix(n),
      visible: n.extensions?.KHR_node_visibility?.visible !== false,
    };
  });
  // The last parent that lists a node as its child wins, as in _parse_nodes.
  nodes.forEach((n, i) => n.children.forEach((c) => (nodes[c].parent = i)));
  const scenes = Array.isArray(doc.scenes) ? doc.scenes : [];
  const scene = scenes[Number.isInteger(doc.scene) ? doc.scene : 0];
  const stem = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1).replace(/\.[^.]*$/, "");
  const sceneName = typeof scene?.name === "string" && scene.name !== "" && !scene.name.startsWith("Scene") ? scene.name : stem;
  return {
    nodes,
    skins: (doc.skins ?? []).map((s) => (Array.isArray(s?.joints) ? s.joints.filter((j) => idx(j, raw.length) >= 0) : [])),
    sceneRoots: (Array.isArray(scene?.nodes) ? scene.nodes : []).filter((r) => idx(r, raw.length) >= 0),
    hasScenes: scenes.length > 0,
    sceneName,
    singleRoot: Array.isArray(doc.extensionsUsed) && doc.extensionsUsed.includes("GODOT_single_root") && nodes.length > 0,
  };
}

/** String::validate_node_name: . : @ / " % become _. */
export const validateNodeName = (s) => String(s).replace(/[.:@/"%]/g, "_");

const trees = new WeakMap(); // a model's glTF nodes → naming version → tree

/**
 * The node tree Godot's glTF importer (GLTFDocument, Godot 4.3 to 4.7) makes of a model read by readModel, before
 * ResourceImporterScene's name suffixes: {nodes, rootLocal, rootMesh}. `nodes` in tree order, each {path, name, parent (index in
 * nodes, -1 for the root's children), local (transform relative to its parent), kind ("mesh", "skeleton",
 * "attachment" for a BoneAttachment3D, "node"), gltf (node index, -1 for a node the importer adds), mesh, skinned,
 * visible}. Names follow _assign_node_names: unique in the file, validated, an unnamed node is Mesh, Camera or Node
 * (Mesh2 and Camera3D under naming version 0), Skeleton3D is reserved. Joints are bones of a Skeleton3D, not nodes;
 * a node under a joint hangs from a BoneAttachment3D named after the bone, and a skinned mesh is moved under its
 * Skeleton3D (_process_mesh_instances). `rootLocal` is the root's own transform and `rootMesh` its mesh, in a
 * GODOT_single_root file (whose first node is the root).
 */
export function godotTree(model, namingVersion = 2) {
  const g = model?.gltf;
  if (!g) return { nodes: [], rootLocal: IDENTITY };
  let byVersion = trees.get(g);
  if (!byVersion) trees.set(g, (byVersion = new Map()));
  const v = namingVersion === 0 ? 0 : namingVersion === 1 ? 1 : 2;
  if (!byVersion.has(v)) byVersion.set(v, buildGodotTree(g, v));
  return byVersion.get(v);
}

function buildGodotTree(g, v) {
  const N = g.nodes;
  const n = N.length;
  // ---- skeletons: SkinTool::_determine_skeletons ----
  const joint = N.map(() => false);
  for (const s of g.skins) for (const j of s) joint[j] = true;
  const up = N.map((_, i) => i);
  const find = (i) => {
    while (up[i] !== i) i = up[i] = up[up[i]];
    return i;
  };
  const union = (a, b) => {
    a = find(a);
    b = find(b);
    if (a !== b) up[Math.max(a, b)] = Math.min(a, b);
  };
  const inSets = new Set();
  for (const s of g.skins) {
    const all = new Set();
    const visited = new Set();
    const recurse = (i) => {
      if (visited.has(i)) return;
      visited.add(i);
      for (const c of N[i].children) recurse(c);
      // A skinned mesh that is a leaf stays out of the skeleton.
      if (N[i].skin < 0 || N[i].mesh < 0 || N[i].children.length) all.add(i);
    };
    for (const j of s) {
      all.add(j);
      recurse(j);
    }
    for (const i of all) {
      inSets.add(i);
      if (all.has(N[i].parent)) union(N[i].parent, i);
    }
    for (const j of s.slice(1)) union(s[0], j); // the skin's subtrees are one skeleton
  }
  const height = (i) => {
    let h = 0;
    for (let p = N[i].parent, k = 0; p >= 0 && k < n; p = N[p].parent, k++) h++;
    return h;
  };
  const groupsOf = () => {
    const m = new Map();
    for (const i of [...inSets].sort((a, b) => a - b)) {
      const r = find(i);
      if (!m.has(r)) m.set(r, []);
      m.get(r).push(i);
    }
    return [...m.values()];
  };
  const highest = (group) => group.reduce((best, i) => (height(i) < height(best) ? i : best), group[0]);
  {
    // Touching subsets: sibling groups, and a group whose top hangs under another group (the loop stops at j == i,
    // as Godot's does).
    const groups = groupsOf();
    const tops = groups.map(highest);
    for (let i = 0; i < tops.length; i++) {
      for (let j = i + 1; j < tops.length; j++) if (N[tops[i]].parent === N[tops[j]].parent) union(tops[i], tops[j]);
      const p = N[tops[i]].parent;
      if (p >= 0) for (let j = 0; j < groups.length && i !== j; j++) if (groups[j].includes(p)) union(tops[i], tops[j]);
    }
  }
  const skeletonOf = N.map(() => -1);
  const skeletons = [];
  for (const members of groupsOf()) {
    const k = skeletons.length;
    const set = new Set(members);
    const joints = [];
    const promote = new Set();
    for (const i of members) {
      if (joint[i]) {
        // Version 2: a non-joint between two joints of the skeleton becomes a joint. Before it: every non-joint in
        // the skeleton's subtrees becomes a bone.
        if (v === 2) for (let p = N[i].parent; p >= 0 && set.has(p) && !joint[p] && !promote.has(p); p = N[p].parent) promote.add(p);
        joints.push(i);
      } else if (v < 2) promote.add(i);
    }
    for (const i of promote) joints.push(i);
    for (const i of joints) {
      joint[i] = true;
      skeletonOf[i] = k;
    }
    const roots = joints.filter((i) => N[i].parent < 0 || skeletonOf[N[i].parent] !== k).sort((a, b) => a - b);
    skeletons.push({ joints, roots });
  }
  // ---- names: _parse_scenes reserves Skeleton3D, _assign_node_names names the rest ----
  const unique = new Set(["Skeleton3D"]);
  // The names only ever join a set, so every counter below the last one a base name took is still taken: resuming
  // from it gives the names a probe from 2 gives, without going over the same names again for every node (a file
  // with 20k nodes named Tree, or unnamed, is linear and not quadratic).
  const next = new Map();
  const gen = (raw) => {
    const s = validateNodeName(raw);
    let u = s;
    if (unique.has(u)) {
      let k = next.get(s) ?? 2;
      for (u = s + k; unique.has(u); ) u = s + ++k;
      next.set(s, k + 1);
    }
    unique.add(u);
    return u;
  };
  if (v === 0 && g.hasScenes) gen(g.sceneName);
  const names = N.map((x) => x.name);
  for (let i = 0; i < n; i++) {
    if (skeletonOf[i] >= 0) continue; // a joint: named as a bone below
    let name = N[i].name;
    if (name === "") {
      const base = N[i].mesh >= 0 ? "Mesh" : N[i].camera >= 0 ? (v === 0 ? "Camera3D" : "Camera") : "Node";
      name = v === 0 ? gen(base) : base;
    }
    names[i] = gen(name);
  }
  // Bones: SkinTool::_create_skeletons, depth first from the sorted roots, unique against the node names.
  const nodeNames = new Set(unique);
  const boneNext = new WeakMap(); // per set of names, as next above
  const genBone = (set, raw) => {
    const s = String(raw).replace(/[:/]/g, "_") || "bone";
    let u = s;
    if (set.has(u)) {
      if (!boneNext.has(set)) boneNext.set(set, new Map());
      const at = boneNext.get(set);
      let k = at.get(s) ?? 2;
      for (u = `${s}_${k}`; set.has(u); ) u = `${s}_${++k}`;
      at.set(s, k + 1);
    }
    set.add(u);
    return u;
  };
  for (const [k, sk] of skeletons.entries()) {
    const own = new Set(nodeNames);
    const stack = [...sk.roots];
    const done = new Set();
    while (stack.length) {
      const i = stack.shift();
      if (done.has(i)) continue;
      done.add(i);
      const kids = N[i].children.filter((c) => skeletonOf[c] === k).sort((a, b) => a - b);
      stack.unshift(...kids);
      const raw = N[i].name || "bone";
      if (v < 2) names[i] = genBone(unique, raw);
      else {
        names[i] = genBone(own, raw);
        unique.add(names[i]);
      }
    }
  }
  // ---- the tree: _generate_scene_node (version 2) or _generate_scene_node_compat_4pt4 ----
  // Node::set_name validates the name; a bone name keeps . @ " % until it names a node.
  const make = (name, kind, gltf, local = IDENTITY) => ({ name: validateNodeName(name), kind, gltf, mesh: gltf >= 0 && kind === "mesh" ? N[gltf].mesh : -1, local, visible: gltf >= 0 ? N[gltf].visible : true, children: [], parent: null });
  const add = (parent, child) => {
    if (child.kind === "skeleton" && parent.children.some((c) => c.name === child.name)) {
      // add_child with a readable name: Skeleton3D, Skeleton3D2, ...
      let k = 2;
      while (parent.children.some((c) => c.name === `Skeleton3D${k}`)) k++;
      child.name = `Skeleton3D${k}`;
    }
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
    child.parent = parent;
    parent.children.push(child);
  };
  const root = make("", "root", -1);
  const skelNodes = skeletons.map(() => make("Skeleton3D", "skeleton", -1));
  const sceneNodes = new Map();
  for (let i = 0; i < n; i++) if (skeletonOf[i] >= 0) sceneNodes.set(i, skelNodes[skeletonOf[i]]);
  const meshNodes = new Map(); // glTF node → its ImporterMeshInstance3D
  /** The bone's pose in its skeleton: the joints' transforms from the skeleton's root down. */
  const bonePose = (i) => {
    let t = N[i].matrix;
    for (let p = N[i].parent, k = 0; p >= 0 && skeletonOf[p] === skeletonOf[i] && k < n; p = N[p].parent, k++) t = mulTransform(N[p].matrix, t);
    return t;
  };
  const content = (i) => {
    if (N[i].mesh >= 0) {
      const m = make(names[i], "mesh", i);
      meshNodes.set(i, m);
      return m;
    }
    return N[i].camera >= 0 || N[i].light >= 0 ? make(names[i], "node", i) : null;
  };
  const isSkel = (x) => x?.kind === "skeleton";
  const active = new Set();
  const attach = (i, cur, skel, bone = -1) => {
    if (cur?.kind === "mesh" && N[i].skin >= 0) add(skel, cur); // a skinned mesh hangs from the skeleton itself
    else if (cur || !joint[i]) {
      const at = bone === -1 ? (joint[i] ? i : N[i].parent) : bone;
      let holder = sceneNodes.get(at);
      if (!holder) return;
      if (isSkel(holder)) {
        holder = make(names[at], "attachment", -1, bonePose(at));
        add(skel, holder);
        sceneNodes.set(at, holder);
      }
      if (!cur) cur = make(names[i], "node", i);
      cur.local = joint[i] ? IDENTITY : N[i].matrix;
      cur.name = validateNodeName(names[i]);
      add(holder, cur);
    } else cur = skel; // a plain joint is only a bone
    sceneNodes.set(i, cur);
    for (const c of N[i].children) generate(c, cur);
  };
  const generate = (i, parent) => {
    if (active.has(i)) return; // a cycle in the file
    active.add(i);
    try {
      let cur = content(i);
      if (cur?.kind === "mesh" && N[i].skin >= 0 && N[i].children.some((c) => !joint[c] || !skelNodes[skeletonOf[c]]?.parent)) {
        // A skinned mesh with children: a placeholder keeps the children in place (_does_skinned_mesh_require_placeholder_node).
        const k = skeletonOf[i];
        const holder = k >= 0 && !skelNodes[k].parent ? skelNodes[k] : make(names[i], "node", i);
        add(holder, cur);
        cur = holder;
      }
      if (!isSkel(cur) && skeletonOf[i] >= 0) {
        const skel = skelNodes[skeletonOf[i]];
        // The first bone of a skeleton puts the Skeleton3D where it is (a skeleton under another one's bone, which
        // Godot hangs from a BoneAttachment3D, is placed under that skeleton here).
        if (!skel.parent) add(parent, skel);
        attach(i, cur, skel);
        return;
      }
      if (isSkel(parent)) {
        attach(i, cur, parent);
        return;
      }
      if (!cur) cur = make(names[i], "node", i);
      add(parent, cur);
      cur.local = N[i].matrix;
      sceneNodes.set(i, cur);
      for (const c of N[i].children) generate(c, cur);
    } finally {
      active.delete(i);
    }
  };
  const generateCompat = (i, parent) => {
    if (active.has(i)) return;
    active.add(i);
    try {
      if (skeletonOf[i] >= 0) {
        const skel = skelNodes[skeletonOf[i]];
        if (parent !== skel && !skel.parent) add(parent, skel);
        let cur = skel;
        if (N[i].mesh >= 0 || N[i].camera >= 0 || N[i].light >= 0) {
          // A bone with a mesh, camera or light: a BoneAttachment3D and the node, both named after it.
          let holder = skel;
          if (!(N[i].skin >= 0 && N[i].mesh >= 0)) {
            holder = make(names[i], "attachment", -1, bonePose(i));
            add(skel, holder);
          }
          cur = content(i);
          cur.local = IDENTITY;
          add(holder, cur);
        }
        sceneNodes.set(i, cur);
        for (const c of N[i].children) generateCompat(c, skel);
        return;
      }
      if (isSkel(parent) && N[i].skin < 0) {
        const holder = make(names[i], "attachment", -1, N[i].parent >= 0 && skeletonOf[N[i].parent] >= 0 ? bonePose(N[i].parent) : IDENTITY);
        add(parent, holder);
        parent = holder;
      }
      let cur;
      if (N[i].skin >= 0 && N[i].mesh >= 0 && N[i].children.length) {
        cur = make(names[i], "node", i);
        const m = make(names[i], "mesh", i);
        meshNodes.set(i, m);
        add(cur, m);
      } else cur = content(i) ?? make(names[i], "node", i);
      add(parent, cur);
      cur.local = N[i].matrix;
      sceneNodes.set(i, cur);
      for (const c of N[i].children) generateCompat(c, cur);
    } finally {
      active.delete(i);
    }
  };
  const gen2 = v === 2 ? generate : generateCompat;
  let rootLocal = IDENTITY;
  if (g.singleRoot) {
    // GODOT_single_root: node 0 is the scene's root. Only _generate_scene_node (version 2) gives the root its glTF
    // transform; Godot 4.3 and 4.4, and _generate_scene_node_compat_4pt4 from 4.5 (versions 0 and 1), set a node's
    // transform only when it has a parent, so the root stays at identity there.
    rootLocal = v === 2 ? N[0].matrix : IDENTITY;
    if (N[0].mesh >= 0) {
      root.kind = "mesh";
      root.mesh = N[0].mesh;
      root.gltf = 0;
      meshNodes.set(0, root);
    }
    sceneNodes.set(0, root);
    active.add(0);
    for (const c of N[0].children) gen2(c, root);
  } else {
    // Before version 2 the roots are every node without a parent, from version 2 the scene's nodes.
    const roots = v < 2 ? N.map((_, i) => i).filter((i) => N[i].parent < 0) : g.sceneRoots;
    for (const r of roots) gen2(r, root);
  }
  // _process_mesh_instances: every skinned mesh moves under its skeleton, with no transform of its own.
  for (let i = 0; i < n; i++) {
    if (N[i].skin < 0 || N[i].mesh < 0) continue;
    const mi = meshNodes.get(i);
    const j = g.skins[N[i].skin]?.[0];
    const skel = j === undefined ? null : skelNodes[skeletonOf[j]];
    if (!mi || !skel?.parent || mi.children.length || mi === root) continue;
    add(skel, mi);
    mi.local = IDENTITY;
  }
  const out = [];
  const walk = (node, parentIndex, prefix) => {
    for (const c of node.children) {
      const path = prefix ? `${prefix}/${c.name}` : c.name;
      out.push({ path, name: c.name, parent: parentIndex, local: c.local, kind: c.kind, gltf: c.gltf, mesh: c.mesh, skinned: c.kind === "mesh" && c.gltf >= 0 && N[c.gltf].skin >= 0, visible: c.visible });
      walk(c, out.length - 1, path);
    }
  };
  walk(root, -1, "");
  const rootMesh = root.kind === "mesh" ? { mesh: root.mesh, gltf: root.gltf, skinned: N[root.gltf].skin >= 0, visible: N[root.gltf].visible } : null;
  return { nodes: out, rootLocal, rootMesh };
}
