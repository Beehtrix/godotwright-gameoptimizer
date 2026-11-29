// The world model, the cost map and the project walk read a project as Godot does: inherited and instanced scenes
// keep their placement and the overrides of the scenes above them (resolved in the file that wrote them), nodes added
// under instanced nodes are there, visibility and transforms follow Node3D parents only, primitive meshes have
// Godot's triangle counts, and the project's files are the ones Godot's editor scans. Godot 3 projects are refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Project, OptimizerError } from "../src/project.mjs";
import { World, summarize, primitiveMesh, isNode3D } from "../src/world.mjs";
import { buildCostMap, routeFromCostMap, renderCostMap } from "../src/costmap.mjs";
import { audit, worldScenes } from "../src/audit.mjs";
import { analyzeWorld } from "../src/analyze/world.mjs";
import { call, demo } from "./helpers.mjs";

// ---- fixtures -------------------------------------------------------------------------------------------------------

const GODOT = (more = "", version = 5) => `${version === null ? "" : `config_version=${version}\n\n`}[application]\n\nconfig/name="T"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n${more}`;

function project(files, { settings = "", version = 5 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-r2w-"));
  for (const [p, text] of Object.entries({ "project.godot": GODOT(settings, version), ...files })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const T = (x, y, z, s = 1) => `Transform3D(${s}, 0, 0, 0, ${s}, 0, 0, 0, ${s}, ${x}, ${y}, ${z})`;
const scene = (body, { uid } = {}) => `[gd_scene format=3${uid ? ` uid="${uid}"` : ""}]\n\n${body}`;
const flatten = (dir, file) => {
  const world = new World(new Project(dir));
  const flat = world.flatten(file);
  return { world, flat, summary: summarize(flat), at: (path, kind) => flat.objects.find((o) => o.path === path && (!kind || o.kind === kind)) };
};
const origin = (o) => o.transform.slice(9).map((v) => Math.round(v * 1000) / 1000);
const box = (o) => o.aabb.map((v) => Math.round(v * 1000) / 1000);

const ENEMY = scene(`[sub_resource type="BoxMesh" id="BoxMesh_a"]\n\n[node name="Enemy" type="Node3D"]\n\n[node name="Body" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_a")\n`, { uid: "uid://enemy1" });
const inherits = (name, path) => scene(`[ext_resource type="PackedScene" path="res://${path}" id="1_b"]\n\n[node name="${name}" instance=ExtResource("1_b")]\n`);

// ---- inherited and instanced scenes ---------------------------------------------------------------------------------

test("world: an instance of an inherited scene is placed where the scene above puts it, down a chain of inheritance", () => {
  const p = project({
    "enemy.tscn": ENEMY,
    "goblin.tscn": inherits("Goblin", "enemy.tscn"),
    "chief.tscn": inherits("Chief", "goblin.tscn"),
    "level.tscn": scene(`[ext_resource type="PackedScene" path="res://goblin.tscn" id="1_g"]\n[ext_resource type="PackedScene" path="res://chief.tscn" id="2_c"]\n\n[node name="Level" type="Node3D"]\n\n[node name="Goblin" parent="." instance=ExtResource("1_g")]\ntransform = ${T(100, 0, 0)}\n\n[node name="Goblin2" parent="." instance=ExtResource("1_g")]\ntransform = ${T(-50, 0, 30)}\nvisible = false\n\n[node name="Chief" parent="." instance=ExtResource("2_c")]\ntransform = ${T(0, 0, 70)}\n`),
  });
  try {
    const { at } = flatten(p.dir, "level.tscn");
    assert.deepEqual(origin(at("Goblin/Body", "mesh")), [100, 0, 0]);
    assert.deepEqual(box(at("Goblin/Body", "mesh")), [99.5, -0.5, -0.5, 100.5, 0.5, 0.5]);
    assert.deepEqual(origin(at("Goblin2/Body", "mesh")), [-50, 0, 30]);
    assert.equal(at("Goblin2/Body", "mesh").visible, false, "visible = false on the instance hides what it instances");
    assert.deepEqual(origin(at("Chief/Body", "mesh")), [0, 0, 70], "three levels of inheritance");
    // Flattened on its own, the inherited scene is where its base puts it.
    assert.deepEqual(origin(flatten(p.dir, "goblin.tscn").at("Body", "mesh")), [0, 0, 0]);
  } finally {
    p.cleanup();
  }
});

test("world: references in an override are resolved in the file that wrote them, even when the ids collide", () => {
  const p = project({
    "red.tres": `[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\nalbedo_color = Color(1, 0, 0, 1)\n`,
    "prop.tscn": scene(`[sub_resource type="BoxMesh" id="1"]\n\n[node name="Prop" type="MeshInstance3D"]\nmesh = SubResource("1")\n`),
    "level.tscn": scene(`[ext_resource type="PackedScene" path="res://prop.tscn" id="1_p"]\n[ext_resource type="Material" path="res://red.tres" id="2_r"]\n\n[sub_resource type="SphereMesh" id="1"]\nradius = 10.0\nheight = 20.0\n\n[node name="Level" type="Node3D"]\n\n[node name="Big" parent="." instance=ExtResource("1_p")]\nmesh = SubResource("1")\n\n[node name="Red" parent="." instance=ExtResource("1_p")]\ntransform = ${T(50, 0, 0)}\nmaterial_override = ExtResource("2_r")\n\n[node name="Plain" parent="." instance=ExtResource("1_p")]\n`),
  });
  try {
    const { at } = flatten(p.dir, "level.tscn");
    const big = at("Big", "mesh");
    assert.equal(big.meshKey, "level.tscn::1", "the parent's sub-resource, not the instanced scene's of the same id");
    assert.equal(big.triangles, primitiveMesh("SphereMesh", () => undefined).triangles);
    assert.deepEqual(box(big), [-10, -10, -10, 10, 10, 10]);
    assert.equal(at("Red", "mesh").materialKey, "red.tres");
    assert.equal(at("Red", "mesh").meshKey, "prop.tscn::1");
    assert.equal(at("Plain", "mesh").meshKey, "prop.tscn::1");
    assert.equal(at("Plain", "mesh").triangles, 12);
  } finally {
    p.cleanup();
  }
});

test("world: overrides reach into nested instances, the outermost scene wins", () => {
  const p = project({
    "door.tscn": scene(`[sub_resource type="BoxMesh" id="BoxMesh_d"]\n\n[node name="Door" type="MeshInstance3D"]\nmesh = SubResource("BoxMesh_d")\n\n[node name="Knob" type="MeshInstance3D" parent="."]\ntransform = ${T(0, 1, 0)}\nmesh = SubResource("BoxMesh_d")\n`),
    "house.tscn": scene(`[ext_resource type="PackedScene" path="res://door.tscn" id="1_d"]\n\n[node name="House" type="Node3D"]\n\n[node name="Door" parent="." instance=ExtResource("1_d")]\ntransform = ${T(2, 0, 0)}\nvisibility_range_end = 80.0\n\n[node name="Knob" parent="Door"]\nvisibility_range_end = 9.0\ncast_shadow = 0\n`),
    "level.tscn": scene(`[ext_resource type="PackedScene" path="res://house.tscn" id="1_h"]\n\n[node name="Level" type="Node3D"]\n\n[node name="House" parent="." instance=ExtResource("1_h")]\ntransform = ${T(100, 0, 0)}\n\n[node name="Door" parent="House"]\ntransform = ${T(7, 0, 0)}\nvisibility_range_end = 30.0\n\n[node name="Knob" parent="House/Door"]\nvisibility_range_end = 5.0\n\n[editable path="House"]\n`),
  });
  try {
    const { at } = flatten(p.dir, "level.tscn");
    assert.deepEqual(origin(at("House/Door", "mesh")), [107, 0, 0]);
    assert.equal(at("House/Door", "mesh").visEnd, 30);
    assert.deepEqual(origin(at("House/Door/Knob", "mesh")), [107, 1, 0]);
    assert.equal(at("House/Door/Knob", "mesh").visEnd, 5, "the level's value wins over the house's");
    assert.equal(at("House/Door/Knob", "mesh").castShadow, false, "what only the house sets stays");
    // The house alone: its own overrides.
    const house = flatten(p.dir, "house.tscn");
    assert.deepEqual(origin(house.at("Door", "mesh")), [2, 0, 0]);
    assert.equal(house.at("Door/Knob", "mesh").visEnd, 9);
  } finally {
    p.cleanup();
  }
});

test("world: nodes added under nodes of an instanced or inherited scene are there, placed from those nodes", () => {
  const house = scene(`[sub_resource type="BoxMesh" id="BoxMesh_w"]\n\n[node name="House" type="Node3D"]\n\n[node name="Walls" type="MeshInstance3D" parent="."]\ntransform = ${T(0, 0, 4)}\nmesh = SubResource("BoxMesh_w")\n`);
  const lamp = `[sub_resource type="SphereMesh" id="SphereMesh_l"]\n\n`;
  const p = project({
    "house.tscn": house,
    "level.tscn": scene(`[ext_resource type="PackedScene" path="res://house.tscn" id="1_h"]\n\n${lamp}[node name="Level" type="Node3D"]\n\n[node name="House" parent="." instance=ExtResource("1_h")]\ntransform = ${T(100, 0, 0)}\n\n[node name="Lamp" type="MeshInstance3D" parent="House/Walls"]\ntransform = ${T(10, 0, 0)}\nmesh = SubResource("SphereMesh_l")\n\n[node name="Bulb" type="OmniLight3D" parent="House/Walls/Lamp"]\n\n[editable path="House"]\n`),
    "level2.tscn": scene(`[ext_resource type="PackedScene" path="res://house.tscn" id="1_h"]\n\n${lamp}[node name="Level" type="Node3D"]\n\n[node name="House" parent="." instance=ExtResource("1_h")]\n\n[node name="Walls" parent="House"]\ncast_shadow = 0\n\n[node name="Lamp" type="MeshInstance3D" parent="House/Walls"]\nmesh = SubResource("SphereMesh_l")\n\n[editable path="House"]\n`),
    "house_var.tscn": scene(`[ext_resource type="PackedScene" path="res://house.tscn" id="1_h"]\n\n${lamp}[node name="HouseVar" instance=ExtResource("1_h")]\n\n[node name="Chimney" type="MeshInstance3D" parent="Walls"]\ntransform = ${T(0, 3, 0)}\nmesh = SubResource("SphereMesh_l")\n`),
    "gone.tscn": scene(`[ext_resource type="PackedScene" path="res://house.tscn" id="1_h"]\n\n${lamp}[node name="Level" type="Node3D"]\n\n[node name="House" parent="." instance=ExtResource("1_h")]\n\n[node name="Lost" type="MeshInstance3D" parent="House/Roof"]\nmesh = SubResource("SphereMesh_l")\n`),
  });
  try {
    const a = flatten(p.dir, "level.tscn");
    const lampObj = a.at("House/Walls/Lamp", "mesh");
    assert.ok(lampObj, "the lamp under the instanced Walls is in the world");
    assert.deepEqual(origin(lampObj), [110, 0, 4]);
    assert.equal(lampObj.scene, "level.tscn");
    assert.equal(lampObj.local, "House/Walls/Lamp");
    assert.equal(lampObj.inInstance, true, "it hangs inside an instance: instancing leaves it alone");
    assert.deepEqual(origin(a.at("House/Walls/Lamp/Bulb", "light")), [110, 0, 4], "and what is under it");
    assert.equal(a.summary.nodes, 5, "Level, House, Walls, Lamp, Bulb");
    const b = flatten(p.dir, "level2.tscn");
    assert.ok(b.at("House/Walls/Lamp", "mesh"), "also when the parent has an override section");
    assert.equal(b.at("House/Walls", "mesh").castShadow, false);
    const c = flatten(p.dir, "house_var.tscn");
    assert.deepEqual(origin(c.at("Walls/Chimney", "mesh")), [0, 3, 4], "a node added under a node of the base scene");
    const d = flatten(p.dir, "gone.tscn");
    assert.equal(d.at("House/Roof/Lost"), undefined, "a parent the instanced scene does not have: Godot leaves the node out");
    assert.ok(d.world.warnings.some((w) => /Lost/.test(w)));
  } finally {
    p.cleanup();
  }
});

test("world: children added under an instance take the transform its scene gives the root", () => {
  const p = project({
    "tower.tscn": scene(`[sub_resource type="BoxMesh" id="BoxMesh_t"]\n\n[node name="Tower" type="MeshInstance3D"]\ntransform = ${T(0, 0, 0, 4)}\nmesh = SubResource("BoxMesh_t")\n`),
    "level.tscn": scene(`[ext_resource type="PackedScene" path="res://tower.tscn" id="1_t"]\n\n[sub_resource type="BoxMesh" id="BoxMesh_f"]\n\n[node name="Level" type="Node3D"]\n\n[node name="Tower" parent="." instance=ExtResource("1_t")]\n\n[node name="Flag" type="MeshInstance3D" parent="Tower"]\ntransform = ${T(0, 1, 0)}\nmesh = SubResource("BoxMesh_f")\n`),
  });
  try {
    const { at } = flatten(p.dir, "level.tscn");
    assert.deepEqual(box(at("Tower", "mesh")), [-2, -2, -2, 2, 2, 2]);
    assert.deepEqual(origin(at("Tower/Flag", "mesh")), [0, 4, 0]);
    assert.deepEqual(box(at("Tower/Flag", "mesh")), [-2, 2, -2, 2, 6, 2]);
    assert.equal(at("Tower", "instance").transform[0], 4, "the instance object carries the root's scale too");
  } finally {
    p.cleanup();
  }
});

test("world: the node count counts an instanced scene's root once", () => {
  const prop = scene(`[node name="Prop" type="Node3D"]\n`);
  let level = `[ext_resource type="PackedScene" path="res://prop.tscn" id="1_p"]\n\n[node name="Level" type="Node3D"]\n`;
  for (let i = 0; i < 10; i++) level += `\n[node name="P${i}" parent="." instance=ExtResource("1_p")]\n`;
  const p = project({ "prop.tscn": prop, "level.tscn": scene(level) });
  try {
    assert.equal(flatten(p.dir, "level.tscn").summary.nodes, 11);
  } finally {
    p.cleanup();
  }
});

// ---- visibility and transforms through the tree ---------------------------------------------------------------------

test("world: visible = false hides the subtree, and the cost map leaves it out", () => {
  let body = `[sub_resource type="SphereMesh" id="S"]\n\n[node name="Level" type="Node3D"]\n\n[node name="Visible" type="MeshInstance3D" parent="."]\nmesh = SubResource("S")\n\n[node name="DebugProps" type="Node3D" parent="."]\nvisible = false\n`;
  for (let i = 0; i < 5; i++) body += `\n[node name="P${i}" type="MeshInstance3D" parent="DebugProps"]\ntransform = ${T((i + 1) * 300, 0, 0)}\nmesh = SubResource("S")\n`;
  // A Node3D under a plain Node does not take its visibility from above it.
  body += `\n[node name="Folder" type="Node" parent="DebugProps"]\n\n[node name="Shown" type="MeshInstance3D" parent="DebugProps/Folder"]\nmesh = SubResource("S")\n`;
  const p = project({ "level.tscn": scene(body) });
  try {
    const { flat, at } = flatten(p.dir, "level.tscn");
    for (let i = 0; i < 5; i++) assert.equal(at(`DebugProps/P${i}`, "mesh").visible, false);
    assert.equal(at("Visible", "mesh").visible, true);
    assert.equal(at("DebugProps/Folder/Shown", "mesh").visible, true);
    const map = buildCostMap(flat.objects, { cellSize: 50 });
    assert.equal(map.cells.length, 1);
    assert.equal(map.cells[0].triangles, 2 * primitiveMesh("SphereMesh", () => undefined).triangles);
  } finally {
    p.cleanup();
  }
});

test("world: a Node3D under a plain Node, or with top_level, keeps its own transform; under a Node3D it composes", () => {
  const body = `[sub_resource type="BoxMesh" id="B"]\n\n[node name="Level" type="Node3D"]\n\n[node name="Town" type="Node3D" parent="."]\ntransform = ${T(500, 0, 0)}\n\n[node name="Folder" type="Node" parent="Town"]\n\n[node name="RockUnderNode" type="MeshInstance3D" parent="Town/Folder"]\ntransform = ${T(1, 0, 0)}\nmesh = SubResource("B")\n\n[node name="TopLevelRock" type="MeshInstance3D" parent="Town"]\ntransform = ${T(2, 0, 0)}\ntop_level = true\nmesh = SubResource("B")\n\n[node name="Group" type="Node3D" parent="Town"]\n\n[node name="Rock" type="MeshInstance3D" parent="Town/Group"]\ntransform = ${T(1, 0, 0)}\nmesh = SubResource("B")\n\n[node name="UI" type="Control" parent="Town"]\n\n[node name="Marker" type="MeshInstance3D" parent="Town/UI"]\ntransform = ${T(3, 0, 0)}\nmesh = SubResource("B")\n`;
  const p = project({ "level.tscn": scene(body) });
  try {
    const { at } = flatten(p.dir, "level.tscn");
    assert.deepEqual(origin(at("Town/Folder/RockUnderNode", "mesh")), [1, 0, 0]);
    assert.deepEqual(origin(at("Town/TopLevelRock", "mesh")), [2, 0, 0]);
    assert.deepEqual(origin(at("Town/Group/Rock", "mesh")), [501, 0, 0]);
    assert.deepEqual(origin(at("Town/UI/Marker", "mesh")), [3, 0, 0]);
    assert.equal(isNode3D("Node"), false);
    assert.equal(isNode3D("Node2D"), false);
    assert.equal(isNode3D("NavigationAgent3D"), false);
    assert.equal(isNode3D("GridMap"), true);
    assert.equal(isNode3D("Terrain3D"), true, "a class the reader does not know counts as a Node3D");
  } finally {
    p.cleanup();
  }
});

// ---- models -------------------------------------------------------------------------------------------------------

const ROCK_GLTF = JSON.stringify({
  asset: { version: "2.0" },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ name: "Rock.001", mesh: 0, children: [1] }, { name: "Pebble", mesh: 0, translation: [0, 1, 0] }],
  meshes: [{ name: "rock", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  accessors: [{ count: 8, type: "VEC3", componentType: 5126, min: [-0.2, -0.2, -0.2], max: [0.2, 0.2, 0.2] }, { count: 36, type: "SCALAR", componentType: 5123 }],
});
const ROCK_IMPORT = `[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[params]\n\nmeshes/generate_lods=true\n`;

function rockProject(rockTscn) {
  let level = `[ext_resource type="PackedScene" path="res://rock.tscn" id="1_r"]\n\n[node name="Level" type="Node3D"]\n`;
  for (let i = 0; i < 150; i++) level += `\n[node name="Rock${i}" parent="." instance=ExtResource("1_r")]\ntransform = ${T((i % 15) * 30, 0, Math.floor(i / 15) * 30)}\n`;
  return project({ "rock.gltf": ROCK_GLTF, "rock.gltf.import": ROCK_IMPORT, "rock.tscn": rockTscn, "level.tscn": scene(level) }, { settings: `run/main_scene="res://level.tscn"\n` });
}

test("world: what an inherited model scene sets on its mesh nodes counts, so the range and shadow rules are quiet", () => {
  const set = rockProject(scene(`[ext_resource type="PackedScene" path="res://rock.gltf" id="1_g"]\n[ext_resource type="Material" path="res://moss.tres" id="2_m"]\n\n[node name="rock" instance=ExtResource("1_g")]\n\n[node name="Rock_001" parent="." index="0"]\ncast_shadow = 0\nvisibility_range_end = 60.0\nmaterial_override = ExtResource("2_m")\n\n[node name="Pebble" parent="Rock_001" index="0"]\ntransform = ${T(0, 2, 0)}\ncast_shadow = 0\nvisibility_range_end = 20.0\n\n[node name="Body" type="StaticBody3D" parent="Rock_001"]\n\n[node name="Shape" type="CollisionShape3D" parent="Rock_001/Body"]\n`));
  writeFileSync(join(set.dir, "moss.tres"), `[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\n`);
  const bare = rockProject(scene(`[ext_resource type="PackedScene" path="res://rock.gltf" id="1_g"]\n\n[node name="rock" instance=ExtResource("1_g")]\n`));
  try {
    const a = flatten(set.dir, "level.tscn");
    const rocks = a.flat.objects.filter((o) => o.kind === "mesh" && o.modelPath);
    assert.equal(rocks.length, 300);
    const rock = a.at("Rock3/Rock_001", "mesh");
    assert.equal(rock.castShadow, false);
    assert.equal(rock.visEnd, 60);
    assert.equal(rock.materialKey, "moss.tres");
    const pebble = a.at("Rock3/Rock_001/Pebble", "mesh");
    assert.deepEqual(origin(pebble), [90, 2, 0], "an overridden transform replaces the node's own");
    assert.equal(pebble.visEnd, 20);
    assert.deepEqual(origin(a.at("Rock3/Rock_001/Body", "body")), [90, 0, 0], "a body added under a model's mesh node");
    assert.ok(a.at("Rock3/Rock_001/Body/Shape", "collider"));
    const rules = audit(set.dir).findings.map((f) => f.id);
    assert.ok(!rules.includes("world/no-visibility-range"), rules.join(" "));
    assert.ok(!rules.includes("world/tiny-shadow-casters"), rules.join(" "));
    // The other way: the importer's defaults, a shadow and no range.
    const b = flatten(bare.dir, "level.tscn");
    assert.equal(b.at("Rock3/Rock_001", "mesh").castShadow, true);
    assert.equal(b.at("Rock3/Rock_001", "mesh").visEnd, 0);
    assert.deepEqual(origin(b.at("Rock3/Rock_001/Pebble", "mesh")), [90, 1, 0]);
    assert.ok(audit(bare.dir).findings.some((f) => /visibility-range|tiny-shadow/.test(f.id) || /range/i.test(f.title)), "the bare models still get a finding");
    assert.equal(b.summary.nodes, 151 + 150 * 2, "the level, the 150 placed roots and two model nodes each");
  } finally {
    set.cleanup();
    bare.cleanup();
  }
});

test("world: instances of models the reader cannot open (.fbx, .blend) are placed copies the streaming rule sees", () => {
  for (const ext of ["fbx", "blend"]) {
    let level = `[ext_resource type="PackedScene" path="res://tree.${ext}" id="1_t"]\n\n[node name="Level" type="Node3D"]\n`;
    for (let i = 0; i < 40; i++) level += `\n[node name="T${i}" parent="." instance=ExtResource("1_t")]\ntransform = ${T(i * 20, 0, 0)}\n`;
    const p = project({ [`tree.${ext}`]: "binary", [`tree.${ext}.import`]: `[remap]\n\nimporter="scene"\ntype="PackedScene"\n`, "level.tscn": scene(level) });
    try {
      const { flat } = flatten(p.dir, "level.tscn");
      const copies = flat.objects.filter((o) => o.kind === "instance");
      assert.equal(copies.length, 40, ext);
      assert.ok(copies.every((o) => o.model && o.target === `tree.${ext}`));
      // The rule sees them (the audit itself only runs the world rules on a scene with meshes or lights).
      const summary = summarize(flat);
      assert.equal(summary.instances, 40);
      assert.ok(analyzeWorld(flat, summary, buildCostMap(flat.objects), new Project(p.dir)).some((f) => f.id === "world/repeated-scene-instances"), ext);
    } finally {
      p.cleanup();
    }
  }
});

// ---- resources --------------------------------------------------------------------------------------------------

const MULTIMESH = (count, visible) => {
  const buf = [];
  for (let i = 0; i < count; i++) buf.push(1, 0, 0, i * 100, 0, 1, 0, 0, 0, 0, 1, 0);
  return `transform_format = 1\ninstance_count = ${count}\n${visible === undefined ? "" : `visible_instance_count = ${visible}\n`}buffer = PackedFloat32Array(${buf.join(", ")})\n`;
};

test("world: a MultiMesh saved as its own .tres counts, and visible_instance_count limits what is drawn", () => {
  const p = project({
    "trees.tres": `[gd_resource type="MultiMesh" load_steps=2 format=3]\n\n[sub_resource type="SphereMesh" id="1"]\n\n[resource]\nmesh = SubResource("1")\n${MULTIMESH(4)}`,
    "level.tscn": scene(`[ext_resource type="MultiMesh" path="res://trees.tres" id="1"]\n\n[sub_resource type="SphereMesh" id="S"]\n\n[sub_resource type="MultiMesh" id="M"]\nmesh = SubResource("S")\n${MULTIMESH(4)}\n[sub_resource type="MultiMesh" id="Pool"]\nmesh = SubResource("S")\n${MULTIMESH(1000, 10)}\n[node name="Level" type="Node3D"]\n\n[node name="External" type="MultiMeshInstance3D" parent="."]\nmultimesh = ExtResource("1")\n\n[node name="Inline" type="MultiMeshInstance3D" parent="."]\nmultimesh = SubResource("M")\n\n[node name="Pool" type="MultiMeshInstance3D" parent="."]\nmultimesh = SubResource("Pool")\n`),
  });
  try {
    const { at } = flatten(p.dir, "level.tscn");
    const sphere = primitiveMesh("SphereMesh", () => undefined).triangles;
    const ext = at("External", "multimesh");
    const inl = at("Inline", "multimesh");
    assert.equal(ext.count, 4);
    assert.equal(ext.triangles, 4 * sphere);
    assert.deepEqual(ext.aabb, inl.aabb);
    assert.equal(ext.meshKey, "trees.tres::1");
    const pool = at("Pool", "multimesh");
    assert.equal(pool.count, 10);
    assert.equal(pool.triangles, 10 * sphere);
    assert.ok(pool.aabb[3] < 1000, "the box covers the drawn instances only");
  } finally {
    p.cleanup();
  }
});

test("world: primitive meshes have the triangle counts of Godot's generators", () => {
  const tris = (type, props = {}) => primitiveMesh(type, (k) => props[k]).triangles;
  assert.equal(tris("BoxMesh"), 12);
  assert.equal(tris("BoxMesh", { subdivide_depth: 10 }), 92);
  assert.equal(tris("BoxMesh", { subdivide_width: 10, subdivide_height: 10 }), 572);
  assert.equal(tris("SphereMesh"), 4224);
  assert.equal(tris("SphereMesh", { radial_segments: 8, rings: 4 }), 80);
  assert.equal(tris("CapsuleMesh"), 3456);
  assert.equal(tris("CylinderMesh"), 768);
  assert.equal(tris("CylinderMesh", { cap_top: false }), 704);
  assert.equal(tris("CylinderMesh", { top_radius: 0 }), 704, "a cone has no top cap");
  assert.equal(tris("PlaneMesh", { subdivide_width: 1, subdivide_depth: 1 }), 8);
  assert.equal(tris("TorusMesh"), 4096);
});

test("world: a GridMap's cells are drawn as one MultiMesh per item and octant", () => {
  // Three int32 per cell: x and y as int16 (x | y << 16), z, the item. 50 x 50 floor tiles, and item 1 at (-3, 2, -1).
  const packed = [];
  for (let x = 0; x < 50; x++) for (let z = 0; z < 50; z++) packed.push(x, z, 0);
  packed.push((-3 & 0xffff) | (2 << 16), -1 & 0xffff, 1);
  const p = project({
    "tiles.tres": `[gd_resource type="MeshLibrary" load_steps=3 format=3]\n\n[sub_resource type="BoxMesh" id="1"]\nsize = Vector3(2, 2, 2)\n\n[sub_resource type="SphereMesh" id="2"]\n\n[resource]\nitem/0/name = "floor"\nitem/0/mesh = SubResource("1")\nitem/1/name = "ball"\nitem/1/mesh = SubResource("2")\n`,
    "level.tscn": scene(`[ext_resource type="MeshLibrary" path="res://tiles.tres" id="1"]\n\n[node name="Level" type="Node3D"]\n\n[node name="Grid" type="GridMap" parent="."]\nmesh_library = ExtResource("1")\ndata = {\n"cells": PackedInt32Array(${packed.join(", ")})\n}\n\n[node name="Sun" type="DirectionalLight3D" parent="."]\n`),
  }, { settings: `run/main_scene="res://level.tscn"\n` });
  try {
    const { flat, summary } = flatten(p.dir, "level.tscn");
    const parts = flat.objects.filter((o) => o.kind === "multimesh" && o.gridMap);
    assert.equal(parts.filter((o) => o.meshKey === "tiles.tres::1").length, 49, "50 x 50 cells in octants of 8: 7 x 7");
    assert.equal(summary.multimeshInstances, 2501);
    assert.equal(summary.triangles, 2500 * 12 + 4224);
    const ball = parts.find((o) => o.meshKey === "tiles.tres::2");
    assert.equal(ball.count, 1);
    // Cell (-3, 2, -1), cell_size 2, centred: (-5, 5, -1), grown by the sphere's radius.
    const r0 = Math.sqrt(3) / 2;
    assert.deepEqual(ball.aabb.map((v) => Math.round(v * 1000) / 1000), [-5 - r0, 5 - r0, -1 - r0, -5 + r0, 5 + r0, -1 + r0].map((v) => Math.round(v * 1000) / 1000));
    const r = call("optimizer_costmap", { project: p.dir });
    assert.equal(r.scene, "level.tscn");
    assert.ok(r.cell_size > 0 && r.hotspots.length > 0);
    assert.ok(summary.bounds[3] - summary.bounds[0] >= 100);
  } finally {
    p.cleanup();
  }
});

// ---- the cost map -------------------------------------------------------------------------------------------------

const mesh = (x, z, { tris = 100, visBegin = 0, visEnd = 0, y = 0, size = 1 } = {}) => ({ kind: "mesh", visible: true, triangles: tris, surfaces: 1, visBegin, visEnd, aabb: [x - size / 2, y - size / 2, z - size / 2, x + size / 2, y + size / 2, z + size / 2], transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, x, y, z] });

test("costmap: an object with visibility_range_begin is not counted closer than its begin", () => {
  // Three spots 600 m apart: a detail mesh seen up to 150 m, and a proxy seen from 150 m on.
  const objects = [];
  for (let i = 0; i < 3; i++) {
    objects.push(mesh(i * 600, 0, { tris: 65536, visEnd: 150 }));
    objects.push(mesh(i * 600, 0, { tris: 12, visBegin: 150 }));
  }
  const map = buildCostMap(objects, { cellSize: 50 });
  const cell = (x) => map.cells.find((c) => c.x === x && c.z === 0);
  assert.equal(cell(0).viewObjects, 2, "the near detail mesh and the proxy 600 m away (the third is beyond the view distance)");
  assert.equal(cell(12).viewObjects, 3, "the middle: its detail mesh and both other proxies");
  assert.ok(map.cells.every((c) => c.viewObjects >= 0 && c.viewTriangles >= 0));
  // Without the begin, the proxies count everywhere.
  const all = buildCostMap(objects.map((o) => ({ ...o, visBegin: 0 })), { cellSize: 50 });
  assert.equal(all.cells.find((c) => c.x === 0).viewObjects, 3);
  // A begin beyond the view distance: never seen.
  const never = buildCostMap([mesh(0, 0), mesh(100, 0, { visBegin: 5000 })], { cellSize: 50 });
  assert.ok(never.cells.every((c) => c.viewObjects === 1));
});

test("costmap: route stations stand on the ground of their cell", () => {
  const objects = [mesh(0, 0, { tris: 2, size: 1000, y: 300 })];
  objects[0].aabb[1] = objects[0].aabb[4] = 300;
  for (let i = 0; i < 40; i++) objects.push(mesh((i % 8) * 40 - 160, Math.floor(i / 8) * 40 - 100, { tris: 5000, y: 303, size: 2 }));
  const map = buildCostMap(objects, { cellSize: 16 });
  const route = routeFromCostMap(map);
  assert.ok(route.stations.length > 0);
  for (const s of route.stations) assert.equal(s.pos[1], 301.8);
  for (const s of route.stations) assert.ok(s.look_at[1] >= 300);
  // Flat at 0: eye height.
  const low = buildCostMap([mesh(0, 0, { size: 1000, y: 0 }), mesh(10, 10, { tris: 50000 })].map((o, i) => (i === 0 ? { ...o, aabb: [-500, 0, -500, 500, 0, 500] } : o)), { cellSize: 16 });
  for (const s of routeFromCostMap(low).stations) assert.equal(s.pos[1], 1.8);
  // No ground under the cell: the lowest thing in it.
  const floating = buildCostMap([mesh(0, 0, { y: -40, size: 2 })], { cellSize: 16 });
  assert.equal(routeFromCostMap(floating).stations[0].pos[1], -41 + 1.8);
});

test("costmap: the worst view is the maximum over the cells; a map of 200k cells renders", () => {
  const d = demo();
  try {
    const r = call("optimizer_costmap", { project: d.dir, cells: true });
    assert.equal(r.totals.viewTrianglesMax, Math.max(...r.cells.map((c) => c.viewTriangles)));
    assert.equal(r.totals.viewDrawsMax, Math.max(...r.cells.map((c) => c.viewDraws)));
  } finally {
    d.cleanup();
  }
  const cells = [];
  for (let i = 0; i < 200_000; i++) cells.push({ x: i % 500, z: Math.floor(i / 500), load: i });
  const text = renderCostMap({ cells, columns: 500, rows: 400 });
  assert.equal(typeof text, "string");
  assert.ok(text.includes("@"));
});

// ---- the project walk -------------------------------------------------------------------------------------------

const BOXES = (n, step = 10) => {
  let s = `[sub_resource type="BoxMesh" id="B"]\n\n[node name="L" type="Node3D"]\n`;
  for (let i = 0; i < n; i++) s += `\n[node name="P${i}" type="MeshInstance3D" parent="."]\ntransform = ${T(i * step, 0, 0)}\nmesh = SubResource("B")\n`;
  return scene(s);
};

test("project: hidden files and folders are not part of the project, as in Godot's file system scan", () => {
  const p = project({ "level.tscn": BOXES(20), ".history/level_20260101120000.tscn": BOXES(200), ".history/player_1.gd": "extends Node\nfunc _process(d):\n\tget_node(\"A\")\n", ".hidden.tscn": BOXES(300), "godot/stale.tscn": BOXES(5) }, { settings: `run/main_scene="res://level.tscn"\n` });
  try {
    const pr = new Project(p.dir);
    assert.ok(!pr.files.some((f) => f.startsWith(".") || f.includes("/.")), pr.files.join(" "));
    assert.ok(pr.files.includes("godot/stale.tscn"), "godot/ is the data folder only when the hidden one is turned off");
    const a = audit(p.dir);
    assert.ok(!a.scenes.some((s) => s.scene.includes(".history")));
    assert.ok(!JSON.stringify(a.plan).includes(".history"));
    assert.equal(call("optimizer_costmap", { project: p.dir }).scene, "level.tscn");
  } finally {
    p.cleanup();
  }
  const q = project({ "level.tscn": BOXES(3), "godot/imported.tscn": BOXES(3) }, { settings: `config/use_hidden_project_data_directory=false\n` });
  try {
    assert.ok(!new Project(q.dir).files.includes("godot/imported.tscn"), "use_hidden_project_data_directory = false: godot/ is the data folder");
  } finally {
    q.cleanup();
  }
});

test("project: symbolic links are followed, a link loop is walked once", (t) => {
  const p = project({ "level.tscn": BOXES(1) });
  const shared = mkdtempSync(join(tmpdir(), "go-r2w-shared-"));
  try {
    mkdirSync(join(shared, "props"), { recursive: true });
    writeFileSync(join(shared, "props", "rock.tscn"), BOXES(1));
    try {
      symlinkSync(shared, join(p.dir, "shared"), "dir");
      symlinkSync(join(shared, "props", "rock.tscn"), join(p.dir, "rock_link.tscn"), "file");
      symlinkSync(p.dir, join(shared, "props", "back"), "dir"); // a loop: shared/props/back is the project again
    } catch {
      t.skip("no permission to make symbolic links here");
      return;
    }
    const files = new Project(p.dir).files;
    assert.ok(files.includes("shared/props/rock.tscn"), files.join(" "));
    assert.ok(files.includes("rock_link.tscn"));
    assert.ok(!files.some((f) => f.includes("back/shared")), "the loop is cut");
  } finally {
    p.cleanup();
    rmSync(shared, { recursive: true, force: true });
  }
});

test("project: an ext_resource path is relative to the file that names it, and a known uid wins over the path", () => {
  const rock = scene(`[sub_resource type="BoxMesh" id="BoxMesh_r"]\n\n[node name="Rock" type="MeshInstance3D"]\nmesh = SubResource("BoxMesh_r")\n`, { uid: "uid://rock1" });
  const p = project({
    "levels/props/rock.tscn": rock,
    "props/rock.tscn": BOXES(3),
    "levels/level.tscn": scene(`[ext_resource type="PackedScene" path="props/rock.tscn" id="1"]\n[ext_resource type="PackedScene" path="../levels/props/rock.tscn" id="2"]\n\n[node name="Level" type="Node3D"]\n\n[node name="Rock" parent="." instance=ExtResource("1")]\n\n[node name="Rock2" parent="." instance=ExtResource("2")]\n`),
    "new/tree.tscn": scene(`[node name="Tree" type="Node3D"]\n`, { uid: "uid://treenew" }),
    "old/tree.tscn": scene(`[node name="OldTree" type="Node3D"]\n`),
    "forest.tscn": scene(`[ext_resource type="PackedScene" uid="uid://treenew" path="res://old/tree.tscn" id="1"]\n[ext_resource type="PackedScene" uid="uid://unknown" path="res://old/tree.tscn" id="2"]\n\n[node name="Forest" type="Node3D"]\n\n[node name="Tree" parent="." instance=ExtResource("1")]\n\n[node name="Old" parent="." instance=ExtResource("2")]\n`),
  });
  try {
    const { flat, at } = flatten(p.dir, "levels/level.tscn");
    assert.equal(at("Rock", "instance").target, "levels/props/rock.tscn");
    assert.equal(at("Rock", "mesh").meshKey, "levels/props/rock.tscn::BoxMesh_r");
    assert.equal(at("Rock2", "instance").target, "levels/props/rock.tscn");
    assert.equal(flat.objects.filter((o) => o.kind === "mesh").length, 2);
    const forest = flatten(p.dir, "forest.tscn");
    assert.equal(forest.at("Tree", "instance").target, "new/tree.tscn", "the uid the project knows");
    assert.equal(forest.at("Old", "instance").target, "old/tree.tscn", "an unknown uid falls back to the path");
    const pr = new Project(p.dir);
    assert.equal(pr.resolveExt({ path: "res://a/b.tscn" }, "x/y.tscn"), "a/b.tscn");
    assert.equal(pr.resolveExt({ path: "b.tscn" }), "b.tscn", "without the file that names it: from the project root");
  } finally {
    p.cleanup();
  }
});

test("project: a Godot 3 project is refused with what to do; Godot 4 and a project.godot without a version are read", () => {
  let main = `[gd_scene load_steps=2 format=2]\n\n[sub_resource type="CubeMesh" id=1]\n\n[node name="Main" type="Spatial"]\n`;
  for (let i = 0; i < 60; i++) main += `\n[node name="M${i}" type="MeshInstance" parent="."]\ntransform = Transform( 1, 0, 0, 0, 1, 0, 0, 0, 1, ${i}, 0, 0 )\nmesh = SubResource( 1 )\n`;
  const g3 = project({ "Main.tscn": main }, { version: 4, settings: `run/main_scene="res://Main.tscn"\n` });
  const before = readFileSync(join(g3.dir, "project.godot"), "utf8");
  try {
    assert.throws(() => new Project(g3.dir), (e) => e instanceof OptimizerError && /Godot 3/.test(e.message) && /config_version=4/.test(e.message) && /Convert Full Project/.test(e.hint));
    assert.throws(() => audit(g3.dir), /Godot 3 project/);
    assert.throws(() => call("optimizer_audit", { project: g3.dir }), /Godot 3 project/);
    assert.throws(() => call("optimizer_fix", { project: g3.dir, fix: "settings" }), /Godot 3 project/);
    assert.throws(() => call("optimizer_fix", { project: g3.dir, fix: "install" }), /Godot 3 project/);
    assert.throws(() => call("optimizer_costmap", { project: g3.dir }), /Godot 3 project/);
    assert.equal(readFileSync(join(g3.dir, "project.godot"), "utf8"), before, "nothing was written");
    assert.equal(new Project(g3.dir, { allowGodot3: true }).configVersion, 4, "what only restores files can still open it");
  } finally {
    g3.cleanup();
  }
  for (const version of [5, null]) {
    const p = project({ "level.tscn": BOXES(3) }, { version });
    try {
      assert.equal(new Project(p.dir).configVersion, version);
      assert.ok(audit(p.dir).scenes.length >= 1);
    } finally {
      p.cleanup();
    }
  }
});

// ---- scenes the partition fix wrote -------------------------------------------------------------------------------

test("worldScenes: the chunk and stand-in scenes of a partitioned world are no world scenes, and no plan step names them", () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "install" });
    call("optimizer_fix", { project: d.dir, fix: "partition" });
    const pr = new Project(d.dir);
    const streamed = pr.streamedScenes();
    const chunks = pr.ext(".tscn").filter((f) => streamed.generated(f));
    assert.ok(chunks.length > 0, "the partition wrote chunk scenes");
    assert.ok(streamed.sources.has(pr.mainScene));
    const scenes = worldScenes(pr, new World(pr), { limit: Infinity });
    assert.ok(!scenes.some((s) => streamed.generated(s)), scenes.join(" "));
    assert.ok(!scenes.includes("world/house.tscn") && !scenes.includes("world/lamp.tscn"), "props placed only in chunks are still instanced scenes");
    const a = call("optimizer_audit", { project: d.dir });
    assert.ok(!a.scenes.some((s) => streamed.generated(s.scene)));
    for (const step of a.plan.steps) assert.ok(!step.args.scene || !streamed.generated(step.args.scene), step.cli);
    assert.equal(call("optimizer_costmap", { project: d.dir }).scene, pr.mainScene);
  } finally {
    d.cleanup();
  }
});
