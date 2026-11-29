// The world model, the cost map and the dependency graph, against review findings: a nan or inf transform never hangs
// anything and is named in a finding; a glTF model is read as Godot's importer makes it (root scale, name suffixes,
// skip_import, node names); load() reads a relative path from res://; flatten and the dependency scan stay linear.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Project } from "../src/project.mjs";
import { World, summarize, nonFiniteFinding, testSuffix, fixSuffix } from "../src/world.mjs";
import { buildCostMap } from "../src/costmap.mjs";
import { buildDeps, findUnused } from "../src/deps.mjs";
import { readModel, godotTree } from "../src/godot/glb.mjs";
import { audit } from "../src/audit.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "gameoptimizer.mjs");
const GODOT = (more = "") => `config_version=5\n\n[application]\n\nconfig/name="T"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n${more}`;

function project(files, settings = "") {
  const dir = mkdtempSync(join(tmpdir(), "go-rfix-model-"));
  for (const [p, text] of Object.entries({ "project.godot": GODOT(settings), ...files })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const T = (x, y, z, s = 1) => `Transform3D(${s}, 0, 0, 0, ${s}, 0, 0, 0, ${s}, ${x}, ${y}, ${z})`;
const scene = (body) => `[gd_scene format=3]\n\n${body}`;
const flatten = (dir, file) => {
  const flat = new World(new Project(dir)).flatten(file);
  return { flat, summary: summarize(flat), at: (path, kind) => flat.objects.find((o) => o.path === path && (!kind || o.kind === kind)) };
};
const round = (a) => a.map((v) => Math.round(v * 1000) / 1000);

// ---- nan and inf transforms ---------------------------------------------------------------------------------------

const BOXES = (bad) =>
  scene(`[sub_resource type="BoxMesh" id="BoxMesh_1"]\n\n[node name="World" type="Node3D"]\n\n[node name="A" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_1")\n\n[node name="B" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${bad}, 0, 0)\nmesh = SubResource("BoxMesh_1")\n\n[node name="Child" type="OmniLight3D" parent="B"]\n`);

test("rfix-model: a scene with a nan or inf transform: audit and costmap return, the node is named, the cost map leaves it out", () => {
  for (const bad of ["nan", "inf", "-inf"]) {
    const p = project({ "world.tscn": BOXES(bad) }, `run/main_scene="res://world.tscn"\n`);
    try {
      // In a child process with a timeout: a hang fails the test instead of stopping it.
      for (const cmd of [["audit", p.dir, "--json"], ["costmap", p.dir, "--json"]]) {
        const r = spawnSync(process.execPath, [BIN, ...cmd], { encoding: "utf8", timeout: 30000 });
        assert.equal(r.signal, null, `${cmd[0]} with ${bad} did not return`);
        assert.equal(r.status, 0, `${cmd[0]} with ${bad}: ${r.stderr}`);
      }
      const { flat, summary, at } = flatten(p.dir, "world.tscn");
      assert.deepEqual(flat.nonFinite, [{ node: "B", file: "world.tscn", what: "transform" }], "named once, where it starts: not its child");
      assert.equal(at("B", "mesh").aabb, null);
      assert.equal(at("B", "mesh").nonFinite, true);
      assert.equal(at("B/Child", "light").nonFinite, true, "the child inherits it");
      assert.equal(summary.nonFinite, 1);
      assert.deepEqual(round(summary.bounds), [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5], "the bounds are A's only");
      const map = buildCostMap(flat.objects);
      assert.equal(map.cells.length, 1);
      assert.ok(map.cells.every((c) => Number.isFinite(c.load) && c.objects === 1));
      const f = nonFiniteFinding(flat);
      assert.equal(f.id, "world/non-finite-transform");
      assert.match(f.title, /1 node has a transform with nan or inf: B/);
      assert.deepEqual(f.evidence, [{ node: "B", file: "world.tscn", value: "transform" }]);
    } finally {
      p.cleanup();
    }
  }
  // The other way: a sound scene has none, and no finding.
  const ok = project({ "world.tscn": BOXES("3") });
  try {
    const { flat, summary } = flatten(ok.dir, "world.tscn");
    assert.deepEqual(flat.nonFinite, []);
    assert.equal(summary.nonFinite, undefined, "the summary of a sound scene is as it was");
    assert.equal(nonFiniteFinding(flat), null);
    assert.ok(flat.objects.every((o) => !o.nonFinite));
  } finally {
    ok.cleanup();
  }
});

test("rfix-model: an instance with a nan transform is named once in the file that wrote it, and a MultiMesh with inf in its buffer by its box", () => {
  const buf = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, "inf", 0, 1, 0, 0, 0, 0, 1, 0].join(", ");
  const p = project({
    "prop.tscn": scene(`[sub_resource type="BoxMesh" id="1"]\n\n[node name="Prop" type="Node3D"]\n\n[node name="Mesh" type="MeshInstance3D" parent="."]\nmesh = SubResource("1")\n`),
    "level.tscn": scene(`[ext_resource type="PackedScene" path="res://prop.tscn" id="1_p"]\n\n[sub_resource type="BoxMesh" id="B"]\n\n[sub_resource type="MultiMesh" id="M"]\ntransform_format = 1\ninstance_count = 2\nmesh = SubResource("B")\nbuffer = PackedFloat32Array(${buf})\n\n[node name="Level" type="Node3D"]\n\n[node name="P" parent="." instance=ExtResource("1_p")]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, nan, 0)\n\n[node name="Q" parent="." instance=ExtResource("1_p")]\ntransform = ${T(9, 0, 0)}\n\n[node name="Grass" type="MultiMeshInstance3D" parent="."]\nmultimesh = SubResource("M")\n`),
  });
  try {
    const { flat, at } = flatten(p.dir, "level.tscn");
    assert.deepEqual(flat.nonFinite, [
      { node: "P", file: "level.tscn", what: "transform" },
      { node: "Grass", file: "level.tscn", what: "box" },
    ]);
    assert.equal(at("P/Mesh", "mesh").aabb, null);
    assert.deepEqual(round(at("Q/Mesh", "mesh").aabb), [8.5, -0.5, -0.5, 9.5, 0.5, 0.5]);
    assert.equal(at("Grass", "multimesh").count, 2, "it keeps its counts");
    assert.match(nonFiniteFinding(flat).title, /2 nodes have a transform or box with nan or inf: P and more/);
  } finally {
    p.cleanup();
  }
});

test("rfix-model: buildCostMap never loops on boxes it cannot grid (nan, inf, ±1e308)", () => {
  const mesh = (aabb) => ({ kind: "mesh", aabb, visible: true, triangles: 12, surfaces: 1, visEnd: 0, visBegin: 0, transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0] });
  const ok = mesh([-1, -1, -1, 1, 1, 1]);
  assert.equal(buildCostMap([ok, mesh([NaN, 0, 0, NaN, 0, 0])]).cells.length, 1);
  assert.equal(buildCostMap([ok, mesh([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])]).cells.length, 1);
  assert.equal(buildCostMap([ok, { kind: "light", type: "OmniLight3D", transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, NaN, 0, NaN], aabb: null }]).cells.length, 1);
  const wide = buildCostMap([mesh([-1.7e308, 0, 0, -1.7e308, 0, 0]), mesh([1.7e308, 0, 0, 1.7e308, 0, 0])]);
  assert.equal(wide.cells.length, 0, "a world wider than a double has no grid");
  const far = buildCostMap([ok, mesh([1e300, 0, 0, 1e300, 0, 0])]);
  assert.ok(far.cells.length >= 1 && Number.isFinite(far.cellSize), "a far but finite world gets a coarse grid");
});

