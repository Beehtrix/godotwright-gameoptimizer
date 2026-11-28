// Physics, navigation and animation at scale: continuous collision detection, areas and masks that make more
// pairs, avoidance agents, navigation baked on the main thread, and animation that keeps running off screen.
// Every property, default, enum value and method here was checked against the Godot 4.7 class reference and the
// engine source from 4.3-stable to master.
import { scanScript, hotFunctions } from "../godot/gdscript.mjs";

const fmt = (n) => (n >= 1e4 ? Math.round(n / 1e3) + "k" : String(n));

// How many in one scene before a rule speaks. The defaults are cheap one at a time; these are the counts where
// the per-step or per-frame work adds up.
export const MANY = { ccd: 32, areas: 128, masks: 32, agents: 32, mixers: 16 };

const RIGID = new Set(["RigidBody3D", "VehicleBody3D", "RigidBody2D", "PhysicalBone2D"]);
const AREAS = new Set(["Area3D", "Area2D"]);
// Every concrete CollisionObject3D and CollisionObject2D (collision_layer and collision_mask default to 1).
const COLLISION_OBJECTS = new Set(["StaticBody3D", "RigidBody3D", "CharacterBody3D", "AnimatableBody3D", "VehicleBody3D", "Area3D", "PhysicalBone3D", "StaticBody2D", "RigidBody2D", "CharacterBody2D", "AnimatableBody2D", "Area2D", "PhysicalBone2D"]);
const AGENTS = new Set(["NavigationAgent3D", "NavigationAgent2D"]);
const ENABLERS = new Set(["VisibleOnScreenEnabler3D", "VisibleOnScreenEnabler2D", "VisibleOnScreenNotifier3D", "VisibleOnScreenNotifier2D"]);
const ALL_LAYERS = 0xffffffff;
const PROCESS_MODE_DISABLED = 4; // Node.ProcessMode
const CALLBACK_MODE_MANUAL = 2; // AnimationMixer.AnimationCallbackModeProcess

// ---- scene walking ------------------------------------------------------------------------------------------------

function propsOf(section) {
  const m = new Map();
  for (const p of section.props) m.set(p.key, section.get(p.key));
  return m;
}

function mergeInto(map, key, props) {
  if (!props) return;
  const cur = map.get(key);
  if (!cur) map.set(key, new Map(props));
  else for (const [k, v] of props) cur.set(k, v);
}

// Override sections of a scene file, grouped by the node of that file whose instance they reach into.
const OVERRIDES = new WeakMap();
function overridesByOwner(sc) {
  if (OVERRIDES.has(sc)) return OVERRIDES.get(sc);
  const byOwner = new Map(); // owner path → [{rel, section}]
  const root = sc.nodes.root;
  for (const o of sc.nodes.list) {
    if (!o.isOverride) continue;
    let owner = null;
    let p = o.path;
    while (p.includes("/")) {
      p = p.slice(0, p.lastIndexOf("/"));
      const n = sc.nodes.byPath.get(p);
      if (n?.instance && !n.isOverride) {
        owner = n;
        break;
      }
    }
    if (!owner && root?.instance) owner = root; // an inherited scene overrides its base directly
    if (!owner) continue;
    const rel = owner === root ? o.path : o.path.slice(owner.path.length + 1);
    if (!byOwner.has(owner.path)) byOwner.set(owner.path, []);
    byOwner.get(owner.path).push({ rel, section: o.section });
  }
  OVERRIDES.set(sc, byOwner);
  return byOwner;
}

/**
 * Calls visit for every typed node of a scene and of the text scenes it instances, with the node's properties
 * after the overrides of every scene above it (the outermost scene wins, as in Godot). visit gets
 * {type, path (from the top scene), file (the scene that defines the node), local (path in that file), prop(key)}.
 */
