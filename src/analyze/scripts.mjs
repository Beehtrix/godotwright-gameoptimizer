// GDScript rules: per-frame work, main-thread hitches and code that builds the world one node at a time.
import { scanScript, loopBound } from "../godot/gdscript.mjs";

const RULES = [
  // Per-frame lookups.
  { id: "script/lookup-every-frame", scope: "hot", severity: "medium", re: /\b(get_node\(|get_node_or_null\(|find_child\(|find_children\(|get_nodes_in_group\(|get_first_node_in_group\(|find_node\(|get_tree\(\)\.root\.find)|(?<![\w"'])\$[A-Za-z_"%]|(?:(?<![\w"')\]]\s*)|(?<=(?<![\w.])(?:return|if|elif|while|and|or|not|in|match|await|else|when)\s+))%[A-Za-z_]\w*/, title: "Node lookups every frame", detail: "Each lookup walks the scene tree by name. Store the node once in an @onready variable; cache group results and refresh them when the group changes.", category: "scripts" },
  { id: "script/load-in-frame", scope: "hot", severity: "high", re: /(?<![\w.])(load|ResourceLoader\.load)\(/, title: "Blocking load() on a per-frame path", detail: "load() reads and parses the file on the main thread: the frame waits. Preload it, or request it with ResourceLoader.load_threaded_request and fetch it when ready (GOSpawnQueue.instantiate_async does both).", category: "hitches" },
  { id: "script/print-every-frame", scope: "hot-direct", severity: "low", re: /(?<![\w.])(print|prints|print_debug|print_rich)\(/, title: "print() every frame", detail: "Printing is slow (it locks and flushes stdout) and floods the log. Guard it or remove it.", category: "scripts", noLoopNeeded: true, skipIfGuarded: true },
  { id: "script/children-copied-every-frame", scope: "hot", severity: "low", re: /\.get_children\(\)|\.duplicate\(|\.get_overlapping_bodies\(\)|\.get_overlapping_areas\(\)/, title: "Arrays allocated every frame", detail: "These calls build a new array each time. In a per-frame function that is steady garbage and cache misses; keep the list and update it on signals.", category: "scripts" },
  { id: "script/time-window-modulo", scope: "hot", severity: "medium", re: /\bint\([^()]*(?:\([^()]*\)[^()]*)*\)\s*%\s*\d+\s*==\s*0/, title: "A time test that is true for a whole window of frames", detail: "`int(t * k) % n == 0` is not \"once every n/k seconds\": it stays true for 1/k seconds, so the code under it runs on every frame of that window. Keep the time of the next run and compare (if now >= next: next = now + interval), or use a Timer.", category: "scripts" },
  { id: "script/text-set-every-frame", scope: "hot-direct", severity: "low", re: /\.text\s*=(?!=)/, title: "Label text set every frame", detail: "Assigning text reshapes and redraws the label even when the string is the same. Assign only when the value changed (keep the last value, or update a few times per second).", category: "ui", unguardedOnly: true },
  // World building in loops.
  { id: "script/mesh-node-per-object", scope: "loop", severity: "high", re: /\bMeshInstance3D\.new\(\)/, title: "A MeshInstance3D per object, created in a loop", detail: "Thousands of nodes for identical meshes: each one is added to the tree, culled every frame and kept in memory. Fill one MultiMesh per world cell instead (set_instance_transform in the same loop), or draw through RenderingServer.instance_create without nodes.", category: "draw-calls" },
  { id: "script/material-per-object", scope: "loop", severity: "high", re: /\b(StandardMaterial3D|ORMMaterial3D|ShaderMaterial)\.new\(\)/, title: "A new material per object", detail: "Objects with their own material can never be batched or instanced together, and each material is its own pipeline lookup. Create the material once outside the loop and share it; vary per-instance colour with instance uniforms or MultiMesh colours.", category: "draw-calls" },
  { id: "script/instantiate-in-loop", scope: "loop", severity: "medium", re: /\.instantiate\(/, title: "Scenes instantiated in a loop", detail: "instantiate() and add_child() run on the main thread: a loop of them is one long frame. Spread them over frames with a time budget (GOSpawnQueue.add), or move the content into streamed chunks.", category: "hitches" },
  { id: "script/trimesh-in-loop", scope: "loop", severity: "high", re: /\.create_trimesh_collision\(\)|\.create_trimesh_shape\(\)|\.create_multiple_convex_collisions\(/, title: "Collision built from meshes in a loop", detail: "Building trimesh or convex shapes is slow and blocks the frame. Build each shape once and share the Shape3D, bake them into the scene, or build them on a WorkerThreadPool task.", category: "hitches" },
  { id: "script/load-in-loop", scope: "loop", severity: "medium", re: /(?<![\w.])load\(/, title: "load() inside a loop", detail: "Each call hits the resource cache or the disk. Load once before the loop, or preload.", category: "hitches" },
  // Main-thread stalls and per-frame waste (gameOnly: quiet in test suites and in `if Engine.is_editor_hint()` blocks).
  // "frame": code that runs on every call of a per-frame callback, not under an if, a match or a lambda.
  { id: "script/gpu-readback-every-frame", scope: "frame", severity: "high", re: /\.get_image\(\s*\)|\bRenderingServer\.texture_(?:2d|2d_layer|3d)_get\(|\.(?:texture|buffer)_get_data\(/, title: "Texture data read back from the GPU every frame", detail: "get_image() on a texture (a viewport's texture too), RenderingServer.texture_2d_get and RenderingDevice.texture_get_data or buffer_get_data copy the data from the GPU to the CPU and wait for it: the GPU is blocked until the data is retrieved, CPU and GPU stop working side by side, and the frame takes both their times plus the copy. Godot's docs say not to call get_image() every frame. Read back once (a screenshot on a key press), every few seconds, or from a small SubViewport; for data needed often use RenderingDevice.texture_get_data_async or buffer_get_data_async (Godot 4.4+), or keep the work on the GPU in a shader.", category: "hitches", gameOnly: true },
  { id: "script/file-io-every-frame", scope: "frame", severity: "high", re: /\b(?:FileAccess\.(?:open|open_compressed|open_encrypted|open_encrypted_with_pass|get_file_as_string|get_file_as_bytes)|DirAccess\.(?:open|get_files_at|get_directories_at)|JSON\.parse_string|ResourceSaver\.save)\(|\.save_(?:png|jpg|webp|exr)\(/, instance: [["ConfigFile", "load|load_encrypted|load_encrypted_pass|save|save_encrypted|save_encrypted_pass"], ["JSON", "parse"]], title: "Files read, parsed or written every frame", detail: "FileAccess and DirAccess calls, JSON parsing, ConfigFile load and save, ResourceSaver.save and Image.save_png and its siblings run on the main thread: a system call, a read or write and a parse on every frame, and a long frame whenever the disk, a synced folder or a virus scanner is slow. Read the data once (in _ready, or preload it) and keep it in memory; write only when something changed or on a timer (a dirty flag, a Timer node, on quit).", category: "hitches", gameOnly: true },
  { id: "script/delay-in-game-code", scope: "main-thread", severity: "high", re: /\bOS\.delay_(?:msec|usec)\(/, title: "OS.delay_msec or OS.delay_usec outside a thread", detail: "The delay puts the calling thread to sleep. On the main thread the game freezes: no drawing and no input until it has passed. Wait without blocking with await get_tree().create_timer(seconds).timeout or a Timer node; a polling loop that has to sleep belongs in a Thread or a WorkerThreadPool task.", category: "hitches", gameOnly: true },
  { id: "script/connect-every-frame", scope: "frame", severity: "medium", re: /(?<!\w)connect\(/, title: "Signals connected every frame", detail: "A signal connects once to the same Callable: connecting again returns ERR_INVALID_PARAMETER and prints an error, every frame. A lambda is a new Callable each time, so connecting one every frame adds a connection every frame and they all run on the next emit. Connect once (in _ready, or where the object is made); check is_connected() first when it has to happen later.", category: "scripts", gameOnly: true },
  { id: "script/timer-every-frame", scope: "frame", severity: "medium", re: /\.create_timer\(|\bTimer\.new\(\)/, title: "A new timer every frame", detail: "get_tree().create_timer() makes a new SceneTreeTimer and Timer.new() a new node on every call: an object per frame, and with await a suspended call per frame whose code after the await then also runs every frame, only later. Keep one Timer node (one_shot, start() it when needed), or store the time of the next run and compare against it.", category: "scripts", gameOnly: true },
  { id: "script/spawn-free-churn", scope: "hot", severity: "medium", re: /\.instantiate\(|(?<!\bself)\.(?:queue_free|free)\(\)/, both: [/\.instantiate\(/, /(?<!\bself)\.(?:queue_free|free)\(\)/], title: "Nodes instantiated and freed on per-frame paths instead of pooled", detail: "instantiate() builds a node tree, add_child() enters it into the scene tree, queue_free() and free() delete it again. A script that does both while the game runs (bullets, effects, pickups) pays for allocation, tree entry, _ready and deletion over and over, and a burst of them is a hitch. Pool them: make a set up front, hide and disable the idle ones (visible = false, process_mode = PROCESS_MODE_DISABLED) and reuse them instead of freeing.", category: "hitches", gameOnly: true },
  { id: "script/physics-query-in-loop", scope: "hot-loop", severity: "medium", re: /\.(?:intersect_ray|intersect_shape|intersect_point|cast_motion)\(/, maxCalls: 16, title: "Physics space queries in a loop on a per-frame path", detail: "Each intersect_ray, intersect_shape, intersect_point or cast_motion call is its own query of the physics space (broadphase, then exact tests) with a new Dictionary or array for the result. In a loop that is many queries every frame, growing with the number of objects. Use one shape query that covers the area (intersect_shape with max_results), an Area3D or Area2D whose body_entered and body_exited signals keep the list, or spread the queries over frames (a few per frame, round robin).", category: "physics", gameOnly: true },
  { id: "script/image-pixel-loop", scope: "nested-loop", severity: "medium", re: /\.(?:get_pixel|set_pixel|get_pixelv|set_pixelv)\(/, maxCalls: 16384, title: "Image pixels read or written one by one in nested loops", detail: "get_pixel and set_pixel are one engine call each, with a Color conversion: a 1024x1024 image is a million calls on the main thread. Work on the bytes instead: get_data() gives a PackedByteArray to read or change in bulk (write it back with set_data or Image.create_from_data), fill_rect and blit_rect do whole areas in one call, and per-pixel work every frame belongs in a shader.", category: "hitches", gameOnly: true },
];

const CALL = /(?<![.\w])([A-Za-z_]\w*)\s*\(/g;
// Callbacks Godot calls every frame or physics tick while the node processes.
const FRAME_ROOTS = ["_process", "_physics_process", "_integrate_forces"];
const PHYSICS_ROOTS = ["_physics_process", "_integrate_forces"];
// Signals emitted every frame (SceneTree.process_frame, physics_frame; RenderingServer.frame_pre_draw,
// frame_post_draw): what is connected to them runs as often as _process. physics_frame is emitted inside the
// physics step, just before _physics_process.
const FRAME_SIGNAL = /\b(process_frame|physics_frame|frame_pre_draw|frame_post_draw)\s*\.\s*connect\s*\(|\.connect\(\s*&?(["'])(process_frame|physics_frame|frame_pre_draw|frame_post_draw)\2\s*,/g;
const CALLBACK = /^\s*(?:Callable\(\s*self\s*,\s*&?["'](\w+)["']|(?:self\s*\.\s*)?([A-Za-z_]\w*)\s*(?=[,).]))/;
// _draw runs when the CanvasItem is asked to redraw (queue_redraw), not every frame by itself.
const REDRAW_SELF = /(?<![.\w])queue_redraw\s*\(|\bself\s*\.\s*queue_redraw\s*\(/;
const TEST_FUNC = /^_?(test|debug|bench)/;
const TEST_SCRIPT = /^\s*extends\s+(?:GutTest|GdUnitTestSuite)\b|^\s*extends\s+["']res:\/\/addons\/(?:gut|gdUnit4)\//m;
const MAIN_LOOP_SCRIPT = /^\s*extends\s+(?:SceneTree|MainLoop)\b/m; // a command-line tool run with godot -s
const SPACE_STATE = /\bdirect_space_state\b|\bget_direct_space_state\(|\bget_space_state\(|\bPhysics(?:Ray|Shape|Point)QueryParameters[23]D\b/;
// An early return under a time or counter test, or one that waits for an event, throttles the rest of the function.
const THROTTLE = /[<>%]|just_pressed|just_released|dirty|changed|pending|request/;
// `if not Engine.is_editor_hint(): return`: in the game the function stops here, so the rest runs in the editor only.
const NOT_EDITOR = /^\s*(?:not\s+|!\s*)Engine\.is_editor_hint\(\)\s*$/;
// The first word of a block header that annotate() follows over continuation lines.
const BLOCK_KEYWORD = /^(if|elif|else|match|for|while)\b/;
// Scopes of code that runs every frame: editor-only code there is not the game's frame.
const PER_FRAME = new Set(["hot", "hot-direct", "frame", "hot-loop"]);
const SCOPES = {
  hot: (s) => s.isHot,
  frame: (s) => s.frame,
  "hot-loop": (s, r) => s.isHot && s.a.loops.length >= 1 && calls(s.a) > r.maxCalls,
  "nested-loop": (s, r, fn) => s.a.loops.length >= 2 && calls(s.a) > r.maxCalls && !TEST_FUNC.test(fn.name),
  "main-thread": (s, r, fn) => !s.mainLoop && !s.threadFns.has(fn.name) && !s.a.thread,
};
const ANY_FUNCTION = new Set(["loop", "nested-loop", "main-thread"]);

// The index of the colon that ends a block header (`if x: y` or `if x:`), outside brackets; -1 if there is none.
function blockColon(code) {
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === ":" && depth === 0) return i;
  }
  return -1;
}

const calls = (a) => a.loops.reduce((n, b) => n * b, 1);

/**
 * Per line of a function: `free`, the code that runs on every call (empty under an if, elif, else, match or lambda,
 * or after a throttling early return); `depth`, how many blocks (if, elif, else, match and its branches, for, while,
 * a lambda) the line is inside, 0 at the top level of the function whatever its indentation; `loops`, the bounds of
 * the enclosing loops; `editor`, inside `if Engine.is_editor_hint()`; `thread`, inside a lambda handed to a thread.
 */
function annotate(fn) {
  const out = [];
  const stack = []; // open blocks: {indent, kind, cond, bound}
  let throttled = false;
  let editorOnly = false; // after `if not Engine.is_editor_hint(): return` at the top of the function
  // An if, elif, else, match, for or while header that goes on over more lines (inside brackets, after a
  // backslash): the indent of its first line and its code so far, until the line that ends it with a colon.
  let open = null;
  for (const l of fn.lines) {
    while (stack.length && l.indent <= stack[stack.length - 1].indent) stack.pop();
    const code = l.code.trim();
    // `head`: the header this line ends, when it ends one; a one-line header is the line itself.
    const head = l.cont && open ? { indent: open.indent, code: `${open.code} ${code}` } : { indent: l.indent, code };
    open = (l.cont && open) || BLOCK_KEYWORD.test(code) ? (code.endsWith(":") ? null : head) : null;
    const kw = BLOCK_KEYWORD.exec(code)?.[1] ?? null;
    const colon = kw === "if" ? blockColon(code) : -1;
    const guarded = throttled || stack.some((b) => b.kind !== "loop" && b.kind !== "other");
    let free = guarded || kw === "elif" || kw === "else" ? "" : colon >= 0 ? code.slice(0, colon) : code;
    const lambda = free.search(/\bfunc\b/);
    if (lambda >= 0) free = free.slice(0, lambda); // a lambda body runs later, not now
    const editorIf = kw === "if" && /^if\s+Engine\.is_editor_hint\(\)\s*:/.test(code);
    out.push({ free, depth: stack.length, loops: stack.filter((b) => b.kind === "loop").map((b) => b.bound), editor: editorOnly || editorIf || stack.some((b) => b.kind === "editor"), thread: stack.some((b) => b.kind === "thread") });
    const cond = colon >= 0 ? code.slice(2, colon) : "";
    const returns = colon >= 0 && /^return\b/.test(code.slice(colon + 1).trim());
    if (returns && THROTTLE.test(cond)) throttled = true;
    if (returns && stack.length === 0 && NOT_EDITOR.test(cond)) editorOnly = true;
    const inner = stack[stack.length - 1];
    if (/^return\b/.test(code) && inner?.kind === "cond" && THROTTLE.test(inner.cond)) throttled = true;
    if (/^return\b/.test(code) && stack.length === 1 && inner.kind === "cond" && inner.kw === "if" && NOT_EDITOR.test(inner.cond)) editorOnly = true;
    if (!code.endsWith(":")) continue;
    // A header over several lines (`if (a\n\t\t\tand b):`) opens its block at the indent of its first line, as the
    // kind of block that line starts, so its body is inside it whatever the continuation's indent.
    const text = head.code;
    const hkw = BLOCK_KEYWORD.exec(text)?.[1] ?? null;
    const hcolon = hkw === "if" ? blockColon(text) : -1;
    const hcond = hcolon >= 0 ? text.slice(2, hcolon) : "";
    let kind = "other";
    if (/\bfunc\b/.test(text)) kind = /(?:\.start|\badd_task|\badd_group_task)\(\s*func\b/.test(text) ? "thread" : "lambda";
    else if (hkw === "if" && /^if\s+Engine\.is_editor_hint\(\)\s*:/.test(text)) kind = "editor";
    else if (hkw === "for" || hkw === "while") kind = "loop";
    else if (hkw) kind = "cond";
    stack.push({ indent: head.indent, kind, kw: hkw, cond: hcond, bound: hkw === "for" ? loopBound(text) : Infinity });
  }
  return out;
}

/**
 * The functions of a script that Godot calls every frame: {frame, physics}. _process, _physics_process and
 * _integrate_forces; functions connected to a per-frame signal (not CONNECT_ONE_SHOT); and _draw when a per-frame
 * function of the script calls queue_redraw() on itself.
 */
export function frameRoots(scan) {
  const frame = new Set(FRAME_ROOTS);
  const physics = new Set(PHYSICS_ROOTS);
  for (const l of scan.lines) {
    if (l.indent < 0 || !/connect\s*\(/.test(l.code)) continue;
    const src = l.raw.slice(0, l.code.length); // the code with its strings (connect("process_frame", ...)), no comment
    for (const m of src.matchAll(FRAME_SIGNAL)) {
      const rest = src.slice(m.index + m[0].length);
      if (/\bCONNECT_ONE_SHOT\b/.test(rest)) continue;
      const c = CALLBACK.exec(rest);
      const name = c?.[1] ?? c?.[2];
      if (!name || name === "func") continue;
      frame.add(name);
      if ((m[1] ?? m[3]) === "physics_frame") physics.add(name);
    }
  }
  if (scan.funcs.some((f) => f.name === "_draw")) {
    const perFrame = reachable(scan, frame, (fn, i) => fn.lines[i].code);
    if (scan.funcs.some((f) => perFrame.has(f.name) && f.lines.some((l) => REDRAW_SELF.test(l.code)))) frame.add("_draw");
  }
  return { frame, physics };
}

/** Functions reachable from `start` through calls in this file; `part(fn, i)` is the code of line i that counts. */
function reachable(scan, start, part) {
  const names = new Set(scan.funcs.map((f) => f.name));
  const out = new Set([...start].filter((n) => names.has(n)));
  for (let grew = true, rounds = 0; grew && rounds++ < 6; ) {
    grew = false;
    for (const f of scan.funcs) {
      if (!out.has(f.name)) continue;
      for (let i = 0; i < f.lines.length; i++) {
        for (const m of part(f, i).matchAll(CALL)) {
          if (names.has(m[1]) && !out.has(m[1])) {
            out.add(m[1]);
            grew = true;
          }
        }
      }
    }
  }
  return out;
}

// Names of functions handed to a Thread or WorkerThreadPool anywhere: thread.start(_run), add_task(w.run.bind(1)),
// start(Callable(self, "_run")). A sleep in those is fine.
function threadEntries(text) {
  if (!/\bThread\b|\bWorkerThreadPool\b/.test(text)) return [];
  const out = [];
  for (const m of text.matchAll(/(?:\.start|\badd_task|\badd_group_task)\(\s*((?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*)/g)) {
    const parts = m[1].split(".").filter((p) => !/^(bind|bindv|unbind|func|self|Callable)$/.test(p));
    if (parts.length) out.push(parts[parts.length - 1]);
  }
  for (const m of text.matchAll(/(?:\.start|\badd_task|\badd_group_task)\(\s*Callable\(\s*[\w.]+\s*,\s*["'](\w+)["']/g)) out.push(m[1]);
  return out;
}

// Calls on variables of a class in this file: `var cfg := ConfigFile.new()` or `cfg: ConfigFile`, then `cfg.load(`.
function instanceCalls(code, pairs) {
  const alts = [];
  for (const [cls, methods] of pairs) {
    const names = new Set();
    for (const m of code.matchAll(new RegExp(`\\b([A-Za-z_]\\w*)\\s*(?::\\s*${cls}\\b|:?=\\s*${cls}\\.new\\(\\))`, "g"))) names.add(m[1]);
    const recv = [...names].map((n) => `\\b${n}`).concat(`\\b${cls}\\.new\\(\\)`);
    alts.push(`(?:${recv.join("|")})\\.(?:${methods})\\(`);
  }
  return new RegExp(alts.join("|"));
}

// Calls that need the physics server's state: with physics/3d/run_on_separate_thread they work only in the physics
// process (space_get_direct_state and body_get_direct_state return null outside the sync window around it).
const PHYSICS_CALL = /\bdirect_space_state\b|\bget_direct_space_state\(|\b(?:space|body)_get_direct_state\(|\bbody_test_motion\(|\.force_(?:raycast|shapecast)_update\(|\.(?:intersect_ray|intersect_shape|intersect_point|cast_motion|collide_shape|get_rest_info)\(|(?<![\w])(?:move_and_slide|move_and_collide|test_move)\(/;
const CS_PHYSICS_CALL = /\bDirectSpaceState\b|\bGetDirectSpaceState\(|\b(?:Space|Body)GetDirectState\(|\bBodyTestMotion\(|\.Force(?:Raycast|Shapecast)Update\(|\.(?:IntersectRay|IntersectShape|IntersectPoint|CastMotion|CollideShape|GetRestInfo)\(|\b(?:MoveAndSlide|MoveAndCollide|TestMove)\(/;
const TWO_D = /2D\b|_2d\b/;
const CS_KEYWORDS = new Set(["if", "for", "foreach", "while", "switch", "catch", "lock", "using", "return", "new", "nameof", "typeof", "sizeof", "when", "fixed"]);

/**
 * Places in the game's scripts (GDScript and C#, third-party addons too) that use the 3D physics state outside the
 * physics process: space and body state, ray and shape queries, RayCast3D/ShapeCast3D forced updates and motion
 * tests in a function that something other than _physics_process, _integrate_forces or a physics_frame callback
 * reaches, or at class level. Cross-script calls are not followed. [{file, line, func, code}]
 */
export function physicsCallsOutsidePhysics(project) {
  const out = [];
  const skip = (f) => f.startsWith("addons/gameoptimizer/") || /(^|\/)(tests?|qa|gut|gdunit4?)\//.test(f);
  for (const f of project.ext(".gd")) {
    const text = skip(f) ? null : project.text(f);
    if (!text || !PHYSICS_CALL.test(text)) continue;
    const scan = scanScript(text);
    if ((scan.toolScript && /extends\s+Editor/.test(text)) || /2D$/.test(scan.extends ?? "")) continue;
    const inPhysics = reachable(scan, frameRoots(scan).physics, (fn, i) => fn.lines[i].code);
    const fromElsewhere = reachable(scan, scan.funcs.map((fn) => fn.name).filter((n) => !inPhysics.has(n)), (fn, i) => fn.lines[i].code);
    for (const l of scan.lines) {
      if (l.indent < 0 || l.func === undefined || !PHYSICS_CALL.test(l.code) || TWO_D.test(l.code)) continue; // l.func undefined: a func line
      if (l.func !== null && inPhysics.has(l.func) && !fromElsewhere.has(l.func)) continue;
      out.push({ file: f, line: l.n, func: l.func, code: l.raw.trim().slice(0, 140) });
    }
  }
  for (const f of project.ext(".cs")) {
    const text = skip(f) ? null : project.text(f);
    if (!text || !CS_PHYSICS_CALL.test(text)) continue;
    let method = null;
    for (const [i, line] of text.split("\n").entries()) {
      const code = line.replace(/\/\/.*$/, "");
      const m = /\b(?:void|bool|int|float|double|Vector[23]|Variant|Godot\.\w+|\w+)\s+(\w+)\s*\([^;]*$/.exec(code);
      if (m && !CS_KEYWORDS.has(m[1])) method = m[1];
      if (!CS_PHYSICS_CALL.test(code) || TWO_D.test(code) || method === "_PhysicsProcess" || method === "_IntegrateForces") continue;
      out.push({ file: f, line: i + 1, func: method, code: line.trim().slice(0, 140) });
    }
  }
  return out;
}

export function analyzeScripts(project, { maxFiles = 4000 } = {}) {
  const hits = new Map(); // rule id → [{file, line, func, code, via}]
  const rootSearch = [];
  const runtimeTextures = [];
  let processScripts = 0;
  let meshBuilders = 0;
  const builders = [];
  // Tests, tools and third-party addons are not the game's frame.
  const files = project.ext(".gd").filter((f) => !/(^|\/)(addons|tests?|qa|tools|gut|gdunit4?)\//.test(f)).slice(0, maxFiles);
  const threadNames = new Set(files.flatMap((f) => threadEntries(project.text(f) ?? "")));
  for (const f of files) {
    const text = project.text(f);
    if (!text) continue;
    const scan = scanScript(text);
    if (scan.toolScript && /extends\s+Editor/.test(text)) continue;
    const roots = frameRoots(scan).frame;
    if (scan.funcs.some((x) => x.name === "_process" || x.name === "_physics_process")) processScripts++;
    const threaded = /WorkerThreadPool|Thread\.new\(\)/.test(text);
    const code = scan.lines.map((l) => l.code).join("\n");
    const ann = new Map(scan.funcs.map((fn) => [fn, annotate(fn)]));
    // Calls from editor-only lines do not make a function part of the game's frame.
    const hot = reachable(scan, roots, (fn, i) => (ann.get(fn)[i].editor ? "" : fn.lines[i].code));
    const frame = reachable(scan, roots, (fn, i) => (ann.get(fn)[i].editor ? "" : ann.get(fn)[i].free));
    const threadFns = reachable(scan, threadNames, (fn, i) => fn.lines[i].code);
    const instance = new Map(RULES.filter((r) => r.instance).map((r) => [r.id, instanceCalls(code, r.instance)]));
    const testScript = TEST_SCRIPT.test(text);
    const mainLoop = MAIN_LOOP_SCRIPT.test(text);
    const physics = SPACE_STATE.test(code);
    // A pool reuses its nodes; a streamer (threaded loads) frees what it loaded on purpose. Neither is churn.
    const reuses = /pool/i.test(code.replace(/WorkerThreadPool/g, "")) || /\bload_threaded_(?:request|get)\(/.test(code);
    const churn = []; // {r, hit, kinds}: hits of rules that need both of their patterns in one script
    for (const fn of scan.funcs) {
      const direct = roots.has(fn.name);
      const isHot = hot.has(fn.name);
      for (const [i, l] of fn.lines.entries()) {
        const s = { isHot, frame: frame.has(fn.name), a: ann.get(fn)[i], threadFns, mainLoop };
        if (/\b(root|get_root\(\)|current_scene)\.find_(child|children)\(/.test(l.code)) rootSearch.push({ file: f, line: l.n, func: fn.name, code: l.raw.trim().slice(0, 140), ...(isHot ? { per_frame: true } : {}) });
        if (/\bImageTexture\.create_from_image\(/.test(l.code)) runtimeTextures.push({ file: f, line: l.n, func: fn.name });
        for (const r of RULES) {
          if (r.scope === "hot" && !isHot) continue;
          if (r.scope === "hot-direct" && !direct) continue;
          if (r.scope === "loop" && (l.loopDepth < 1 || l.smallLoop || /^\s*(for|while)\b/.test(l.code) && l.loopDepth < 1)) continue;
          if (r.scope === "loop" && /^_?(test|debug|bench)/.test(fn.name)) continue;
          if (r.gameOnly && (testScript || s.a.editor || !SCOPES[r.scope](s, r, fn))) continue;
          if (s.a.editor && PER_FRAME.has(r.scope)) continue; // runs in the editor only, not in the game's frames
          if (r.id === "script/physics-query-in-loop" && !physics) continue; // TriangleMesh has an intersect_ray too
          // skipIfGuarded: only code that runs on every call (not under an if, elif, else, match or lambda, nor after
          // a throttling return) counts, so a debug print behind a key press is quiet and one in a loop is not.
          const part = r.scope === "frame" || r.skipIfGuarded ? s.a.free : l.code;
          if (!r.re.test(part) && !instance.get(r.id)?.test(part)) continue;
          // unguardedOnly: only at the top level of the function, by block and not by column (two-space and
          // eight-space indents too): not inside an if, match, loop or lambda block, not the body of a one-line
          // `if x: ...`, a lambda or after a throttling return (all three are left out of `free`).
          if (r.unguardedOnly && (s.a.depth > 0 || !r.re.test(s.a.free))) continue;
          if (r.id === "script/lookup-every-frame" && /@onready|\bvar\s+\w+\s*:?=.*\bif\b/.test(l.code)) continue;
          // A load() in a helper that a per-frame function calls is often a cached lookup: report it apart, lower.
          const id = r.id === "script/load-in-frame" && !direct ? "script/load-reachable-from-frame" : r.id;
          const where = !isHot ? {} : !ANY_FUNCTION.has(r.scope) ? (direct ? {} : { via: "called from a per-frame function" }) : r.gameOnly ? { per_frame: true } : {};
          const hit = { file: f, line: l.n, func: fn.name, code: l.raw.trim().slice(0, 140), ...where };
          if (r.both) {
            churn.push({ r, hit, kinds: r.both.map((re) => re.test(part)) });
            continue;
          }
          if (!hits.has(id)) hits.set(id, []);
          hits.get(id).push(hit);
        }
      }
      // Mesh generation on the main thread.
      if (!threaded && fn.lines.some((l) => /\b(SurfaceTool\.new\(\)|ArrayMesh\.new\(\)|\.add_surface_from_arrays\(|\.commit\()/.test(l.code)) && fn.lines.some((l) => l.loopDepth >= 1)) {
        meshBuilders++;
        if (builders.length < 12) builders.push({ file: f, line: fn.line, func: fn.name });
      }
    }
    // Spawning and freeing in one script's per-frame code is churn.
    for (const r of RULES.filter((x) => x.both)) {
      const mine = churn.filter((c) => c.r === r);
      if (reuses || !r.both.every((_, k) => mine.some((c) => c.kinds[k]))) continue;
      if (!hits.has(r.id)) hits.set(r.id, []);
      hits.get(r.id).push(...mine.map((c) => c.hit));
    }
  }
  const out = [];
  const reach = hits.get("script/load-reachable-from-frame");
  if (reach?.length) {
    const fileCount = new Set(reach.map((h) => h.file)).size;
    out.push({ id: "script/load-reachable-from-frame", severity: "low", category: "hitches", title: `load() in helpers that per-frame functions call (${reach.length} places in ${fileCount} script${fileCount === 1 ? "" : "s"})`, detail: "If the helper runs once and caches its result this is fine. If it can run while the game plays (a new chunk, a new material), the frame waits for the disk: preload the resource or request it with ResourceLoader.load_threaded_request.", evidence: reach.slice(0, 10), metric: { places: reach.length, files: fileCount }, fix: null, risk: "code" });
  }
  for (const r of RULES) {
    const list = hits.get(r.id);
    if (!list || !list.length) continue;
    const fileCount = new Set(list.map((h) => h.file)).size;
    out.push({ id: r.id, severity: r.severity, category: r.category, title: `${r.title} (${list.length} places in ${fileCount} script${fileCount === 1 ? "" : "s"})`, detail: r.detail, evidence: list.slice(0, 10), metric: { places: list.length, files: fileCount }, fix: null, risk: "code" });
  }
  if (rootSearch.length >= 3) {
    const fileCount = new Set(rootSearch.map((h) => h.file)).size;
    const hot = rootSearch.filter((h) => h.per_frame).length;
    out.push({ id: "script/whole-tree-search", severity: hot > 0 ? "high" : "medium", category: "scripts", title: `The whole tree is searched from the root (${rootSearch.length} places in ${fileCount} scripts${hot ? `, ${hot} on per-frame paths` : ""})`, detail: "find_child and find_children from the root visit every node: tens of milliseconds in a large world. The usual trap is \"look it up again if it is missing\": in a scene where the node does not exist the search repeats for ever. Share one reference (an autoload or a group with one member), and retry a failed search at most once every few seconds.", evidence: [...rootSearch.filter((h) => h.per_frame), ...rootSearch.filter((h) => !h.per_frame)].slice(0, 10), metric: { places: rootSearch.length, files: fileCount, per_frame: hot }, fix: null, risk: "code" });
  }
  if (runtimeTextures.length >= 5) {
    const fileCount = new Set(runtimeTextures.map((h) => h.file)).size;
    out.push({ id: "script/textures-made-at-run-time", severity: "medium", category: "memory", title: `Textures are made from images at run time (${runtimeTextures.length} places in ${fileCount} scripts)`, detail: "ImageTexture.create_from_image uploads the image uncompressed, 4 bytes per pixel and usually without mipmaps; Image.compress is an editor function and does nothing in an exported game. For large or many textures that fills VRAM. Bake them: save the image, compress it once with the editor binary (or import it), and load the compressed file. optimizer_census shows how many megabytes they take in the running game.", evidence: runtimeTextures.slice(0, 10), metric: { places: runtimeTextures.length, files: fileCount }, fix: null, risk: "code" });
  }
  if (meshBuilders >= 3) out.push({ id: "script/mesh-built-on-main-thread", severity: "medium", category: "hitches", title: `${meshBuilders} functions build meshes in loops, with no threads in the script`, detail: "Generating geometry (SurfaceTool, ArrayMesh) on the main thread stalls the frame while the world builds or streams. Build the arrays in a WorkerThreadPool task and only assign the finished mesh on the main thread (call_deferred).", evidence: builders, metric: { functions: meshBuilders }, fix: null, risk: "code" });
  if (processScripts >= 200) out.push({ id: "script/many-process-callbacks", severity: "low", category: "scripts", title: `${processScripts} scripts have per-frame callbacks`, detail: "Every instance of each is called every frame, visible or not. Turn processing off for far or hidden objects (set_process(false) from a VisibleOnScreenNotifier3D, or process_mode on a streamed chunk), or move the loop into one manager that updates many objects.", metric: { scripts: processScripts }, fix: null, risk: "code" });
  return { findings: out, scripts: files.length, processScripts };
}
