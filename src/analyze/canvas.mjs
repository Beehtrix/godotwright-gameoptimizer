// 2D rules: shadowed 2D lights, TileMap nodes, sprite fields and per-node materials, read from the scene files.
// Facts checked against the Godot 4.7 class reference and source: renderer_canvas_render_rd.cpp (batching since 4.4,
// 2D shadows), rasterizer_canvas_gles3.cpp (batching in every 4.x), tile_map.cpp and tile_map_layer.cpp.
import { World } from "../world.mjs";
import { ResourceFile } from "../godot/tscn.mjs";
import { refId } from "../godot/variant.mjs";
import { targetRenderer, versionAtLeast } from "./targets.mjs";

const LIGHTS_2D = new Set(["PointLight2D", "DirectionalLight2D"]);
const NOT_CANVAS = /3D$|^FogVolume$/; // the only non-CanvasItem nodes with a `material` property
const join = (prefix, local) => (local === "." ? prefix || "." : prefix ? `${prefix}/${local}` : local);

/**
 * Every typed node of a scene, with the scenes it instances expanded and the parent's property overrides applied.
 * Each: {type, path, scene, local, depth, get(k), ref(k), script, entity, instance}. ref(k) resolves a resource in
 * the file that wrote it. `entity` is set inside an instanced scene whose root has a script (a moving thing, not
 * scenery); `instance` is the path of the innermost instance.
 */
export function sceneNodes(world, scenePath, { limit = 300000 } = {}) {
  const out = [];
  const stack = new Set();
  const tresCache = new Map();
  // A resource value resolved in the file it was written in: {key, type, section, local, owner, ownerPath}.
  const resolve = (w) => {
    const v = w?.v;
    const id = refId(v);
    if (id === null) return null;
    if (v.$ === "SubResource") {
      const section = w.file.sub.get(id);
      return { key: `${w.path}::${id}`, type: String(section?.attrs.type ?? ""), section, local: section?.get("resource_local_to_scene") === true, owner: w.file, ownerPath: w.path };
    }
    const ext = w.file.ext.get(id);
    const path = ext ? world.project.resolveExt(ext.attrs) : null;
    if (!path) return { key: `${w.path}::${id}`, type: "", section: null, local: false };
    if (!tresCache.has(path)) {
      const t = /\.tres$/i.test(path) ? world.project.text(path) : null;
      tresCache.set(path, t ? new ResourceFile(t) : null);
    }
    const file = tresCache.get(path);
    const section = file?.sections.find((x) => x.tag === "resource") ?? null;
    return { key: path, type: String(file?.head?.attrs.type ?? ext.attrs.type ?? ""), section, local: section?.get("resource_local_to_scene") === true, owner: file, ownerPath: path };
  };
  const walk = (path, prefix, ov, depth, entity, instance, inherited = false) => {
    if (depth > 16 || stack.has(path) || out.length >= limit) return;
    const sc = world.scene(path);
    if (!sc || !sc.nodes.root) return;
    stack.add(path);
    const wrap = (node) => (k) => {
      const o = ov?.get(node.path);
      if (o?.has(k)) return o.get(k);
      return node.section.has(k) ? { v: node.section.get(k), file: sc.file, path } : undefined;
    };
    // Overrides this file makes on the nodes of an instance at `at`, merged under the ones passed down to us.
    const overridesFor = (at, rootSection) => {
      const map = new Map();
      const put = (rel, section) => {
        if (!map.has(rel)) map.set(rel, new Map());
        for (const p of section.props) map.get(rel).set(p.key, { v: section.get(p.key), file: sc.file, path });
      };
      if (rootSection) put(".", rootSection);
      const pre = at === "." ? "" : `${at}/`;
      for (const o of sc.nodes.list) if (o.isOverride && o.path.startsWith(pre)) put(o.path.slice(pre.length), o.section);
      for (const [k, m] of ov ?? []) {
        if (k === at || k.startsWith(pre)) {
          const rel = k === at ? "." : k.slice(pre.length);
          if (!map.has(rel)) map.set(rel, new Map());
          for (const [key, val] of m) map.get(rel).set(key, val);
        }
      }
      return map;
    };
    let inEntity = entity;
    for (const node of sc.nodes.list) {
      if (out.length >= limit) break;
      if (node.isOverride) continue;
      const get = wrap(node);
      if (node.parent === null && depth > 0 && !inherited && get("script")?.v) inEntity = true;
      if (node.instance && /\.(tscn|scn)$/i.test(node.instance)) {
        const here = join(prefix, node.path);
        if (node.parent === null) walk(node.instance, prefix, overridesFor(".", node.section), depth + 1, inEntity, instance, true); // inherited scene
        else walk(node.instance, here, overridesFor(node.path, node.section), depth + 1, inEntity, here);
        continue;
      }
      if (!node.type) continue;
      out.push({
        type: node.type,
        path: join(prefix, node.path),
        scene: path,
        local: node.path,
        depth,
        instance,
        entity: inEntity,
        get: (k) => get(k)?.v,
        ref: (k) => resolve(get(k)),
        script: !!get("script")?.v,
        section: node.section,
      });
    }
    stack.delete(path);
  };
  walk(scenePath, "", null, 0, false, "");
  return out;
}

