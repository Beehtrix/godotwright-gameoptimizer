// The origin fix (a GOOrigin floating-origin node under the world scene's root) and the contract between GOOrigin and
// GOStreamer, without Godot: what the fix adds, what it leaves byte for byte, that a second run changes nothing and
// that undo gives every byte back. The kit itself runs in test/godot/selftest (GO_TEST_GODOT=1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { call, read, snapshot, demo } from "./helpers.mjs";
import { ResourceFile } from "../src/godot/tscn.mjs";
import { Project } from "../src/project.mjs";
import { undo } from "../src/journal.mjs";
import { hasOrigin } from "../src/fix/origin.mjs";
import { analyzeCensus } from "../src/census.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const KIT = join(here, "..", "runtime", "addons", "gameoptimizer");
const SCENE = "levels/world.tscn";

const WORLD = `[gd_scene load_steps=3 format=3 uid="uid://b2world"]

[ext_resource type="Script" path="res://player.gd" id="1_pl"]

[sub_resource type="BoxMesh" id="BoxMesh_1"]
size = Vector3(4, 1, 4)

; a comment the fix must keep
[node name="World" type="Node3D"]

[node name="Ground" type="MeshInstance3D" parent="."]
mesh = SubResource("BoxMesh_1")

[node name="Player" type="CharacterBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 9000, 0, 12)
script = ExtResource("1_pl")

[node name="Camera" type="Camera3D" parent="Player"]

[connection signal="ready" from="Player" to="." method="_on_ready"]
`;