// ---- glTF models as Godot's importer makes them -----------------------------------------------------------------

const ACC = (min, max) => [{ count: 8, type: "VEC3", componentType: 5126, min, max }, { count: 36, type: "SCALAR", componentType: 5125 }];
const gltf = (nodes, { roots = [0], meshes, accessors, skins, extensionsUsed } = {}) =>
  JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: roots }],
    nodes,
    meshes: meshes ?? [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: accessors ?? ACC([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]),
    ...(skins ? { skins } : {}),
    ...(extensionsUsed ? { extensionsUsed } : {}),
  });
const IMPORT = (params = "") => `[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[params]\n\n${params}`;
const placed = (model, body = "") => scene(`[ext_resource type="PackedScene" path="res://${model}" id="1_m"]\n\n[node name="World" type="Node3D"]\n\n[node name="H" parent="." instance=ExtResource("1_m")]\n${body}`);

test("rfix-model: nodes/root_scale scales a model as the importer does, with and without apply_root_scale", () => {
  const house = gltf([{ name: "House", mesh: 0 }], { accessors: ACC([-100000, 0, -100000], [100000, 3000, 100000]) });
  const run = (params, body) => {
    const p = project({ "house.gltf": house, "house.gltf.import": IMPORT(params), "world.tscn": placed("house.gltf", body) }, `run/main_scene="res://world.tscn"\n`);
    try {
      const { summary, at } = flatten(p.dir, "world.tscn");
      return { box: round(at("H/House", "mesh").aabb), instance: round(at("H", "instance").aabb), extent: summary.extent, far: audit(p.dir).findings.some((f) => f.id === "world/far-from-origin") };
    } finally {
      p.cleanup();
    }
  };
  // apply_root_scale (the default): positions and meshes scaled; a transform on the instance comes on top.
  const a = run("nodes/root_scale=0.01\n");
  assert.deepEqual(a.box, [-1000, 0, -1000, 1000, 30, 1000]);
  assert.deepEqual(a.instance, a.box);
  assert.deepEqual(a.extent, [2000, 30, 2000]);
  assert.equal(a.far, false, "a 2 km model is not far from the origin");
  assert.deepEqual(run("nodes/root_scale=0.01\n", `transform = ${T(5, 0, 0)}\n`).box, [-995, 0, -1000, 1005, 30, 1000]);
  // Without it the root is scaled: an instance that saves a transform replaces it, as Godot does.
  assert.deepEqual(run("nodes/root_scale=0.01\nnodes/apply_root_scale=false\n").box, [-1000, 0, -1000, 1000, 30, 1000]);
  assert.deepEqual(run("nodes/root_scale=0.01\nnodes/apply_root_scale=false\n", `transform = ${T(5, 0, 0)}\n`).box, [-99995, 0, -100000, 100005, 3000, 100000]);
  // The other way: at scale 1 the model is 200 km wide and the rule speaks.
  const b = run("");
  assert.deepEqual(b.box, [-100000, 0, -100000, 100000, 3000, 100000]);
  assert.equal(b.far, true);
});

