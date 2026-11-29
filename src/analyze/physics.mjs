// Physics, navigation and animation at scale: continuous collision detection, areas and masks that make more
// pairs, avoidance agents, navigation baked on the main thread, and animation that keeps running off screen.
// Every property, default, enum value and method here was checked against the Godot 4.7 class reference and the
// engine source from 4.3-stable to master.
import { scanScript, hotFunctions, HOT_FUNCS } from "../godot/gdscript.mjs";
import { applyIgnores } from "../config.mjs";

const fmt = (n) => (n >= 1e4 ? Math.round(n / 1e3) + "k" : String(n));

// How many in one scene before a rule speaks. The defaults are cheap one at a time; these are the counts where
// the per-step or per-frame work adds up.
export const MANY = { ccd: 32, areas: 128, masks: 32, agents: 32, mixers: 16, moving: 100 };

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

// ---- physics feel -------------------------------------------------------------------------------------------------
// Smooth motion on fast screens, and a frame rate that recovers after a hitch. Checked against the engine source from
// 4.3-stable to master: physics/common/physics_interpolation (default false; SceneTree reads it; 4.3 interpolates 2D
// only, in RendererCanvasCull, 4.4 adds 3D in Node3D), physics/common/physics_ticks_per_second (default 60),
// physics/common/max_physics_steps_per_frame (default 8, range 1 to 100; Main::iteration drops the steps past it, so
// game time slows down instead), Node.reset_physics_interpolation (4.3), Node3D.get_global_transform_interpolated
// (4.4), Camera2D (4.3: with interpolation on it runs in physics process and interpolates its own transform) and
// Camera3D (4.4: "Interpolated Camera3D triggered from outside physics process").

export const FEEL = { ticks: 60, maxSteps: 8, smoothTicks: 120, floorFps: 20 };
export const FEEL_SETTINGS = { interpolation: "physics/common/physics_interpolation", ticks: "physics/common/physics_ticks_per_second", maxSteps: "physics/common/max_physics_steps_per_frame" };

/** The step cap the physics fix writes: game time stays real down to FEEL.floorFps frames per second, at least 2. */
export function recommendedMaxSteps(ticks) {
  return Math.max(2, Math.ceil(ticks / FEEL.floorFps));
}

const ticksOf = (v) => (Number.isInteger(v) && v > 0 ? v : FEEL.ticks);
const capOf = (v) => (Number.isInteger(v) && v > 0 ? v : FEEL.maxSteps);