const visible = (n) => n.get("visible") !== false;

/** TileMap layers: count of `layer_N/` indices (layer 0 always exists) and cells (3 ints per cell in tile_data). */
function tileMapLayers(section) {
  const layers = new Map();
  for (const p of section.props) {
    const m = /^layer_(\d+)\/(\w+)$/.exec(p.key);
    if (!m) continue;
    const i = Number(m[1]);
    if (!layers.has(i)) layers.set(i, 0);
    if (m[2] === "tile_data") {
      const inner = p.raw.slice(p.raw.indexOf("(") + 1, p.raw.lastIndexOf(")")).trim();
      layers.set(i, inner ? Math.floor((inner.split(",").length) / 3) : 0);
    }
  }
  const count = Math.max(1, ...[...layers.keys()].map((i) => i + 1));
  const cells = [...layers.values()].reduce((a, b) => a + b, 0);
  const filled = [...layers.values()].filter((c) => c > 0).length;
  return { count, filled, cells };
}

/** What a material is made of: two single-use materials with the same recipe could be one shared material. */
function recipe(mat, project) {
  const s = mat.section;
  if (!s) return null;
  if (mat.type === "ShaderMaterial") {
    const v = s.get("shader");
    const id = refId(v);
    if (id === null || !mat.owner) return null;
    const ext = v.$ === "ExtResource" ? mat.owner.ext.get(id) : null;
    const shader = v.$ === "SubResource" ? `${mat.ownerPath}::${id}` : ext ? project.resolveExt(ext.attrs) : null;
    return shader ? { key: `shader:${shader}`, shader } : null;
  }
  if (mat.type === "CanvasItemMaterial") {
    const props = s.props.filter((p) => p.key !== "resource_name" && p.key !== "resource_local_to_scene").map((p) => `${p.key}=${p.raw}`);
    return { key: `cim:${props.sort().join(";")}`, shader: null };
  }
  return null;
}

/** Godot batches canvas items with the same material in Compatibility (all 4.x) and in Forward+/Mobile since 4.4. */
function batches(project, target) {
  const r = targetRenderer(project, target);
  return r === "gl_compatibility" || versionAtLeast(project, 4, 4);
}