/** A project with these files (path → text), with the runtime kit installed unless `install` is false. */
function project(files, { install = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-origin-"));
  writeFileSync(join(dir, "project.godot"), `config_version=5\n\n[application]\n\nconfig/name="Origin Test"\nrun/main_scene="res://${SCENE}"\n`);
  writeFileSync(join(dir, "player.gd"), "extends CharacterBody3D\n");
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  if (install) call("optimizer_fix", { project: dir, fix: "install" });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const origin = (dir, args = {}) => call("optimizer_fix", { project: dir, fix: "origin", scene: SCENE, ...args });

/** The GOOrigin node sections of a scene, with the path of the script each one runs. */
function originNodes(text) {
  const f = new ResourceFile(text);
  return f.nodes
    .filter((s) => s.get("script")?.$ === "ExtResource" && f.ext.get(String(s.get("script").args[0]))?.attrs.path === "res://addons/gameoptimizer/go_origin.gd")
    .map((s) => ({ section: s, path: ResourceFile.nodePath(s), parent: s.attrs.parent, type: s.attrs.type, name: s.attrs.name }));
}

test("origin: needs the runtime kit, and says so without writing anything", () => {
  const d = project({ [SCENE]: WORLD }, { install: false });
  try {
    const before = snapshot(d.dir);
    assert.throws(() => origin(d.dir), (e) => /install/.test(e.message) && /go_origin\.gd/.test(e.message));
    assert.deepEqual(snapshot(d.dir), before);
  } finally {
    d.cleanup();
  }
});

test("origin: one GOOrigin node under the root, every other section byte for byte; a second run changes nothing; undo restores every byte", () => {
  const d = project({ [SCENE]: WORLD });
  try {
    const before = snapshot(d.dir);
    const dry = origin(d.dir, { dry_run: true });
    assert.equal(dry.result.added, 1);
    assert.deepEqual(dry.files_changed, [SCENE]);
    assert.deepEqual(snapshot(d.dir), before, "a dry run writes nothing");

    const r = origin(d.dir);
    assert.equal(r.scene, SCENE);
    assert.equal(r.result.added, 1);
    assert.equal(r.result.node, "GOOrigin");
    assert.equal(r.result.threshold, 2000);
    assert.deepEqual(r.files_changed, [SCENE]);
    assert.deepEqual(r.files_created, []);
    const text = read(d.dir, SCENE);
    const nodes = originNodes(text);
    assert.equal(nodes.length, 1);
    assert.deepEqual([nodes[0].parent, nodes[0].type, nodes[0].name], [".", "Node", "GOOrigin"]);
    assert.ok(!nodes[0].section.has("threshold"), "the default threshold is not written");
    // Exactly one node and one resource more; every original section but the header is there as it was.
    const was = new ResourceFile(WORLD);
    const now = new ResourceFile(text);
    assert.equal(now.nodes.length, was.nodes.length + 1);
    assert.equal(now.ext.size, was.ext.size + 1);
    assert.equal(now.sub.size, was.sub.size);
    for (const s of was.sections.filter((x) => x.tag !== "gd_scene")) assert.ok(text.includes(s.raw), `kept byte for byte: ${s.headerRaw ?? "(preamble)"}`);
    assert.match(text, /^\[gd_scene load_steps=4 format=3 uid="uid:\/\/b2world"\]/, "load_steps counts the script");
    // The node comes after every node and before the connections (sections that must stay below the nodes).
    assert.ok(text.indexOf('[node name="GOOrigin"') > text.indexOf('[node name="Camera"') && text.indexOf('[node name="GOOrigin"') < text.indexOf("[connection"));
    // The ext_resource comes before the sub_resources, as Godot writes them.
    assert.ok(text.indexOf("go_origin.gd") < text.indexOf("[sub_resource"));

    const again = origin(d.dir);
    assert.equal(again.result.added, 0);
    assert.deepEqual([again.files_changed, again.files_created], [[], []], "a second run changes nothing");
    assert.match(again.result.message, /already has a GOOrigin node \(GOOrigin\)/);

    assert.equal(call("optimizer_undo", { project: d.dir }).undone, r.journal);
    assert.deepEqual(snapshot(d.dir), before, "undo restores every byte");
  } finally {
    d.cleanup();
  }
});

test("origin: a threshold is written as a float, kept on a run without one, and changed in place on a run with another", () => {
  const d = project({ [SCENE]: WORLD });
  try {
    const before = snapshot(d.dir);
    const r = origin(d.dir, { threshold: 1500 });
    assert.equal(r.result.threshold, 1500);
    assert.match(read(d.dir, SCENE), /\[node name="GOOrigin" type="Node" parent="\."\]\nscript = ExtResource\("go_1"\)\nthreshold = 1500\.0\n/);
    assert.deepEqual(origin(d.dir, { threshold: 1500 }).files_changed, [], "the same threshold again changes nothing");
    assert.deepEqual(origin(d.dir).files_changed, [], "a run without a threshold leaves the one there");
    const added = read(d.dir, SCENE);
    const changed = origin(d.dir, { threshold: 4000.5 });
    assert.equal(changed.result.updated, 1);
    assert.equal(changed.result.added, 0);
    assert.equal(read(d.dir, SCENE), added.replace("threshold = 1500.0", "threshold = 4000.5"), "only that line changed");
    call("optimizer_undo", { project: d.dir });
    call("optimizer_undo", { project: d.dir });
    assert.deepEqual(snapshot(d.dir), before);
  } finally {
    d.cleanup();
  }
});

test("origin: a GOOrigin added by hand (by uid, any name, below another node) counts; it is not added twice", () => {
  const byHand = WORLD.replace('[ext_resource type="Script" path="res://player.gd" id="1_pl"]', '[ext_resource type="Script" path="res://player.gd" id="1_pl"]\n[ext_resource type="Script" uid="uid://gorigin" path="res://addons/gameoptimizer/go_origin.gd" id="2_or"]').replace("load_steps=3", "load_steps=4") + '\n[node name="Shifter" type="Node" parent="Player"]\nscript = ExtResource("2_or")\n';
  const d = project({ [SCENE]: byHand });
  try {
    const before = snapshot(d.dir);
    const r = origin(d.dir);
    assert.equal(r.result.added, 0);
    assert.equal(r.result.node, "Player/Shifter");
    assert.deepEqual(snapshot(d.dir), before);
  } finally {
    d.cleanup();
  }
});

test("origin: a root child already named GOOrigin keeps its name; CRLF stays CRLF; an inherited root works", () => {
  const crlf = WORLD.replace('[node name="Ground"', '[node name="GOOrigin" type="Node3D" parent="."]\n\n[node name="Ground"').replace(/\n/g, "\r\n");
  const d = project({ [SCENE]: crlf, "levels/base.tscn": '[gd_scene format=3]\n\n[node name="Base" type="Node3D"]\n', "levels/child.tscn": '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://levels/base.tscn" id="1"]\n\n[node name="Child" instance=ExtResource("1")]\n' });
  try {
    const r = origin(d.dir);
    assert.equal(r.result.node, "GOOrigin2");
    const text = read(d.dir, SCENE);
    assert.ok(!/[^\r]\n/.test(text), "every line ending is still CRLF");
    assert.match(text, /\[node name="GOOrigin2" type="Node" parent="\."\]\r\nscript = ExtResource\("go_1"\)\r\n/);
    const inherited = call("optimizer_fix", { project: d.dir, fix: "origin", scene: "levels/child.tscn" });
    assert.equal(inherited.result.added, 1);
    assert.match(read(d.dir, "levels/child.tscn"), /\[node name="GOOrigin" type="Node" parent="\."\]/);
  } finally {
    d.cleanup();
  }
});

test("origin: refuses a 2D root and a threshold that is not above 0, and writes nothing", () => {
  const d = project({ [SCENE]: WORLD, "ui/menu.tscn": '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n', "levels/flat.tscn": '[gd_scene format=3]\n\n[node name="Flat" type="Node2D"]\n' });
  try {
    const before = snapshot(d.dir);
    for (const scene of ["ui/menu.tscn", "levels/flat.tscn"]) assert.throws(() => call("optimizer_fix", { project: d.dir, fix: "origin", scene }), /3D world/);
    for (const threshold of [0, -5]) assert.throws(() => origin(d.dir, { threshold }), /threshold/);
    assert.throws(() => origin(d.dir, { threshold: "far" }), /threshold/);
    assert.deepEqual(snapshot(d.dir), before);
  } finally {
    d.cleanup();
  }
});

test("origin: undo of install is refused while a scene runs go_origin.gd", () => {
  const d = project({ [SCENE]: WORLD }, { install: false });
  try {
    const install = call("optimizer_fix", { project: d.dir, fix: "install" });
    const fix = origin(d.dir);
    assert.ok(existsSync(join(d.dir, "addons/gameoptimizer/go_origin.gd")), "install copies go_origin.gd");
    const refused = undo(new Project(d.dir), install.journal);
    assert.equal(refused.undone, null);
    assert.match(refused.message, /go_origin\.gd/);
    assert.equal(undo(new Project(d.dir)).undone, fix.journal);
    assert.equal(undo(new Project(d.dir)).undone, install.journal);
  } finally {
    d.cleanup();
  }
});

test("origin: the demo world gets its GOOrigin in the scene the tools pick", () => {
  const d = demo({ trees: 20, rocks: 10, houses: 2, lamps: 1, fences: 4, extent: 200, textureSize: 16 });
  try {
    call("optimizer_fix", { project: d.dir, fix: "install" });
    const r = call("optimizer_fix", { project: d.dir, fix: "origin" });
    assert.equal(r.result.added, 1);
    assert.ok(r.scene.endsWith(".tscn"));
    const nodes = originNodes(read(d.dir, r.scene));
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].parent, ".");
  } finally {
    d.cleanup();
  }
});