function engine(project) {
  const m = /^(\d+)\.(\d+)/.exec(project.engineVersion ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
}
const atLeast = (v, major, minor) => v[0] > major || (v[0] === major && v[1] >= minor);

/** What physics interpolation covers in the project's Godot: {d2, d3}. A Godot 4 project that names no version: both. */
export function interpolationSupport(project) {
  const v = engine(project);
  if (!v) {
    const cv = project.settingsSections?.find((s) => s.tag === "")?.get("config_version");
    const godot4 = typeof cv !== "number" || cv >= 5;
    return { d2: godot4, d3: godot4 };
  }
  return { d2: atLeast(v, 4, 3), d3: atLeast(v, 4, 4) };
}

const MOVING = new Set(["RigidBody3D", "RigidBody2D", "PhysicalBone2D", "VehicleBody3D", "CharacterBody3D", "CharacterBody2D", "SoftBody3D"]);
// Bodies whose position the physics step (or move_and_slide in _physics_process) sets: what a camera may follow.
const BODIES = new Set(["CharacterBody3D", "CharacterBody2D", "RigidBody3D", "RigidBody2D", "VehicleBody3D"]);
const CAMERAS = new Set(["Camera3D", "Camera2D"]);
const SKIP_SCRIPTS = /(^|\/)(addons|tests?|qa|tools|gut|gdunit4?)\//;
const PHYSICS_ROOTS = ["_physics_process", "_integrate_forces"];

// Code that moves a node: the calls and the transform writes of CharacterBody, RigidBody, Node2D, Node3D and their
// direct body state. Declarations (var position = ...) and comparisons (position == x) are not moves.
const MOVE_CALL = /(?<![\w])(move_and_slide|move_and_collide|translate|global_translate|translate_object_local|rotate|rotate_x|rotate_y|rotate_z|rotate_object_local|global_rotate|look_at|look_at_from_position|apply_central_force|apply_force|apply_central_impulse|apply_impulse|apply_torque|apply_torque_impulse)\s*\(/;
const MOVE_WRITE = /(?<![\w])(global_position|position|global_transform|transform|global_rotation|global_rotation_degrees|rotation|rotation_degrees|global_basis|basis|quaternion|linear_velocity|angular_velocity)(?:\.\w+)*\s*[-+*/]?=(?!=)/;
const DECLARATION = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:static\s+)?(?:var|const)\s/;
// Turning interpolation on from code counts as on.
const INTERP_IN_CODE = /\bphysics_interpolation\s*=\s*true\b|\bset_physics_interpolation_enabled\s*\(\s*true\s*\)/;

const POS = "global_position|position|global_transform|transform";
// A write of a position or transform: of the script's own node, of `name.`, or of the viewport's camera.
const POS_WRITE = new RegExp(`(?:(?<![\\w.])(?:self\\s*\\.\\s*)?|(?<![\\w.])([A-Za-z_]\\w*)\\s*\\.\\s*|(get_camera_[23]d)\\s*\\(\\s*\\)\\s*\\.\\s*)(${POS})(?:\\.origin)?\\s*[-+]?=(?!=)`);
const SOURCE_NAME = new RegExp(`(?<![\\w.$%])(get_parent\\s*\\(\\s*\\)|[A-Za-z_]\\w*)\\s*\\.\\s*(?:${POS})\\b`, "g");
const SOURCE_PATH = new RegExp(`(?:\\$(?:"([^"]+)"|'([^']+)'|([A-Za-z_][\\w/]*))|get_node(?:_or_null)?\\s*\\(\\s*\\^?"([^"]+)"\\s*\\))\\s*\\.\\s*(?:${POS})\\b`, "g");
const SELF_SOURCE = new RegExp(`(?<![\\w.])(?:self\\s*\\.\\s*)?(?:${POS})\\b`);
const VAR_DECL = /^\s*((?:@\w+(?:\([^)]*\))?\s+)*)var\s+([A-Za-z_]\w*)\s*(?::\s*([A-Za-z_][\w.]*))?\s*(?::?=\s*(.*))?$/;

/** Functions reachable from the given callbacks of a script (one file deep), through hotFunctions. */
function reachFrom(scan, roots) {
  return hotFunctions({ ...scan, funcs: scan.funcs.filter((f) => roots.includes(f.name) || !HOT_FUNCS.has(f.name)) });
}

/** The project's scripts with their native base class, through class_name and extends "res://..." chains. */
function scriptIndex(project, { maxFiles = 4000 } = {}) {
  const files = project.ext(".gd").slice(0, maxFiles * 2);
  const head = new Map(); // file → {extends, className}
  const byClass = new Map();
  for (const f of files) {
    const text = project.text(f) ?? "";
    const cls = /^[ \t]*class_name[ \t]+([A-Za-z_]\w*)(?:[ \t]+extends[ \t]+([A-Za-z_][\w.]*|"[^"\n]*"))?/m.exec(text);
    const ext = /^[ \t]*extends[ \t]+([A-Za-z_][\w.]*|"[^"\n]*")/m.exec(text);
    const h = { extends: ext?.[1] ?? cls?.[2] ?? null, className: cls?.[1] ?? null };
    head.set(f, h);
    if (h.className && !byClass.has(h.className)) byClass.set(h.className, f);
  }
  const cache = new Map();
  const baseOf = (file, depth = 0) => {
    if (cache.has(file)) return cache.get(file);
    const h = head.get(file);
    let out = null;
    if (h && depth < 16) {
      const e = h.extends;
      if (!e) out = "RefCounted";
      else if (e.startsWith('"')) out = baseOf(project.rel(e.slice(1, -1)), depth + 1);
      else if (byClass.has(e) && byClass.get(e) !== file) out = baseOf(byClass.get(e), depth + 1);
      else out = e;
    }
    cache.set(file, out);
    return out;
  };
  /** The native class a type name stands for: a class_name resolves to its script's base. */
  const nativeOf = (type) => (type && byClass.has(type) ? baseOf(byClass.get(type)) : type);
  return { files: files.filter((f) => !SKIP_SCRIPTS.test(f)).slice(0, maxFiles), baseOf, nativeOf };
}

/** var declarations of a script: name → {type, init, exported}, the type from `: Type` or a trailing `as Type`. */
function declarations(scan) {
  const out = new Map();
  let exportLine = false;
  for (const l of scan.lines) {
    if (l.indent < 0) continue;
    const code = l.code.trimEnd();
    if (/^\s*@export\w*(\([^)]*\))?\s*$/.test(code)) {
      exportLine = true;
      continue;
    }
    const m = VAR_DECL.exec(code);
    if (m && !out.has(m[2])) {
      const init = m[4] !== undefined ? l.raw.slice(code.length - m[4].length, code.length).trim() : null;
      const cast = init ? /\bas\s+([A-Za-z_]\w*)\s*$/.exec(init) : null;
      out.set(m[2], { type: m[3] ?? cast?.[1] ?? null, init, exported: exportLine || /@export/.test(m[1] ?? "") });
    }
    exportLine = false;
  }
  return out;
}