export function eachNode(world, scenePath, visit, { maxDepth = 16 } = {}) {
  const stack = new Set();
  const walk = (file, prefix, outer, depth) => {
    if (depth > maxDepth || stack.has(file)) return;
    const sc = world.scene(file);
    if (!sc?.nodes.root) return;
    stack.add(file);
    const own = overridesByOwner(sc);
    const full = (local) => (local === "." ? prefix || "." : prefix ? `${prefix}/${local}` : local);
    // The overrides a nested scene gets: this file's sections into it, then the ones from above (they win).
    const childOverrides = (node) => {
      const m = new Map();
      if (node.parent !== null) mergeInto(m, ".", propsOf(node.section));
      for (const o of own.get(node.path) ?? []) mergeInto(m, o.rel, propsOf(o.section));
      if (node.parent === null) mergeInto(m, ".", propsOf(node.section));
      if (outer) {
        for (const [k, props] of outer) {
          if (node.parent === null) mergeInto(m, k, props);
          else if (k === node.path) mergeInto(m, ".", props);
          else if (k.startsWith(node.path + "/")) mergeInto(m, k.slice(node.path.length + 1), props);
        }
      }
      return m;
    };
    for (const node of sc.nodes.list) {
      if (node.isOverride) continue;
      if (node.instance) {
        // An instanced scene (or the base of an inherited one): its nodes take the place of this one.
        if (/\.(tscn|scn)$/i.test(node.instance)) walk(node.instance, node.parent === null ? prefix : full(node.path), childOverrides(node), depth + 1);
        continue;
      }
      if (!node.type) continue;
      const ov = outer?.get(node.path);
      const s = node.section;
      visit({ type: node.type, path: full(node.path), file, local: node.path, prop: (k) => (ov && ov.has(k) ? ov.get(k) : s.get(k)) });
    }
    stack.delete(file);
  };
  walk(scenePath, "", null, 0);
}

/** Up to `limit` evidence rows: how many of the nodes each scene file defines, with one example path. */
function byFile(nodes, limit = 10, extra = () => ({})) {
  const groups = new Map();
  for (const n of nodes) {
    const key = `${n.file}|${n.type}`;
    if (!groups.has(key)) groups.set(key, { file: n.file, type: n.type, count: 0, example: n.path, ...extra(n) });
    groups.get(key).count++;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, limit);
}

const bits = (v) => {
  let n = 0;
  for (let x = v >>> 0; x; x >>>= 1) n += x & 1;
  return n;
};