test("hasOrigin: true once the scene runs GOOrigin or a game script adds it; not for the kit, a comment or another scene", () => {
  const d = project({ [SCENE]: WORLD, "levels/other.tscn": '[gd_scene format=3]\n\n[node name="Other" type="Node3D"]\n', "notes.gd": "extends Node\n# TODO: try GOOrigin here, see go_origin.gd\n" });
  try {
    const p = () => new Project(d.dir);
    assert.equal(hasOrigin(p(), SCENE), false, "the installed kit itself does not count");
    assert.equal(hasOrigin(null, SCENE), false);
    origin(d.dir);
    assert.equal(hasOrigin(p(), SCENE), true);
    assert.equal(hasOrigin(p(), "levels/other.tscn"), false, "another scene has none");
    writeFileSync(join(d.dir, "spawner.gd"), 'extends Node3D\nfunc _ready() -> void:\n\tadd_child(preload("res://addons/gameoptimizer/go_origin.gd").new())\n');
    assert.equal(hasOrigin(p(), "levels/other.tscn"), true, "a script that adds the node from code");
  } finally {
    d.cleanup();
  }
});

test("world/far-from-origin: audit -> install -> fix origin -> audit quiet -> undo -> the finding is back", () => {
  // A rock 12 km out: content far from the origin, in the scene the fix edits.
  const far = WORLD.replace('[node name="Camera" type="Camera3D" parent="Player"]\n', '[node name="Camera" type="Camera3D" parent="Player"]\n\n[node name="FarRock" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 12000, 0, -3000)\nmesh = SubResource("BoxMesh_1")\n');
  assert.notEqual(far, WORLD);
  const d = project({ [SCENE]: far }, { install: false });
  try {
    const audit = () => call("optimizer_audit", { project: d.dir, detail: "full" });
    const finding = (a) => a.findings.find((f) => f.id === "world/far-from-origin");
    let a = audit();
    const f = finding(a);
    assert.ok(f, "12 km out is far from the origin");
    assert.equal(f.severity, "medium");
    assert.deepEqual(f.fix, { fix: "origin", scene: SCENE });
    assert.equal(f.risk, "structural");
    assert.match(f.detail, /GOOrigin/);
    assert.match(f.detail, /origin fix/);
    assert.ok(!a.plan.manual.includes("world/far-from-origin"), "a fix settles it now: no longer manual work");
    const step = a.plan.steps.find((s) => s.settles.includes("world/far-from-origin"));
    assert.deepEqual(step.args, { project: d.dir, fix: "origin", scene: SCENE });
    assert.equal(step.risk, "structural");
    const install = a.plan.steps.find((s) => s.args.fix === "install");
    assert.ok(install && install.step < step.step, "install comes before origin in the plan");

    // The plan, step by step: the kit, then the floating origin.
    call("optimizer_fix", install.args);
    assert.ok(finding(audit()), "the kit alone does not shift the origin");
    const before = snapshot(d.dir);
    const r = call("optimizer_fix", step.args);
    assert.equal(r.result.added, 1);
    a = audit();
    assert.equal(finding(a), undefined, "quiet with a GOOrigin in the scene");
    assert.ok(!a.plan.steps.some((s) => s.args.fix === "origin"), "and the plan has no origin step any more");

    // Undo gives every byte back, and the finding with it.
    assert.equal(call("optimizer_undo", { project: d.dir, id: r.journal }).undone, r.journal);
    assert.deepEqual(snapshot(d.dir), before);
    assert.deepEqual(finding(audit()), f, "the same finding as before the fix");
  } finally {
    d.cleanup();
  }
});