/** Literal node path an initializer reads: $Path, $"Path", get_node("Path"), or ".." for get_parent(). */
function initPath(init) {
  if (!init) return null;
  if (/^get_parent\s*\(\s*\)/.test(init)) return "..";
  const m = /^\$(?:"([^"]+)"|'([^']+)'|([A-Za-z_][\w/]*))|^get_node(?:_or_null)?\s*\(\s*\^?"([^"]+)"\s*\)/.exec(init);
  return m ? (m[1] ?? m[2] ?? m[3] ?? m[4]) : null;
}

/** Walks the audited scenes once: moving bodies per scene, and the nodes each script is attached to. */
function feelScenes(world, scenes) {
  const moving = [];
  const byScript = new Map(); // script → [{scene, node, nodes}]
  for (const s of scenes ?? []) {
    const nodes = new Map();
    const bodies = [];
    const scripted = [];
    eachNode(world, s.scene, (n) => {
      nodes.set(n.path, n);
      const frozen = (n.type.startsWith("RigidBody") || n.type === "VehicleBody3D" || n.type === "PhysicalBone2D") && n.prop("freeze") === true;
      if (MOVING.has(n.type) && !frozen) bodies.push(n);
      // The script of the file that defines the node (an outer scene's override would name its own ext ids).
      const sc = world.scene(n.file);
      const own = sc?.nodes.byPath.get(n.local)?.section.get("script");
      const script = own ? world.refKey(n.file, sc.file, own) : null;
      if (script) scripted.push({ node: n, script });
    });
    if (bodies.length > moving.length) moving.splice(0, moving.length, ...bodies.map((b) => ({ ...b, scene: s.scene })));
    for (const { node, script } of scripted) {
      if (!byScript.has(script)) byScript.set(script, []);
      byScript.get(script).push({ scene: s.scene, node, nodes });
    }
  }
  return { moving, byScript };
}

const parentOf = (path) => (path === "." ? null : path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".");