test("rfix-model: glTF name suffixes and skip_import: what the importer removes or turns into bodies is not drawn", () => {
  const nodes = [
    { name: "Root", children: [1, 2, 3, 5, 6, 7, 8, 9, 10] },
    { name: "House", mesh: 0 },
    { name: "Hull-colonly", mesh: 1 },
    { name: "Helper-noimp", mesh: 1, children: [4] },
    { name: "UnderHelper", mesh: 1 },
    { name: "Floor-navmesh", mesh: 1 },
    { name: "Occ-occonly", mesh: 1 },
    { name: "Wall_convcolonly.001", mesh: 1 },
    { name: "Wall-occ", mesh: 0, translation: [3, 0, 0] },
    { name: "Crate-col", mesh: 0, translation: [6, 0, 0] },
    { name: "Hidden", mesh: 1 },
  ];
  const meshes = [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }, { primitives: [{ attributes: { POSITION: 0 }, indices: 2 }] }];
  const accessors = [...ACC([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]), { count: 300000, type: "SCALAR", componentType: 5125 }];
  const model = gltf(nodes, { meshes, accessors });
  const skip = `_subresources={\n"nodes": {\n"PATH:Root/Hidden": {\n"import/skip_import": true\n},\n"PATH:Root/House": {\n"mesh_instance/cast_shadow": 0\n}\n}\n}\n`;
  const inherited = scene(`[ext_resource type="PackedScene" path="res://kit.gltf" id="1_k"]\n\n[node name="kit" instance=ExtResource("1_k")]\n\n[node name="Crate" parent="Root" index="3"]\nvisible = false\n`);
  const run = (params, file = "world.tscn") => {
    const p = project({ "kit.gltf": model, "kit.gltf.import": IMPORT(params), "kit.tscn": inherited, "world.tscn": placed("kit.gltf") });
    try {
      const { flat, at } = flatten(p.dir, file);
      return { meshes: flat.objects.filter((o) => o.kind === "mesh").map((o) => o.path), tris: flat.objects.filter((o) => o.kind === "mesh").reduce((s, o) => s + o.triangles, 0), at, instance: flat.objects.find((o) => o.kind === "instance") };
    } finally {
      p.cleanup();
    }
  };
  const a = run(skip);
  assert.deepEqual(a.meshes, ["H/Root/House", "H/Root/Wall", "H/Root/Crate"], "-occ and -col keep the mesh under the name without the suffix");
  assert.equal(a.tris, 36);
  assert.equal(a.instance.triangles, 36, "the model's own count is what it draws");
  assert.equal(a.at("H/Root/House").castShadow, false, "mesh_instance/cast_shadow of the import");
  assert.equal(a.at("H/Root/Crate").castShadow, true);
  assert.equal(run(skip, "kit.tscn").at("Root/Crate").visible, false, "an override names the renamed node");
  // The other way: suffixes off, every mesh is drawn under its own name (skip_import still applies).
  const off = run(`${skip}nodes/use_name_suffixes=false\n`);
  assert.equal(off.meshes.length, 9);
  assert.ok(off.meshes.includes("H/Root/Hull-colonly") && off.meshes.includes("H/Root/Helper-noimp/UnderHelper") && off.meshes.includes("H/Root/Wall_convcolonly_001"));
  assert.ok(!off.meshes.includes("H/Root/Hidden"));
  // Only the node type suffixes off: -noimp still removes, the rest is drawn.
  const types = run("nodes/use_node_type_suffixes=false\n");
  assert.ok(!types.meshes.some((m) => /noimp|UnderHelper/.test(m)));
  assert.ok(types.meshes.includes("H/Root/Hull-colonly") && types.meshes.includes("H/Root/Hidden"));
});