/** Resolves a relative NodePath (as written in a scene) from a node path; null for absolute or empty paths. */
function resolvePath(from, rel) {
  const text = typeof rel === "string" ? rel : rel && rel.$ === "NodePath" ? String(rel.args[0] ?? "") : null;
  if (text === null || text === "" || text.startsWith("/")) return null;
  const parts = from === "." ? [] : from.split("/");
  for (const seg of text.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts.length ? parts.join("/") : ".";
}

const under = (path, root) => root === "." || path === root || path.startsWith(root + "/");

// ---- scene rules --------------------------------------------------------------------------------------------------

function sceneFindings(world, scene) {
  const out = [];
  const ccd = [];
  const areas = [];
  const fullMask = [];
  const agents = [];
  const mixers = [];
  const covers = []; // subtrees whose processing a screen enabler or notifier switches
  const disabled = []; // subtrees with process_mode disabled
  let layers = 0;
  eachNode(world, scene, (n) => {
    const { type, prop } = n;
    if (prop("process_mode") === PROCESS_MODE_DISABLED) disabled.push(n.path);
    if (COLLISION_OBJECTS.has(type)) {
      const layer = typeof prop("collision_layer") === "number" ? prop("collision_layer") : 1;
      const mask = typeof prop("collision_mask") === "number" ? prop("collision_mask") : 1;
      layers |= layer >>> 0;
      if (mask >>> 0 === ALL_LAYERS) fullMask.push(n);
    }
    // RigidBody3D.continuous_cd is a bool; RigidBody2D.continuous_cd is a CCDMode (0 disabled, 1 ray, 2 shape).
    if (RIGID.has(type)) {
      const v = prop("continuous_cd");
      if (v === true || (typeof v === "number" && v > 0)) ccd.push({ ...n, mode: v === 2 ? "cast_shape" : v === 1 ? "cast_ray" : undefined });
    }
    if (AREAS.has(type) && prop("monitoring") !== false && prop("monitorable") !== false) areas.push(n);
    if (AGENTS.has(type) && prop("avoidance_enabled") === true) agents.push(n);
    if (type === "AnimationTree" || type === "AnimationPlayer") {
      const live = prop("active") !== false && prop("callback_mode_process") !== CALLBACK_MODE_MANUAL && (type === "AnimationTree" || (typeof prop("autoplay") === "string" && prop("autoplay") !== ""));
      if (live) mixers.push(n);
    }
    if (ENABLERS.has(type)) {
      const parent = n.path.includes("/") ? n.path.slice(0, n.path.lastIndexOf("/")) : ".";
      // An enabler switches its target (default NodePath("..")); a notifier usually drives a script on its parent.
      const target = type.startsWith("VisibleOnScreenEnabler") ? resolvePath(n.path, prop("enable_node_path") ?? "..") : parent;
      if (target) covers.push(target);
    }
  });
  const add = (f) => out.push({ scene, ...f });

  if (ccd.length >= MANY.ccd) {
    add({
      id: "physics/continuous-cd-on-many",
      severity: ccd.length >= 200 ? "medium" : "low",
      category: "physics",
      title: `${fmt(ccd.length)} rigid bodies use continuous collision detection`,
      detail:
        "Continuous CD is for small, fast objects that would pass through a wall in one step. With Godot Physics every awake body that has it stretches its broad-phase box along its motion each step, and a fast one casts up to 16 segments against each body it may hit (shape casts in 2D are the slowest mode); with Jolt it is a linear cast per fast body. Props, debris, crates and characters do not need it: turn continuous_cd off on them and keep it for projectiles and small fast bodies.",
      evidence: byFile(ccd, 10, (n) => (n.mode ? { mode: n.mode } : {})),
      metric: { bodies: ccd.length },
      fix: null,
      risk: "gameplay",
    });
  }
  if (areas.length >= MANY.areas) {
    add({
      id: "physics/areas-monitor-and-monitorable",
      severity: "low",
      category: "physics",
      title: `${fmt(areas.length)} areas both monitor and are monitorable`,
      detail:
        "Both are on by default. A monitorable area is one that other areas test against: two of them that overlap make a pair the physics server tracks (with Godot Physics a monitorable area is also paired with the static bodies its box touches), and every monitoring area keeps lists of what is inside and reports each enter and exit. Most areas need one side only. A pickup, trigger or zone that looks for the player: monitorable = false. A hitbox or region that other areas look for but that looks for nothing: monitoring = false. With Godot Physics an area that is not monitorable no longer sees static bodies, so keep it on for triggers that must detect level geometry.",
      evidence: byFile(areas),
      metric: { areas: areas.length },
      fix: null,
      risk: "gameplay",
    });
  }
  if (fullMask.length >= MANY.masks && bits(layers) >= 2) {
    add({
      id: "physics/masks-all-layers",
      severity: "low",
      category: "physics",
      title: `${fmt(fullMask.length)} bodies and areas scan all 32 collision layers`,
      detail: `The scene puts its objects on ${bits(layers)} layers, but these scan every one. The broad phase pairs two objects only when one's layer is in the other's mask, so a full mask pairs the object with everything its box overlaps: a rigid body then solves contacts with all of it, and the move_and_slide of a character body and the overlap test of an area check all of it. Set collision_mask to the layers the object has to collide with or detect.`,
      evidence: byFile(fullMask),
      metric: { objects: fullMask.length, layers_used: bits(layers) },
      fix: null,
      risk: "gameplay",
    });
  }
  if (agents.length >= MANY.agents) {
    add({
      id: "navigation/many-avoidance-agents",
      severity: agents.length >= 128 ? "medium" : "low",
      category: "navigation",
      title: `${fmt(agents.length)} navigation agents with avoidance on`,
      detail:
        "Every agent with avoidance_enabled is registered for an RVO avoidance callback on the NavigationServer: each one searches its neighbours (up to max_neighbors within neighbor_distance) and solves for a safe velocity every physics frame, which the Godot docs call a significant cost with many agents. Turn avoidance on only for agents that are moving in a crowd right now (set avoidance_enabled from code when they start and stop), lower max_neighbors and neighbor_distance, and let far or idle agents skip it.",
      evidence: byFile(agents),
      metric: { agents: agents.length },
      fix: null,
      risk: "gameplay",
    });
  }
  const uncovered = mixers.filter((m) => !covers.some((c) => under(m.path, c)) && !disabled.some((d) => under(m.path, d)));
  if (uncovered.length >= MANY.mixers) {
    add({
      id: "animation/off-screen",
      severity: uncovered.length >= 64 ? "medium" : "low",
      category: "animation",
      title: `${fmt(uncovered.length)} animation players and trees run with no on-screen check`,
      detail:
        "An AnimationTree processes every frame while it is active, and an AnimationPlayer from the moment it starts playing (autoplay). Neither knows whether its character is on screen: tracks are sampled, blended and written to the skeleton for characters behind the camera too, and a visibility range only stops the drawing, not the animation. Put a VisibleOnScreenEnabler3D (VisibleOnScreenEnabler2D in 2D) in each character scene, sized to the character: it disables processing of its parent (with the scripts under it) while it is off screen. For crowds, also lower the update rate of far characters (callback_mode_process manual and advance() from a manager).",
      evidence: byFile(uncovered),
      metric: { mixers: uncovered.length, covered: mixers.length - uncovered.length },
      fix: null,
      risk: "visual",
    });
  }
  return out;
}

// ---- scripts ------------------------------------------------------------------------------------------------------

// Bakes that parse the scene tree on the main thread (bake_navigation_mesh and bake_navigation_polygon always do,
// on_thread only moves the bake step) or bake there too.
const BAKE = /(?<![\w])bake_navigation_(mesh|polygon)\s*\(|\bNavigationServer[23]D\.(bake_from_source_geometry_data(_async)?|parse_source_geometry_data|region_bake_navigation_mesh)\s*\(/;
const MAIN_THREAD = /(?<![\w])bake_navigation_(mesh|polygon)\s*\(\s*false\s*\)|\bNavigationServer[23]D\.(bake_from_source_geometry_data|region_bake_navigation_mesh)\s*\(/;

function scriptFindings(project, { maxFiles = 4000 } = {}) {
  const out = [];
  const perFrame = [];
  const mainThread = [];
  const files = project.ext(".gd").filter((f) => !/(^|\/)(addons|tests?|qa|tools|gut|gdunit4?)\//.test(f)).slice(0, maxFiles);
  for (const f of files) {
    const text = project.text(f);
    if (!text || !/bake_navigation_|NavigationServer[23]D\.(bake|parse|region_bake)/.test(text)) continue;
    const scan = scanScript(text);
    const hot = hotFunctions(scan);
    for (const fn of scan.funcs) {
      for (const l of fn.lines) {
        if (/^\s*(static\s+)?func\b/.test(l.code) || !BAKE.test(l.code)) continue;
        const row = { file: f, line: l.n, func: fn.name, code: l.raw.trim().slice(0, 140) };
        if (hot.has(fn.name)) perFrame.push(MAIN_THREAD.test(l.code) ? { ...row, main_thread: true } : row);
        else if (MAIN_THREAD.test(l.code)) mainThread.push(row);
      }
    }
  }
  const count = (list) => new Set(list.map((h) => h.file)).size;
  if (perFrame.length) {
    out.push({
      id: "navigation/bake-per-frame",
      severity: "medium",
      category: "hitches",
      title: `Navigation is baked from per-frame code (${perFrame.length} places in ${count(perFrame)} script${count(perFrame) === 1 ? "" : "s"})`,
      detail:
        "Even a threaded bake (bake_navigation_mesh() with on_thread true) first parses the source geometry on the main thread, and parsing mesh instances reads their arrays back from the GPU and stalls the RenderingServer. Called from _process or _physics_process, even behind a condition, that is a hitch each time it runs. Rebake on a signal or a timer when the level changed, parse once and keep the NavigationMeshSourceGeometryData, bake it with NavigationServer3D.bake_from_source_geometry_data_async, and parse collision shapes rather than meshes.",
      evidence: perFrame.slice(0, 10),
      metric: { places: perFrame.length, files: count(perFrame) },
      fix: null,
      risk: "code",
    });
  }
  if (mainThread.length) {
    out.push({
      id: "navigation/bake-on-main-thread",
      severity: "low",
      category: "hitches",
      title: `Navigation is baked on the main thread (${mainThread.length} places in ${count(mainThread)} script${count(mainThread) === 1 ? "" : "s"})`,
      detail:
        "bake_navigation_mesh(false), bake_navigation_polygon(false), NavigationServer.bake_from_source_geometry_data and the deprecated region_bake_navigation_mesh bake on the calling thread: the game stops until the navigation mesh is done, which on a large level is a visible freeze. Drop the false (the default bakes on a thread and emits bake_finished), or use bake_from_source_geometry_data_async.",
      evidence: mainThread.slice(0, 10),
      metric: { places: mainThread.length, files: count(mainThread) },
      fix: null,
      risk: "code",
    });
  }
  return out;
}

export function analyze(project, ctx) {
  const out = [];
  const world = ctx.world;
  for (const s of ctx.scenes ?? []) if (world) out.push(...sceneFindings(world, s.scene));
  out.push(...scriptFindings(project));
  return out;
}

export const EXPLAIN = {
  "physics-at-scale": {
    title: "Physics, navigation and animation at scale",
    findings: ["physics/", "navigation/", "animation/"],
    text: "The defaults of Godot's physics, navigation and animation nodes are fine one at a time; placed by the hundred, the per-step work adds up. Physics pairs: the broad phase pairs two collision objects when one's collision_layer is in the other's collision_mask and their boxes overlap, and every pair is tested each step, so masks that scan all 32 layers, and areas that are both monitoring and monitorable, multiply pairs. Continuous collision detection makes each body cast along its motion; keep it for small, fast objects. Navigation: each agent with avoidance_enabled solves RVO avoidance against its neighbours every physics frame; baking a navigation mesh parses the scene on the main thread (even when the bake itself runs on a thread), so it belongs in a loading step or behind a signal, never in per-frame code. Animation: an active AnimationTree, or a playing AnimationPlayer, processes every frame whether its character is visible or not; a VisibleOnScreenEnabler3D in the character scene disables its parent's processing while it is off screen.",
    check: "optimizer_bench reports physics_ms, process_ms and physics_active_objects; compare them before and after. Check gameplay that relies on the changed layers, masks and area signals.",
  },
};