function feelFindings(project, ctx) {
  const out = [];
  const support = interpolationSupport(project);
  if (!support.d2) return out; // before 4.3 there is no physics interpolation, and the cap alone is not this topic
  const set = (k) => project.setting(k);
  const ticks = ticksOf(set(FEEL_SETTINGS.ticks));
  const capNow = capOf(set(FEEL_SETTINGS.maxSteps));
  const index = scriptIndex(project);
  const { moving, byScript } = ctx.world ? feelScenes(ctx.world, ctx.scenes) : { moving: [], byScript: new Map() };
  let interpOn = set(FEEL_SETTINGS.interpolation) === true;
  const movers = [];
  const follows = [];
  for (const f of project.ext(".gd")) {
    if (interpOn) break;
    const text = project.text(f) ?? "";
    if (/physics_interpolation/.test(text) && INTERP_IN_CODE.test(scanScript(text).lines.map((l) => l.code).join("\n"))) interpOn = true;
  }

  for (const file of index.files) {
    const text = project.text(file);
    if (!text || !/_physics_process|_integrate_forces|_process/.test(text)) continue;
    const scan = scanScript(text);
    const base = index.baseOf(file) ?? "";
    const physics = reachFrom(scan, PHYSICS_ROOTS);
    const idle = reachFrom(scan, ["_process"]);
    let decls = null;
    for (const fn of scan.funcs) {
      for (const l of fn.lines) {
        const declaration = DECLARATION.test(l.code); // var hit := move_and_collide(...) moves; var position = ... does not
        if (physics.has(fn.name) && (MOVE_CALL.test(l.code) || (!declaration && MOVE_WRITE.test(l.code)))) {
          const kind = /2D$/.test(base) ? "2d" : /3D$/.test(base) ? "3d" : /\b(Vector3|Transform3D|Basis|Quaternion)\b/.test(l.code) ? "3d" : /\b(Vector2|Transform2D)\b/.test(l.code) ? "2d" : null;
          movers.push({ file, line: l.n, func: fn.name, code: l.raw.trim().slice(0, 140), kind });
        }
        if (declaration || !idle.has(fn.name) || physics.has(fn.name)) continue;
        const w = POS_WRITE.exec(l.code);
        if (!w || /get_global_transform_interpolated/.test(l.code)) continue;
        decls ??= declarations(scan);
        const rhsAt = l.code.indexOf("=", w.index + w[0].length - 1);
        const rhsCode = l.code.slice(rhsAt + 1);
        const rhsRaw = l.raw.slice(rhsAt + 1, l.code.length);
        const receiver = w[2] ? (w[2] === "get_camera_3d" ? "Camera3D" : "Camera2D") : w[1] && w[1] !== "self" ? w[1] : null;
        const attached = byScript.get(file) ?? [null];
        for (const at of attached) {
          const typeAt = (path) => (at && path ? at.nodes.get(resolvePath(at.node.path, path) ?? "")?.type ?? null : null);
          // The type of a name in this script: its declared type, else the node it points at in this scene.
          const typeOfName = (name) => {
            if (name === "get_parent()" || /^get_parent\s*\(/.test(name)) return at ? at.nodes.get(parentOf(at.node.path) ?? "")?.type ?? null : null;
            const d = decls.get(name);
            if (!d) return null;
            const declared = index.nativeOf(d.type);
            if (declared && (BODIES.has(declared) || CAMERAS.has(declared))) return declared;
            if (!at) return null;
            if (d.exported) return typeAt(at.node.prop(name));
            // get_node(target_path) with an exported NodePath variable: the path the scene gives it.
            const byVar = d.init && /^get_node(?:_or_null)?\s*\(\s*([A-Za-z_]\w*)\s*\)/.exec(d.init);
            if (byVar && decls.get(byVar[1])?.exported) return typeAt(at.node.prop(byVar[1]));
            return typeAt(initPath(d.init));
          };
          const camera = receiver === "Camera3D" || receiver === "Camera2D" ? receiver : receiver ? typeOfName(receiver) : base;
          if (!CAMERAS.has(camera)) continue;
          let body = null;
          for (const m of rhsCode.matchAll(SOURCE_NAME)) {
            const t = typeOfName(m[1]);
            if (BODIES.has(t)) {
              body = t;
              break;
            }
          }
          if (!body && at) {
            for (const m of rhsRaw.matchAll(SOURCE_PATH)) {
              const t = typeAt(m[1] ?? m[2] ?? m[3] ?? m[4]);
              if (BODIES.has(t)) {
                body = t;
                break;
              }
            }
          }
          if (!body && receiver && BODIES.has(base) && SELF_SOURCE.test(rhsCode.replace(SOURCE_NAME, ""))) body = base;
          if (!body) continue;
          follows.push({ file, line: l.n, func: fn.name, code: l.raw.trim().slice(0, 140), camera, body, ...(at ? { scene: at.scene, node: at.node.path } : {}) });
          break;
        }
      }
    }
  }

  const fast = ticks < FEEL.smoothTicks;
  const counted = movers.filter((m) => support.d3 || m.kind === "2d");
  const files = (list) => new Set(list.map((m) => m.file)).size;
  const feel = [];
  if (!interpOn && fast && counted.length) {
    const n = files(counted);
    const only2d = !support.d3 && movers.some((m) => m.kind !== "2d");
    feel.push({
      id: "settings/physics-interpolation-off",
      severity: "medium",
      category: "physics",
      title: `Physics interpolation is off while ${n} script${n === 1 ? " moves" : "s move"} bodies or cameras in _physics_process`,
      detail: `Godot runs _physics_process and the physics step ${ticks} times a second (${FEEL_SETTINGS.ticks}) and, with ${FEEL_SETTINGS.interpolation} off, draws each node where the last tick left it. On a 60 Hz screen that is one tick per frame; on a 120 to 165 Hz screen some frames show the same tick twice and others three times, so the player, the camera and every body moved here judder however high the frame rate is. With interpolation on, the renderer draws each node between its last two ticks (one tick of latency) and motion is smooth at any refresh rate. The physics fix turns it on. Then: call reset_physics_interpolation() on a node right after you teleport it (spawn, respawn, a level change), or it slides there over one tick; and move cameras in _physics_process, or (3D) give a camera that follows a target in _process physics_interpolation_mode OFF and read the target's get_global_transform_interpolated().${only2d ? ` Godot ${project.engineVersion} interpolates 2D only (3D came with 4.4): the 3D motion in these scripts stays as it is until you upgrade.` : ""}`,
      evidence: counted.slice(0, 10).map(({ kind, ...m }) => m),
      metric: { scripts: n, places: counted.length, ticks },
      fix: { fix: "physics" },
      gain: "smooth motion on 120 Hz and faster screens",
      risk: "gameplay",
      wants: "interpolation",
    });
  }
  const rec = recommendedMaxSteps(ticks);
  if (moving.length >= MANY.moving && capNow === FEEL.maxSteps && rec < capNow) {
    feel.push({
      id: "physics/step-spiral",
      severity: "low",
      category: "physics",
      title: `${fmt(moving.length)} moving bodies and the physics step cap is still ${capNow} per frame`,
      detail: `When a frame takes longer than a physics tick, the next frame runs extra physics steps to catch up, up to ${FEEL_SETTINGS.maxSteps} (${FEEL.maxSteps} by default). With ${fmt(moving.length)} moving bodies in ${moving[0].scene} every step is expensive, so after one slow frame (a load, a spawn wave, an explosion that wakes every crate) the next frame runs up to ${capNow} steps and is slow itself, and when a step costs nearly a tick the game never catches up and stays at the cap. A cap of ${rec} at ${ticks} ticks keeps game time real down to ${Math.floor(ticks / rec)} frames per second; below that, steps past the cap are dropped and the game slows down for a moment instead of falling further behind. The physics fix writes it. Keep the default where game time must follow the clock (networked or replay-synced physics).`,
      evidence: byFile(moving),
      metric: { bodies: moving.length, ticks, max_steps: capNow, recommended: rec },
      fix: { fix: "physics", max_steps: rec },
      gain: "a hitch no longer drags the next frames down with it",
      risk: "gameplay",
    });
  }
  const followed = follows.filter((r) => (r.camera === "Camera3D" ? support.d3 && (interpOn || fast) : !interpOn && fast));
  if (followed.length) {
    const flat = followed.every((r) => r.camera === "Camera2D");
    feel.push({
      id: "script/camera-follows-physics",
      severity: "medium",
      category: "physics",
      title: `${followed.length === 1 ? "A camera follows" : `${followed.length} cameras follow`} a physics body from _process without interpolation`,
      detail: `${followed.map((r) => `${r.file}:${r.line}`).slice(0, 3).join(", ")}${followed.length > 3 ? ` and ${followed.length - 3} more` : ""} ${followed.length === 1 ? "copies" : "copy"} the position of a ${[...new Set(followed.map((r) => r.body))].join(" or ")} into a ${[...new Set(followed.map((r) => r.camera))].join(" or ")} in _process. The body only moves on physics ticks, so the camera moves in the same steps and the whole view judders on screens faster than ${ticks} Hz.${followed.some((r) => r.camera === "Camera2D") ? " Camera2D: with physics interpolation on (the physics fix) a Camera2D runs in physics process and interpolates itself, so this code becomes smooth; or make the camera a child of the body." : ""}${followed.some((r) => r.camera === "Camera3D") ? ` Camera3D: ${interpOn ? "with interpolation on, a camera moved outside physics process is drawn from tick to tick (Godot warns \"Interpolated Camera3D triggered from outside physics process\")" : "turn on physics interpolation (the physics fix), then"}: set the camera's physics_interpolation_mode to OFF and copy target.get_global_transform_interpolated() (Node3D, 4.4+) in _process, or move the camera in _physics_process and let interpolation smooth it.` : ""}`,
      evidence: followed.slice(0, 10),
      metric: { places: followed.length },
      fix: flat ? { fix: "physics" } : null,
      risk: "gameplay",
      ...(flat ? { wants: "interpolation" } : {}),
    });
  }
  // One set of physics fix arguments for every finding here (the plan merges them): interpolation only when a kept
  // finding wants it, the cap only when the step-spiral finding is kept (a gameoptimizer.json ignore drops it).
  if (feel.length) {
    const kept = new Set(applyIgnores(feel, ctx.config ?? {}).findings.map((f) => f.id));
    const wantsInterp = feel.some((f) => f.wants === "interpolation" && kept.has(f.id));
    const spiral = feel.find((f) => f.id === "physics/step-spiral" && kept.has(f.id));
    const args = { fix: "physics", ...(wantsInterp ? {} : { interpolation: false }), ...(spiral ? { max_steps: spiral.metric.recommended } : {}) };
    for (const f of feel) {
      if (f.fix) f.fix = { ...args };
      delete f.wants;
    }
  }
  out.push(...feel);
  return out;
}

export function analyze(project, ctx) {
  const out = [];
  const world = ctx.world;
  for (const s of ctx.scenes ?? []) if (world) out.push(...sceneFindings(world, s.scene));
  out.push(...scriptFindings(project));
  out.push(...feelFindings(project, ctx ?? {}));
  return out;
}

export const EXPLAIN = {
  "physics-at-scale": {
    title: "Physics, navigation and animation at scale",
    findings: ["physics/", "navigation/", "animation/"],
    text: "The defaults of Godot's physics, navigation and animation nodes are fine one at a time; placed by the hundred, the per-step work adds up. Physics pairs: the broad phase pairs two collision objects when one's collision_layer is in the other's collision_mask and their boxes overlap, and every pair is tested each step, so masks that scan all 32 layers, and areas that are both monitoring and monitorable, multiply pairs. Continuous collision detection makes each body cast along its motion; keep it for small, fast objects. Navigation: each agent with avoidance_enabled solves RVO avoidance against its neighbours every physics frame; baking a navigation mesh parses the scene on the main thread (even when the bake itself runs on a thread), so it belongs in a loading step or behind a signal, never in per-frame code. Animation: an active AnimationTree, or a playing AnimationPlayer, processes every frame whether its character is visible or not; a VisibleOnScreenEnabler3D in the character scene disables its parent's processing while it is off screen.",
    check: "optimizer_bench splits every frame: compare timing.physics_ms and timing.script_ms (the medians at each station in stations[].timing, in the bench result and as report.stations[].timing in its report file, and over the run in timing) and monitors.physics_active_objects before and after; optimizer_compare lists both parts. Not the report's top-level process_ms and physics_ms: they are the slowest frame of the last second, and process_ms includes rendering. Check gameplay that relies on the changed layers, masks and area signals.",
  },
};

// The physics-feel topic. Exported apart from EXPLAIN (whose topics are physics-at-scale only) and listed by the
// export family, which the explain resolver merges.
export const FEEL_EXPLAIN = {
  "physics-feel": {
    title: "Physics feel: interpolation, the step cap and cameras",
    findings: ["settings/physics-interpolation-off", "physics/step-spiral", "script/camera-follows-physics"],
    text: `Godot moves physics bodies, and runs _physics_process, on fixed ticks (${FEEL_SETTINGS.ticks}, default ${FEEL.ticks}); the screen refreshes at its own rate. Without physics interpolation (${FEEL_SETTINGS.interpolation}, default off) a node is drawn where the last tick left it, so on a 120 to 165 Hz screen motion advances on some frames and not on others: judder that no frame rate removes. With it on, the renderer draws every node between its last two ticks, at the cost of one tick of latency. Godot 4.3 interpolates 2D only, 4.4 adds 3D. With interpolation on: call reset_physics_interpolation() after teleporting a node; move nodes and cameras in _physics_process; a Camera2D runs in physics process and interpolates itself; a Camera3D that follows a target in _process wants physics_interpolation_mode OFF and the target's get_global_transform_interpolated() (4.4+). The step cap (${FEEL_SETTINGS.maxSteps}, default ${FEEL.maxSteps}, 1 to 100) is how many physics steps one frame may run to catch up after a slow frame; past it the steps are dropped and game time slows down. With many moving bodies each step is expensive, so a high cap turns one hitch into several slow frames; the audit recommends ticks / ${FEEL.floorFps}, rounded up and at least 2, which keeps game time real down to ${FEEL.floorFps} frames per second. optimizer_fix physics turns interpolation on (interpolation: false leaves it alone) and writes max_steps when given; the audit's plan passes the cap it recommends.`,
    check: "Play on a 120 Hz or faster screen (or with V-Sync off and application/run/max_fps above the tick rate) and watch the player and the camera: motion should be even. Teleport, respawn and change levels: nothing should slide. optimizer_bench and optimizer_compare show the frame times; judder does not show in them.",
  },
};