test("explain precision and the census finding name GOOrigin and the origin fix", () => {
  const e = call("optimizer_explain", { topic: "world/far-from-origin" });
  assert.equal(e.title, "Large worlds and float precision");
  assert.match(e.text, /GOOrigin/);
  assert.match(e.text, /optimizer_fix origin/);
  const live = analyzeCensus({ extent: { farthest_from_origin: 12000 } }).find((x) => x.id === "live/far-from-origin");
  assert.equal(live.fix, null, "a world built from code has no scene for the fix to edit");
  assert.match(live.detail, /GOOrigin/);
  assert.match(live.detail, /optimizer_fix origin/);
});

// ---------------------------------------------------------------------------------------------------------------
// The contract between the two scripts (the self-test in Godot runs them)

const kit = (f) => readFileSync(join(KIT, f), "utf8");

test("kit: GOOrigin's API, and GOStreamer's generator sources and origin shifts, as the README documents them", () => {
  const o = kit("go_origin.gd");
  assert.match(o, /^class_name GOOrigin\nextends Node\n/);
  assert.match(o, /^signal origin_shifted\(offset: Vector3\)$/m);
  assert.match(o, /^@export var threshold: float = 2000\.0$/m);
  for (const f of ["check() -> bool", "shift(offset: Vector3) -> void", "get_origin_offset() -> Vector3", "world_position(point: Vector3) -> Vector3", "local_position(point: Vector3) -> Vector3", "register_root(node: Node3D) -> void", "unregister_root(node: Node3D) -> void", "get_roots() -> Array[Node]", "get_stats() -> Dictionary"]) assert.ok(o.includes(`\nfunc ${f}:`), f);
  // GOOrigin tells the streamers of its group and moves nothing they hold; the streamer joins that group itself.
  assert.match(o, /const GROUP_SHIFT := &"go_origin_shift"/);
  assert.match(o, /node\.call\(&"shift_origin", offset\)/);
  const s = kit("go_streamer.gd");
  assert.match(s, /add_to_group\(&"go_origin_shift"\)/);
  for (const f of ["register_source(id: StringName, size: float, build: Callable, release: Callable = Callable(), options: Dictionary = {}) -> bool", "unregister_source(id: StringName) -> void", "get_cell_node(id: StringName, cell: Vector3i) -> Node", "get_loaded_cells(id: StringName) -> Array[Vector3i]", "shift_origin(offset: Vector3) -> void", "get_origin_offset() -> Vector3"]) assert.ok(s.includes(`\nfunc ${f}:`), f);
  assert.match(s, /^signal cell_loaded\(source: StringName, cell: Vector3i\)$/m);
  assert.match(s, /^signal cell_unloaded\(source: StringName, cell: Vector3i\)$/m);
  // The manifest API stays as it was.
  for (const f of ["load_manifest(path: String) -> bool", "set_focus_position(local_position: Vector3) -> void", "get_loaded_ids() -> PackedStringArray", "get_chunk_node(id: String) -> Node", "load_all_blocking() -> void"]) assert.ok(s.includes(`\nfunc ${f}:`), f);
  const readme = kit("README.md");
  for (const name of ["register_source", "unregister_source", "get_cell_node", "get_loaded_cells", "cell_loaded", "shift_origin", "GOOrigin", "origin_shifted", "world_position", "local_position", "register_root", "go_origin_skip", "shader_global"]) assert.ok(readme.includes(name), `README: ${name}`);
});

test("kit: a cell's build runs on a WorkerThreadPool task unless the source says threaded: false", () => {
  const s = kit("go_streamer.gd");
  assert.match(s, /"threaded": bool\(options\.get\("threaded", true\)\)/);
  assert.match(s, /WorkerThreadPool\.add_task\(_build_cell\.bind\(chunk, source\["build"\], chunk\["cell"\]\)/);
  // The worker writes nothing but its result, and release runs on the main thread from the free path.
  assert.match(s, /func _build_cell\(chunk: Dictionary, build: Callable, cell: Vector3i\) -> void:\n\tvar made: Variant = build\.call\(cell\) if build\.is_valid\(\) else null\n\tchunk\["built"\] = made if made is Node else null\n/);
});