test("rfix-model: suffix tests and fixes follow _teststr and _fixstr", () => {
  assert.equal(testSuffix("Wall_convcolonly_001", "convcolonly"), true);
  assert.equal(fixSuffix("Wall_convcolonly_001", "convcolonly"), "Wall_001");
  assert.equal(testSuffix("Rock$COLONLY", "colonly"), true, "$ matches in any case");
  assert.equal(fixSuffix("Rock$COLONLY", "colonly"), "Rock$COLONLY", "but is removed only as written");
  assert.equal(testSuffix("Occ-occonly", "occ"), false);
  assert.equal(testSuffix("Colony", "col"), false);
  assert.equal(fixSuffix("Box-rigid", "rigid_body"), "Box-rigid", "a RigidBody3D keeps the name: _fixstr is given rigid_body");
});

test("rfix-model: glTF node names are Godot's (unique in the file, unnamed nodes, validated), so overrides and added nodes find them", () => {
  const car = gltf(
    [
      { name: "Car", mesh: 0, children: [1, 2, 4, 5] },
      { name: "Wheel", mesh: 0, translation: [1, 0, 0] },
      { name: "Body", children: [3] },
      { name: "Wheel", mesh: 0, translation: [-1, 0, 0] },
      { mesh: 0, translation: [0, 0, 5] },
      { name: "Door/Left", mesh: 0, translation: [0, 0, -5] },
    ],
    {},
  );
  const tscn = scene(`[ext_resource type="PackedScene" path="res://car.gltf" id="1_c"]\n\n[node name="car" instance=ExtResource("1_c")]\n\n[node name="Wheel2" parent="Car/Body" index="0"]\nvisible = false\n\n[node name="Mesh" parent="Car" index="2"]\nvisible = false\n\n[node name="Lamp" type="OmniLight3D" parent="Car/Body/Wheel2"]\n\n[node name="Door_Left" parent="Car" index="3"]\ntransform = ${T(0, 2, -5)}\n`);
  const p = project({ "car.gltf": car, "car.tscn": tscn, "world.tscn": placed("car.tscn") });
  try {
    const { at, flat } = flatten(p.dir, "world.tscn");
    assert.equal(at("H/Car/Body/Wheel2", "mesh").visible, false);
    assert.equal(at("H/Car/Mesh", "mesh").visible, false);
    assert.equal(at("H/Car/Wheel", "mesh").visible, true);
    const lamp = at("H/Car/Body/Wheel2/Lamp", "light");
    assert.equal(lamp.visible, false, "a node added under a hidden model node is hidden");
    assert.deepEqual(round(lamp.transform.slice(9)), [-1, 0, 0], "and placed at it");
    assert.deepEqual(round(at("H/Car/Door_Left", "mesh").transform.slice(9)), [0, 2, -5], "a / in a name is no path separator");
    assert.ok(!flat.objects.some((o) => /node_\d/.test(o.path)));
  } finally {
    p.cleanup();
  }
  // Naming version 0 (an import from Godot 4.0 or 4.1): an unnamed mesh is Mesh2.
  const dir = mkdtempSync(join(tmpdir(), "go-rfix-model-"));
  try {
    writeFileSync(join(dir, "car.gltf"), car);
    const m = readModel(join(dir, "car.gltf"));
    assert.deepEqual(godotTree(m, 0).nodes.map((x) => x.path), ["Car", "Car/Wheel", "Car/Body", "Car/Body/Wheel2", "Car/Mesh2", "Car/Door_Left"]);
    assert.deepEqual(godotTree(m, 2).nodes.map((x) => x.path), ["Car", "Car/Wheel", "Car/Body", "Car/Body/Wheel2", "Car/Mesh", "Car/Door_Left"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rfix-model: a skinned mesh hangs from its Skeleton3D, and a node under a joint from a BoneAttachment3D named after the bone", () => {
  const rig = gltf(
    [
      { name: "Armature", children: [1, 3] },
      { name: "Hips", children: [2], translation: [0, 1, 0] },
      { name: "Hand", children: [4], translation: [0, 0.5, 0] },
      { name: "Body", mesh: 0, skin: 0 },
      { name: "Sword", mesh: 0, translation: [0, 0, 1] },
    ],
    { skins: [{ joints: [1, 2] }] },
  );
  const tscn = scene(`[ext_resource type="PackedScene" path="res://rig.gltf" id="1_r"]\n\n[node name="rig" instance=ExtResource("1_r")]\n\n[node name="Body" parent="Armature/Skeleton3D" index="1"]\nvisible = false\n`);
  const p = project({ "rig.gltf": rig, "rig.tscn": tscn });
  try {
    const { at } = flatten(p.dir, "rig.tscn");
    assert.equal(at("Armature/Skeleton3D/Body", "mesh").visible, false);
    assert.equal(at("Armature/Skeleton3D/Body", "mesh").skinned, true);
    assert.deepEqual(round(at("Armature/Skeleton3D/Hand/Sword", "mesh").transform.slice(9)), [0, 1.5, 1]);
  } finally {
    p.cleanup();
  }
});

test("rfix-model: a nan transform an inherited scene sets on a model node is named with the file that wrote it", () => {
  const model = gltf([{ name: "Rock", mesh: 0, children: [1] }, { name: "Pebble", mesh: 0, translation: [0, 1, 0] }]);
  const tscn = scene(`[ext_resource type="PackedScene" path="res://rock.gltf" id="1_r"]\n\n[node name="rock" instance=ExtResource("1_r")]\n\n[node name="Rock" parent="." index="0"]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, nan)\n`);
  const p = project({ "rock.gltf": model, "rock.tscn": tscn, "world.tscn": placed("rock.tscn") });
  try {
    const { flat, at } = flatten(p.dir, "world.tscn");
    assert.deepEqual(flat.nonFinite, [{ node: "H/Rock", file: "rock.tscn", what: "transform" }], "not Pebble, which only inherits it");
    assert.equal(at("H/Rock/Pebble", "mesh").aabb, null);
    assert.ok(flat.objects.find((o) => o.kind === "instance" && o.model).aabb, "the model's own box is where the instance puts it");
    assert.equal(buildCostMap(flat.objects).cells.length, 0);
  } finally {
    p.cleanup();
  }
});

// ---- dependencies ---------------------------------------------------------------------------------------------------

test("rfix-model: load() and change_scene_to_file() read a relative path from res://, preload() from the script's folder", () => {
  const tscn = scene(`[node name="E" type="Node3D"]\n`);
  const files = (code) => ({
    "main.tscn": scene(`[ext_resource type="Script" path="res://scripts/main.gd" id="1_s"]\n\n[node name="Main" type="Node3D"]\nscript = ExtResource("1_s")\n`),
    "scripts/main.gd": `extends Node3D\n\nfunc _ready():\n${code}`,
    "enemy.tscn": tscn,
    "scripts/enemy.tscn": tscn,
    "level.tscn": tscn,
    "scripts/level.tscn": tscn,
  });
  const unusedOf = (code) => {
    const p = project(files(code), `run/main_scene="res://main.tscn"\n`);
    try {
      return findUnused(new Project(p.dir)).unused.map((u) => u.file).sort();
    } finally {
      p.cleanup();
    }
  };
  assert.deepEqual(unusedOf(`\tadd_child(load("enemy.tscn").instantiate())\n\tget_tree().change_scene_to_file("level.tscn")\n`), ["scripts/enemy.tscn", "scripts/level.tscn"], "the root files are the ones Godot loads");
  assert.deepEqual(unusedOf(`\tadd_child(preload("enemy.tscn").instantiate())\n\tget_tree().change_scene_to_file("res://level.tscn")\n`), ["enemy.tscn", "scripts/level.tscn"], "preload is relative to the script");
});

// ---- scale --------------------------------------------------------------------------------------------------------

test("rfix-model: flatten stays linear: 20k placed instances, each with an override, flatten in well under 8 s (the quadratic code took 11 s and more; slow CI runners need room)", () => {
  const N = 20000;
  let w = `[ext_resource type="PackedScene" path="res://tree.tscn" id="1_t"]\n\n[node name="World" type="Node3D"]\n`;
  for (let i = 0; i < N; i++) w += `\n[node name="T${i}" parent="." instance=ExtResource("1_t")]\ntransform = ${T((i % 200) * 4, 0, Math.floor(i / 200) * 4)}\n\n[node name="Trunk" parent="T${i}"]\ncast_shadow = 0\n`;
  const p = project({ "tree.tscn": scene(`[sub_resource type="BoxMesh" id="1"]\n\n[node name="Tree" type="Node3D"]\n\n[node name="Trunk" type="MeshInstance3D" parent="."]\nmesh = SubResource("1")\n`), "world.tscn": scene(w) });
  try {
    const world = new World(new Project(p.dir));
    world.scene("world.tscn");
    const t0 = performance.now();
    const flat = world.flatten("world.tscn");
    const ms = performance.now() - t0;
    const trunks = flat.objects.filter((o) => o.kind === "mesh");
    assert.equal(trunks.length, N);
    assert.ok(trunks.every((o) => o.castShadow === false), "every instance got its own override");
    assert.ok(ms < 8000, `flatten took ${Math.round(ms)} ms`);
  } finally {
    p.cleanup();
  }
});

test("rfix-model: the dependency scan stays linear: 40k paths on one line of a resource in well under 8 s (the quadratic code took 11 s and more; slow CI runners need room)", () => {
  const N = 40000;
  const files = {};
  const paths = [];
  for (let i = 0; i < N; i++) paths.push(`"res://items/item_${i}.tres"`);
  files["manifest.tres"] = `[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="res://manifest.gd" id="1_m"]\n\n[resource]\nscript = ExtResource("1_m")\nfiles = PackedStringArray(${paths.join(", ")})\n`;
  files["manifest.gd"] = "extends Resource\n";
  for (let i = 0; i < 50; i++) files[`items/item_${i}.tres`] = `[gd_resource type="Resource" format=3]\n\n[resource]\n`;
  const p = project(files);
  try {
    const t0 = performance.now();
    const g = buildDeps(new Project(p.dir));
    const ms = performance.now() - t0;
    const out = g.out.get("manifest.tres") ?? [];
    assert.equal(out.filter((e) => e.kind === "string").length, 50, "every path that names a file is an edge");
    assert.equal(out.filter((e) => e.to === "manifest.gd")[0]?.kind, "ext_resource", "the [ext_resource] line is not a string path");
    assert.equal(g.missing.length, 200, "the missing ones are listed (up to 200)");
    assert.ok(ms < 8000, `buildDeps took ${Math.round(ms)} ms`);
  } finally {
    p.cleanup();
  }
});