export function analyze(project, ctx = {}) {
  const out = [];
  const world = ctx.world ?? new World(project);
  const scenes = (ctx.scenes ?? []).map((s) => s.scene);
  const version43 = versionAtLeast(project, 4, 3);

  // TileMap nodes anywhere in the project: levels are often loaded by code, not instanced by the main scene.
  const tilemaps = [];
  for (const f of project.ext(".tscn")) {
    if (f.startsWith("addons/")) continue;
    const sc = world.scene(f);
    if (!sc) continue;
    for (const n of sc.nodes.list) if (n.type === "TileMap") tilemaps.push({ file: f, node: n.path, ...tileMapLayers(n.section) });
  }
  if (tilemaps.length && version43) {
    out.push({ id: "canvas/tilemap-deprecated", severity: "info", category: "scene-tree", title: `${tilemaps.length} TileMap nodes (deprecated since Godot 4.3)`, detail: "Since 4.3 a TileMap is a wrapper around one internal TileMapLayer per layer; TileMapLayer nodes are the replacement and the TileMap class is deprecated. Converting gives each layer its own node, so a decorative layer can turn off collision_enabled and navigation_enabled (TileMap can only turn off navigation per layer) and layers can live in different scenes. Select the TileMap, open the TileMap bottom panel, toolbox icon: Extract TileMap layers as individual TileMapLayer nodes.", evidence: tilemaps.slice(0, 10).map((t) => ({ file: t.file, node: t.node, layers: t.count, cells: t.cells })), fix: null, risk: "none" });
  }
  const layered = tilemaps.filter((t) => t.filled >= 8);
  if (layered.length) {
    layered.sort((a, b) => b.filled - a.filled);
    out.push({ id: "canvas/tilemap-many-layers", severity: "low", category: "scene-tree", title: `${layered.length} TileMaps with 8 or more filled layers`, detail: "Every layer is its own TileMapLayer inside the TileMap: its own canvas item per 16x16-cell rendering quadrant (more where materials or z-index change), its own physics bodies per physics quadrant and its own navigation regions, all built, updated and culled with the rest. Merge layers that only stack decoration, and after converting to TileMapLayer nodes turn collision and navigation off on the layers that do not need them.", evidence: layered.slice(0, 10).map((t) => ({ file: t.file, node: t.node, layers: t.count, filled: t.filled, cells: t.cells })), fix: null, risk: "none" });
  }

  const batching = batches(project, ctx.target ?? "desktop");
  for (const scene of scenes) {
    const nodes = sceneNodes(world, scene);
    const add = (f) => out.push({ scene, ...f });

    // ---- 2D lights with shadows ---------------------------------------------------------------------------
    const shadowed = nodes.filter((n) => LIGHTS_2D.has(n.type) && n.get("shadow_enabled") === true && n.get("enabled") !== false && visible(n));
    const occluders = nodes.filter((n) => n.type === "LightOccluder2D" && n.get("occluder") && visible(n)).length;
    const tileOccluders = nodes.some((n) => n.type === "TileMap" || n.type === "TileMapLayer");
    if (shadowed.length >= 8 && (occluders > 0 || tileOccluders)) {
      const points = shadowed.filter((n) => n.type === "PointLight2D").length;
      add({ id: "canvas/many-shadowed-2d-lights", severity: shadowed.length >= 16 ? "medium" : "low", category: "shadows", title: `${shadowed.length} Light2D nodes cast shadows in one scene`, detail: "Every on-screen PointLight2D with shadows redraws each LightOccluder2D (and each occluder polygon of the tiles) in its range four times into the 2D shadow atlas, one draw per occluder, every frame (a DirectionalLight2D once): nothing is cached even when nothing moved. Keep shadows on the few lights that need them, use shadow_item_cull_mask on the light and occluder_light_mask on the occluders so a light only sees the occluders it needs, and keep occluder polygons simple.", evidence: shadowed.slice(0, 10).map((n) => ({ node: n.path, type: n.type })), metric: { shadowed_lights: shadowed.length, occluders, occluder_draws_max: occluders * (points * 4 + shadowed.length - points) }, fix: null, risk: "visual" });
    }

    // ---- sprite fields ------------------------------------------------------------------------------------
    const byTexture = new Map();
    for (const n of nodes) {
      if (n.type !== "Sprite2D" || n.script || n.entity) continue;
      const tex = n.ref("texture");
      if (!tex) continue;
      if (!byTexture.has(tex.key)) byTexture.set(tex.key, []);
      byTexture.get(tex.key).push(n);
    }
    const fields = [...byTexture.entries()].filter(([, list]) => list.length >= 1000).sort((a, b) => b[1].length - a[1].length);
    if (fields.length) {
      const total = fields.reduce((a, [, l]) => a + l.length, 0);
      add({ id: "canvas/sprites-instead-of-tiles", severity: total >= 5000 ? "medium" : "low", category: "scene-tree", title: `${total} static Sprite2D nodes share ${fields.length === 1 ? "one texture" : `${fields.length} textures`}`, detail: "Each Sprite2D is a node to load and instantiate and a canvas item the renderer culls and records every frame. Where Godot batches (Compatibility, Forward+ and Mobile since 4.4) sprites of one texture already share draw calls: the cost is the nodes. A TileMapLayer stores the same picture as cell data in one node and draws it with one canvas item per 16x16-cell quadrant (rendering_quadrant_size); a MultiMeshInstance2D draws any number of copies of one texture as one canvas item. Keep Sprite2D for things that move or run scripts.", evidence: fields.slice(0, 6).map(([key, list]) => ({ texture: key, count: list.length, example: list[0].path })), metric: { sprites: total }, fix: null, risk: "structural" });
    }

    // ---- one material per node ----------------------------------------------------------------------------
    if (batching) {
      const users = new Map();
      for (const n of nodes) {
        if (NOT_CANVAS.test(n.type) || n.get("use_parent_material") === true) continue;
        const mat = n.ref("material");
        if (!mat) continue;
        // A local-to-scene resource is duplicated for each instance of its scene.
        const key = mat.local ? `${mat.key}@${n.instance}` : mat.key;
        if (!users.has(key)) users.set(key, { mat, nodes: [] });
        users.get(key).nodes.push(n);
      }
      const groups = new Map();
      for (const { mat, nodes: list } of users.values()) {
        if (list.length !== 1) continue;
        const r = recipe(mat, project);
        if (!r) continue;
        if (!groups.has(r.key)) groups.set(r.key, []);
        groups.get(r.key).push({ node: list[0], mat, shader: r.shader });
      }
      const copies = [...groups.values()].filter((g) => g.length >= 2).sort((a, b) => b.length - a.length);
      const total = copies.reduce((a, g) => a + g.length, 0);
      if (total >= 20) {
        add({ id: "canvas/material-per-node", severity: total >= 100 ? "medium" : "low", category: "draw-calls", title: `${total} canvas items each carry their own copy of a material`, detail: "Godot draws consecutive canvas items in one batch only while they use the same material (Compatibility in every 4.x, Forward+ and Mobile since 4.4); every material change starts a new draw call. These nodes use materials with the same shader or the same CanvasItemMaterial settings, one copy per node (a sub-resource each, or resource_local_to_scene on an instanced scene). Share one material resource and keep per-node differences in modulate or self_modulate, or in `instance uniform` shader parameters (canvas_item shaders support them since 4.4): neither breaks a batch.", evidence: copies.slice(0, 6).map((g) => ({ material: g[0].mat.type, ...(g[0].shader ? { shader: g[0].shader } : {}), copies: g.length, example: g[0].node.path })), metric: { items: total, groups: copies.length }, fix: null, risk: "visual" });
      }
    }
  }
  return out;
}

export const EXPLAIN = {
  canvas: {
    title: "2D: lights, tile maps, sprites and batching",
    findings: ["canvas/"],
    text: "Godot's 2D renderer batches consecutive canvas items into one draw call while texture, material, lighting and command type stay the same: Compatibility has done so in every 4.x, Forward+ and Mobile since 4.4. A material change always breaks a batch, so give many nodes one shared material and keep their differences in modulate or `instance uniform` parameters (4.4+). Shadowed PointLight2Ds are the expensive part of 2D lighting: each one redraws every LightOccluder2D in range four times into the shadow atlas, every frame. Static sprites are cheapest as tiles: a TileMapLayer draws 16x16 cells per canvas item and keeps them as data in one node; MultiMeshInstance2D draws any number of copies of one texture as one item. TileMap is deprecated since 4.3: it is a wrapper around one TileMapLayer per layer; extract the layers from the TileMap bottom panel.",
    check: "optimizer_bench's draw_calls include the 2D batches (Godot adds canvas draw calls to the frame total): compare before and after on the same scene.",
  },
};
