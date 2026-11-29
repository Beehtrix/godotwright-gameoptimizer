// GDScript rules for main-thread stalls and per-frame waste: each one fires on the bad pattern and stays quiet on the
// same call outside per-frame code, behind a guard, in comments and strings, in threads, tools and tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Project } from "../src/project.mjs";
import { analyzeScripts } from "../src/analyze/scripts.mjs";
import { call } from "./helpers.mjs";

const NEW_IDS = ["script/gpu-readback-every-frame", "script/file-io-every-frame", "script/delay-in-game-code", "script/connect-every-frame", "script/timer-every-frame", "script/spawn-free-churn", "script/physics-query-in-loop", "script/image-pixel-loop"];

/** A Godot project in a temp dir with these scripts (path → source); returns the script findings by id. */
function scripts(files) {
  const dir = mkdtempSync(join(tmpdir(), "go-scripts-"));
  try {
    writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="rules"\n');
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return new Map(analyzeScripts(new Project(dir)).findings.map((f) => [f.id, f]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const gd = (...lines) => lines.join("\n") + "\n";
const quiet = (ids, id, why) => assert.ok(!ids.has(id), `${id} should be quiet: ${why}\n${JSON.stringify(ids.get(id)?.evidence)}`);

test("script/gpu-readback-every-frame: get_image and texture reads in per-frame code", () => {
  const bad = scripts({
    "minimap.gd": gd(
      "extends Node3D",
      "var _rid: RID",
      "",
      "func _process(_delta: float) -> void:",
      "\tvar img := get_viewport().get_texture().get_image()",
      "\tif get_viewport().get_texture().get_image().is_empty(): return",
      "\t_sample()",
      "",
      "func _sample() -> void:",
      "\tvar data := RenderingServer.texture_2d_get(_rid)",
    ),
  });
  const f = bad.get("script/gpu-readback-every-frame");
  assert.equal(f.severity, "high");
  assert.equal(f.metric.places, 3, "the condition of an if runs every frame");
  assert.match(f.title, /\(3 places in 1 script\)/);
  assert.equal(f.evidence[2].via, "called from a per-frame function");
  assert.equal(f.fix, null);

  const good = scripts({
    "shots.gd": gd(
      "extends Node3D",
      "var noise := FastNoiseLite.new()",
      "",
      "func _ready() -> void:",
      "\tvar img := get_viewport().get_texture().get_image()",
      "",
      "func _unhandled_input(event: InputEvent) -> void:",
      "\tif event.is_action_pressed(\"screenshot\"):",
      "\t\tget_viewport().get_texture().get_image().save_png(\"user://shot.png\")",
      "",
      "func _process(_delta: float) -> void:",
      "\tif Input.is_action_just_pressed(\"shot\"):",
      "\t\t_grab()",
      "\tif Input.is_action_just_pressed(\"shot2\"): get_viewport().get_texture().get_image().save_png(\"user://b.png\")",
      "\t# var img := get_viewport().get_texture().get_image()",
      "\tvar label := \"get_image() every frame is slow\"",
      "\tvar n := noise.get_image(64, 64)",
      "",
      "func _grab() -> void:",
      "\tvar img := get_viewport().get_texture().get_image()",
    ),
  });
  quiet(good, "script/gpu-readback-every-frame", "on a key press, in _ready, a comment, a string, Noise.get_image");
  quiet(good, "script/file-io-every-frame", "a screenshot saved on a key press");
});

test("script/file-io-every-frame: FileAccess, JSON and ConfigFile in per-frame code", () => {
  const bad = scripts({
    "save.gd": gd(
      "extends Node3D",
      "",
      "func _physics_process(_delta: float) -> void:",
      "\tvar data = JSON.parse_string(FileAccess.get_file_as_string(\"res://data/config.json\"))",
      "\t_save()",
      "",
      "func _save() -> void:",
      "\tvar cfg := ConfigFile.new()",
      "\tcfg.set_value(\"player\", \"x\", position.x)",
      "\tcfg.save(\"user://player.cfg\")",
    ),
  });
  const f = bad.get("script/file-io-every-frame");
  assert.equal(f.severity, "high");
  assert.deepEqual(f.evidence.map((e) => e.line), [4, 10]);

  const good = scripts({
    "save.gd": gd(
      "extends Node3D",
      "var _config: Dictionary",
      "var _t := 0.0",
      "",
      "func _ready() -> void:",
      "\t_config = JSON.parse_string(FileAccess.get_file_as_string(\"res://data/config.json\"))",
      "",
      "func _process(delta: float) -> void:",
      "\tif Input.is_action_just_pressed(\"save\"):",
      "\t\t_save()",
      "\tvar later := func(): return FileAccess.get_file_as_string(\"user://notes.txt\")",
      "\tvar on_quit := func():",
      "\t\tResourceSaver.save(Resource.new(), \"user://state.tres\")",
      "\t_t += delta",
      "\tif _t < 5.0:",
      "\t\treturn",
      "\t_t = 0.0",
      "\t_save()  # autosave every five seconds",
      "",
      "func _save() -> void:",
      "\tvar cfg := ConfigFile.new()",
      "\tcfg.save(\"user://player.cfg\")",
      "\tvar json := JSON.new()",
      "\tjson.parse(\"{}\")",
    ),
    "menu.gd": gd(
      "extends Control",
      "",
      "func _process(_delta: float) -> void:",
      "\tvar hint := \"FileAccess.open() each frame\"  # FileAccess.open(path, FileAccess.READ)",
      "\tvar ok := FileAccess.file_exists(\"user://save.cfg\")",
    ),
  });
  quiet(good, "script/file-io-every-frame", "loaded in _ready, saved on a key press or after a throttling return");

  // The same instance call reached every frame is found, and ConfigFile.load on a typed member too.
  const typed = scripts({
    "prefs.gd": gd(
      "extends Node",
      "var prefs: ConfigFile",
      "",
      "func _process(_delta: float) -> void:",
      "\tprefs.load(\"user://prefs.cfg\")",
    ),
  });
  assert.equal(typed.get("script/file-io-every-frame").metric.places, 1);
});

test("script/delay-in-game-code: OS.delay_msec on the main thread, quiet in threads and tools", () => {
  const bad = scripts({
    "splash.gd": gd(
      "extends Node",
      "",
      "func _ready() -> void:",
      "\tOS.delay_msec(500)",
      "",
      "func _process(_delta: float) -> void:",
      "\tif Input.is_action_pressed(\"wait\"):",
      "\t\tOS.delay_usec(100)",
    ),
  });
  const f = bad.get("script/delay-in-game-code");
  assert.equal(f.severity, "high");
  assert.equal(f.metric.places, 2, "a delay anywhere on the main thread freezes the game, guarded or not");
  assert.equal(f.evidence.find((e) => e.func === "_process").per_frame, true);

  const good = scripts({
    "worker.gd": gd(
      "extends Node",
      "var _thread := Thread.new()",
      "var _other := Thread.new()",
      "var helper: Node",
      "",
      "func _ready() -> void:",
      "\t_thread.start(_worker)",
      "\tWorkerThreadPool.add_task(_poll.bind(3))",
      "\t_other.start(Callable(self, \"_named\"))",
      "\tThread.new().start(helper.run)",
      "\t_other.start(func():",
      "\t\tOS.delay_msec(5)",
      "\t)",
      "",
      "func _worker() -> void:",
      "\twhile true:",
      "\t\tOS.delay_msec(10)",
      "\t\t_step()",
      "",
      "func _step() -> void:",
      "\tOS.delay_usec(50)",
      "",
      "func _poll(n: int) -> void:",
      "\tOS.delay_msec(n)",
      "",
      "func _named() -> void:",
      "\tOS.delay_msec(1)",
      "",
      "func _process(_delta: float) -> void:",
      "\tvar s := \"OS.delay_msec(16)\"  # OS.delay_msec(16)",
    ),
    "helper.gd": gd("extends Node", "", "func run() -> void:", "\tOS.delay_msec(2)"),
    "tool_main.gd": gd("extends SceneTree", "", "func _init() -> void:", "\tOS.delay_msec(100)", "\tquit()"),
    "gizmo.gd": gd("@tool", "extends Node3D", "", "func _ready() -> void:", "\tif Engine.is_editor_hint():", "\t\tOS.delay_msec(10)"),
  });
  quiet(good, "script/delay-in-game-code", "thread entries (by name, bind, Callable, another script), a thread lambda, a SceneTree tool, an editor block");
});

test("script/connect-every-frame: connect() in per-frame code, quiet when guarded with is_connected", () => {
  const bad = scripts({
    "hits.gd": gd(
      "extends Area3D",
      "@onready var timer: Timer = $Timer",
      "",
      "func _physics_process(_delta: float) -> void:",
      "\tfor body in get_overlapping_bodies():",
      "\t\tbody.died.connect(_on_died)",
      "\ttimer.timeout.connect(func(): print(\"x\"))",
      "",
      "func _on_died() -> void:",
      "\tpass",
    ),
  });
  const f = bad.get("script/connect-every-frame");
  assert.equal(f.severity, "medium");
  assert.deepEqual(f.evidence.map((e) => e.line), [6, 7]);

  const good = scripts({
    "hits.gd": gd(
      "extends Area3D",
      "var peer := StreamPeerTCP.new()",
      "",
      "func _ready() -> void:",
      "\tbody_entered.connect(_on_body)",
      "",
      "func _physics_process(_delta: float) -> void:",
      "\tfor body in get_overlapping_bodies():",
      "\t\tif not body.died.is_connected(_on_died):",
      "\t\t\tbody.died.connect(_on_died)",
      "\tif body_entered.is_connected(_on_body):",
      "\t\tbody_entered.disconnect(_on_body)",
      "\tpeer.connect_to_host(\"127.0.0.1\", 9000)",
      "\tvar s := \"x.connect(y)\"",
      "",
      "func _on_body(_b: Node) -> void:",
      "\tpass",
      "",
      "func _on_died() -> void:",
      "\tpass",
    ),
  });
  quiet(good, "script/connect-every-frame", "connect in _ready, behind is_connected, disconnect, connect_to_host");
});

test("script/timer-every-frame: create_timer and Timer.new() every frame, quiet behind a cooldown", () => {
  const bad = scripts({
    "blink.gd": gd(
      "extends Sprite2D",
      "",
      "func _process(_delta: float) -> void:",
      "\tvar t := Timer.new()",
      "\tawait get_tree().create_timer(0.5).timeout",
      "\tvisible = not visible",
    ),
  });
  assert.equal(bad.get("script/timer-every-frame").metric.places, 2);

  const good = scripts({
    "gun.gd": gd(
      "extends Node3D",
      "var _can_fire := true",
      "",
      "func _ready() -> void:",
      "\tvar t := Timer.new()",
      "\tadd_child(t)",
      "",
      "func _process(_delta: float) -> void:",
      "\tif _can_fire and Input.is_action_pressed(\"fire\"):",
      "\t\t_can_fire = false",
      "\t\tawait get_tree().create_timer(0.2).timeout",
      "\t\t_can_fire = true",
    ),
  });
  quiet(good, "script/timer-every-frame", "a Timer made in _ready, create_timer behind a cooldown");
});

test("script/spawn-free-churn: one script that instantiates and frees on per-frame paths", () => {
  const gun = (extra = []) => gd(
    "extends Node3D",
    "const BULLET := preload(\"res://bullet.tscn\")",
    "var _live: Array[Node3D] = []",
    ...extra,
    "",
    "func _process(_delta: float) -> void:",
    "\tif Input.is_action_pressed(\"fire\"):",
    "\t\tvar b := BULLET.instantiate()",
    "\t\tadd_child(b)",
    "\t\t_live.append(b)",
    "\tfor b in _live:",
    "\t\tif b.position.length() > 100.0:",
    "\t\t\tb.queue_free()",
  );
  const f = scripts({ "gun.gd": gun() }).get("script/spawn-free-churn");
  assert.equal(f.severity, "medium");
  assert.deepEqual(f.evidence.map((e) => e.line), [7, 12]);

  const good = scripts({
    "pooled_gun.gd": gun(["var _pool: Array[Node3D] = []"]),
    "enemy.gd": gd(
      "extends CharacterBody3D",
      "const FX := preload(\"res://fx.tscn\")",
      "var hp := 3",
      "",
      "func _physics_process(_delta: float) -> void:",
      "\tif hp <= 0:",
      "\t\tget_parent().add_child(FX.instantiate())",
      "\t\tqueue_free()",
    ),
    "level.gd": gd(
      "extends Node3D",
      "const ROCK := preload(\"res://rock.tscn\")",
      "",
      "func _ready() -> void:",
      "\tadd_child(ROCK.instantiate())",
      "",
      "func _process(_delta: float) -> void:",
      "\tif Input.is_action_just_pressed(\"clear\"):",
      "\t\tget_child(0).queue_free()",
    ),
    "chunks.gd": gd(
      "extends Node3D",
      "",
      "func _process(_delta: float) -> void:",
      "\tif ResourceLoader.load_threaded_get_status(\"res://c.tscn\") == ResourceLoader.THREAD_LOAD_LOADED:",
      "\t\tadd_child((ResourceLoader.load_threaded_get(\"res://c.tscn\") as PackedScene).instantiate())",
      "\tif get_child_count() > 9:",
      "\t\tget_child(0).queue_free()",
    ),
  });
  quiet(good, "script/spawn-free-churn", "a pool, an enemy freeing itself, spawn in _ready, a streamer");
});

test("script/physics-query-in-loop: space queries in loops on per-frame paths", () => {
  const bad = scripts({
    "sight.gd": gd(
      "extends Node3D",
      "var enemies: Array[Node3D] = []",
      "",
      "func _physics_process(_delta: float) -> void:",
      "\tvar space := get_world_3d().direct_space_state",
      "\tfor e in enemies:",
      "\t\tvar q := PhysicsRayQueryParameters3D.create(global_position, e.global_position)",
      "\t\tvar hit := space.intersect_ray(q)",
    ),
  });
  const f = bad.get("script/physics-query-in-loop");
  assert.equal(f.severity, "medium");
  assert.equal(f.category, "physics");
  assert.equal(f.evidence[0].line, 8);

  const good = scripts({
    "car.gd": gd(
      "extends Node3D",
      "var targets: Array[Node3D] = []",
      "",
      "func _physics_process(_delta: float) -> void:",
      "\tvar space := get_world_3d().direct_space_state",
      "\tvar hit := space.intersect_ray(PhysicsRayQueryParameters3D.create(global_position, Vector3.DOWN * 10.0))",
      "\tfor i in range(4):",
      "\t\tspace.intersect_ray(PhysicsRayQueryParameters3D.create(global_position, Vector3.DOWN))",
      "",
      "func _ready() -> void:",
      "\tvar space := get_world_3d().direct_space_state",
      "\tfor t in targets:",
      "\t\tspace.intersect_ray(PhysicsRayQueryParameters3D.create(global_position, t.global_position))",
    ),
    "pick.gd": gd(
      "extends Node3D",
      "var tris := TriangleMesh.new()",
      "var rays: Array[Vector3] = []",
      "",
      "func _process(_delta: float) -> void:",
      "\tfor r in rays:",
      "\t\ttris.intersect_ray(global_position, r)",
    ),
  });
  quiet(good, "script/physics-query-in-loop", "one query, four wheel rays, a loop in _ready, TriangleMesh");
});

test("script/image-pixel-loop: get_pixel/set_pixel in nested loops, any function", () => {
  const bad = scripts({
    "paint.gd": gd(
      "extends Sprite2D",
      "var img := Image.create(512, 512, false, Image.FORMAT_RGBA8)",
      "",
      "func _ready() -> void:",
      "\tfor y in img.get_height():",
      "\t\tfor x in img.get_width():",
      "\t\t\timg.set_pixel(x, y, Color(randf(), 0.0, 0.0))",
      "",
      "func _process(_delta: float) -> void:",
      "\tfor y in range(256):",
      "\t\tfor x in range(256):",
      "\t\t\tvar c := img.get_pixel(x, y)",
    ),
  });
  const f = bad.get("script/image-pixel-loop");
  assert.equal(f.severity, "medium");
  assert.deepEqual(f.evidence.map((e) => [e.line, e.per_frame ?? false]), [[7, false], [12, true]]);

  const good = scripts({
    "icon.gd": gd(
      "extends Sprite2D",
      "var img := Image.create(16, 16, false, Image.FORMAT_RGBA8)",
      "",
      "func _ready() -> void:",
      "\tfor y in range(16):",
      "\t\tfor x in range(16):",
      "\t\t\timg.set_pixel(x, y, Color.WHITE)",
      "\tfor x in img.get_width():",
      "\t\timg.set_pixel(x, 0, Color.RED)",
      "\tvar c := img.get_pixel(0, 0)",
      "\t# for y in h: for x in w: img.get_pixel(x, y)",
    ),
  });
  quiet(good, "script/image-pixel-loop", "a 16x16 icon, one row, a single pixel, a comment");
});

test("new script rules skip test folders, GUT suites, editor plugins and editor-only blocks", () => {
  const body = [
    "",
    "func _process(_delta: float) -> void:",
    "\tvar img := get_viewport().get_texture().get_image()",
    "\tvar f := FileAccess.open(\"user://log.txt\", FileAccess.READ)",
    "\tOS.delay_msec(1)",
    "\tvisibility_changed.connect(_on_v)",
    "\tvar t := Timer.new()",
    "",
    "func _on_v() -> void:",
    "\tpass",
  ];
  const ids = scripts({
    "test/test_frame.gd": gd("extends Node", ...body),
    "game/frame_suite.gd": gd("extends GutTest", ...body),
    "game/frame_plugin.gd": gd("@tool", "extends EditorPlugin", ...body),
    "game/editor_only.gd": gd(
      "@tool",
      "extends Node",
      "",
      "func _process(_delta: float) -> void:",
      "\tif Engine.is_editor_hint():",
      "\t\tvar img := get_viewport().get_texture().get_image()",
      "\t\tOS.delay_msec(1)",
    ),
  });
  for (const id of NEW_IDS) quiet(ids, id, "tests, tools and editor code are not the game's frame");
});

test("the new script rules reach optimizer_audit and optimizer_explain, and the old ones stay", () => {
  const dir = mkdtempSync(join(tmpdir(), "go-scripts-"));
  try {
    writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="rules"\n');
    writeFileSync(join(dir, "hud.gd"), gd(
      "extends Node",
      "@onready var label: Label = $Label",
      "",
      "func _process(_delta: float) -> void:",
      "\tvar img := get_viewport().get_texture().get_image()",
      "\tOS.delay_msec(2)",
      "\tvar node := get_node(\"../Player\")",
    ));
    const audit = call("optimizer_audit", { project: dir, detail: "full" });
    const ids = new Map(audit.findings.map((f) => [f.id, f]));
    for (const id of ["script/gpu-readback-every-frame", "script/delay-in-game-code", "script/lookup-every-frame"]) {
      const f = ids.get(id);
      assert.ok(f, `missing ${id}`);
      for (const k of ["severity", "category", "title", "detail", "evidence", "metric"]) assert.ok(f[k] !== undefined, `${id}.${k}`);
      assert.match(f.title, /\(1 places in 1 script\)$/);
      assert.equal(f.risk, "code");
    }
    for (const id of NEW_IDS) assert.notEqual(call("optimizer_explain", { topic: id }).found, false, id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- script/text-set-every-frame (unguardedOnly): blocks, not columns -------------------------------------------------

const TEXT = "script/text-set-every-frame";
const hud = (...body) => ({ "hud.gd": gd("extends Node", "var label: Label", "var changed := false", "", ...body) });
const lines = (ids) => ids.get(TEXT)?.evidence.map((e) => e.line) ?? [];

test("script/text-set-every-frame: at the top level of _process whatever the indent; quiet inside any block", () => {
  // Tabs, two spaces and eight spaces: the top-level assignment is reported every time.
  for (const [indent, name] of [["\t", "tabs"], ["  ", "two spaces"], ["        ", "eight spaces"]]) {
    const ids = scripts(hud("func _process(_delta: float) -> void:", `${indent}label.text = str(Engine.get_frames_drawn())`));
    assert.deepEqual(lines(ids), [6], name);
  }
  // A one-line function body is its top level too.
  assert.deepEqual(lines(scripts(hud("func _process(_delta: float) -> void: label.text = \"x\""))), [5]);

  // Inside an if, else, match branch, loop or lambda block it is guarded, whatever the indent (two spaces put an
  // if body where a tab-indented top level would be; eight spaces put the top level where an if body would be).
  const guarded = [
    ["two-space if", ["func _process(_delta: float) -> void:", "  if changed:", "    label.text = \"x\""]],
    ["eight-space if", ["func _process(_delta: float) -> void:", "        if changed:", "                label.text = \"x\""]],
    ["one-line if", ["func _process(_delta: float) -> void:", "\tif changed: label.text = \"x\""]],
    ["else", ["func _process(_delta: float) -> void:", "\tif not changed:", "\t\tpass", "\telse:", "\t\tlabel.text = \"x\""]],
    ["one-line else", ["func _process(_delta: float) -> void:", "\tif not changed: pass", "\telse: label.text = \"x\""]],
    ["match", ["func _process(_delta: float) -> void:", "\tmatch changed:", "\t\ttrue:", "\t\t\tlabel.text = \"x\""]],
    ["for", ["func _process(_delta: float) -> void:", "\tfor i in 3:", "\t\tlabel.text = str(i)"]],
    ["while", ["func _process(_delta: float) -> void:", "\twhile changed:", "\t\tlabel.text = \"x\"", "\t\tchanged = false"]],
    ["lambda", ["func _process(_delta: float) -> void:", "\tvar set_it := func() -> void:", "\t\tlabel.text = \"x\"", "\tset_it.call()"]],
    ["one-line lambda", ["func _process(_delta: float) -> void:", "\tvar set_it := func() -> void: label.text = \"x\"", "\tset_it.call()"]],
    // A condition over two lines whose continuation sits at the body's indent: the body is still inside the if.
    ["two-line if", ["func _process(_delta: float) -> void:", "\tif (changed", "\t\tand label != null):", "\t\tlabel.text = \"x\""]],
    ["backslash if", ["func _process(_delta: float) -> void:", "\tif changed and \\", "\t\tlabel != null:", "\t\tlabel.text = \"x\""]],
  ];
  for (const [name, body] of guarded) quiet(scripts(hud(...body)), TEXT, name);

  // After the block, at the top level again: reported, and only that line.
  const after = scripts(hud("func _process(_delta: float) -> void:", "  if changed:", "    label.text = \"a\"", "  label.text = \"b\""));
  assert.deepEqual(lines(after), [8]);
  const afterTwoLine = scripts(hud("func _process(_delta: float) -> void:", "\tif (changed", "\t\tand label != null):", "\t\tlabel.text = \"a\"", "\tlabel.text = \"b\""));
  assert.deepEqual(lines(afterTwoLine), [9]);
});

test("a condition over several lines guards its body for the every-frame rules too, and a loop header over lines is a loop", () => {
  // Before: the continuation line opened no if block, so the body counted as code that runs on every call.
  const ids = scripts({
    "save.gd": gd(
      "extends Node",
      "var dirty := false",
      "",
      "func _process(_delta: float) -> void:",
      "\tif (dirty",
      "\t\t\tand Engine.get_frames_drawn() > 10):",
      "\t\tvar f := FileAccess.open(\"user://save.dat\", FileAccess.WRITE)",
    ),
  });
  quiet(ids, "script/file-io-every-frame", "the open is under an if whose condition takes two lines");
  const bad = scripts({ "save.gd": gd("extends Node", "", "func _process(_delta: float) -> void:", "\tvar f := FileAccess.open(\"user://save.dat\", FileAccess.WRITE)") });
  assert.ok(bad.has("script/file-io-every-frame"), "and at the top level it is reported");

  // Nested loops whose outer header takes two lines still multiply: 256 x 256 set_pixel calls.
  const pixels = scripts({
    "paint.gd": gd(
      "extends Node",
      "",
      "func paint(img: Image) -> void:",
      "\tfor x in range(",
      "\t\t\t256):",
      "\t\tfor y in range(256):",
      "\t\t\timg.set_pixel(x, y, Color.RED)",
    ),
  });
  assert.ok(pixels.has("script/image-pixel-loop"), JSON.stringify([...pixels.keys()]));
});

test("the script rules count loop iterations with the reader's loopBound", async () => {
  const { loopBound } = await import("../src/godot/gdscript.mjs");
  const { readFileSync } = await import("node:fs");
  assert.deepEqual(["for i in 8:", "\tfor i in range(64):", "for i in range(2, 10):  ", "for i in range(0, 10, 2):", "for c in cells:"].map(loopBound), [8, 64, 8, 5, Infinity]);
  const src = readFileSync(new URL("../src/analyze/scripts.mjs", import.meta.url), "utf8");
  assert.match(src, /import \{[^}]*\bloopBound\b[^}]*\} from "\.\.\/godot\/gdscript\.mjs"/);
  assert.doesNotMatch(src, /function loopBound\b/, "one copy, in src/godot/gdscript.mjs");
  // 64 x 64 set_pixel calls are under the rule's 16384; 256 x 256 are over it.
  const small = scripts({ "p.gd": gd("extends Node", "", "func paint(img: Image) -> void:", "\tfor x in range(64):", "\t\tfor y in 64:", "\t\t\timg.set_pixel(x, y, Color.RED)") });
  quiet(small, "script/image-pixel-loop", "4096 calls");
  const large = scripts({ "p.gd": gd("extends Node", "", "func paint(img: Image) -> void:", "\tfor x in range(256):", "\t\tfor y in 256:", "\t\t\timg.set_pixel(x, y, Color.RED)") });
  assert.ok(large.has("script/image-pixel-loop"), "65536 calls");
});
