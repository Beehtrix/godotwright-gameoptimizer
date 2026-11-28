// The partition fix on small hand-written worlds: what it must leave in the world scene, how it names its files,
// and what the chunks and stand-ins must keep. Every case also checks that undo restores every byte and that a
// second run changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { call, read, snapshot } from "./helpers.mjs";
import { ResourceFile } from "../src/godot/tscn.mjs";

const MAIN = "scenes/main.tscn";

/** A project with these files (path → text) and the runtime kit installed. */
function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "go-part-"));
  writeFileSync(join(dir, "project.godot"), `config_version=5\n\n[application]\n\nconfig/name="Partition Test"\nrun/main_scene="res://${MAIN}"\n`);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  call("optimizer_fix", { project: dir, fix: "install" });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const at = (x, y, z) => `transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${x}, ${y}, ${z})`;
/** `count` nodes on a grid `step` apart: [node] header lines plus properties, from `make(i)`. */
const grid = (count, step, make) => {
  const out = [];
  for (let i = 0; i < count; i++) out.push(...make(i, (i % 6) * step, Math.floor(i / 6) * step), "");
  return out;
};
const scene = (resources, nodes) => [`[gd_scene format=3]`, "", ...resources, `[node name="Main" type="Node3D"]`, "", ...nodes].join("\n");

/** Partitions, then checks idempotence and that undo gives back every byte. Returns the fix result. */
function partition(d, args, check) {
  const before = snapshot(d.dir);
  const r = call("optimizer_fix", { project: d.dir, fix: "partition", scene: MAIN, ...args });
  check(r.result);
  const again = call("optimizer_fix", { project: d.dir, fix: "partition", scene: MAIN, ...args });
  assert.equal(again.result.partitioned, 0, "a second run partitions nothing");
  assert.deepEqual([again.files_changed, again.files_created], [[], []], "a second run changes nothing");
  call("optimizer_undo", { project: d.dir });
  assert.deepEqual(snapshot(d.dir), before, "undo restores every byte");
  return r.result;
}

/** Every node section of the chunk scenes of a manifest, with the chunk it is in. */
function chunkNodes(dir, manifestPath) {
  const out = [];
  for (const ch of JSON.parse(read(dir, manifestPath)).chunks) {
    const f = new ResourceFile(read(dir, ch.scene.slice(6)));
    for (const n of f.nodes.slice(1)) out.push({ chunk: ch.scene.slice(6), node: n, file: f });
  }
  return out;
}

test("partition: containers whose names come out the same as file names get a folder and manifest each", () => {
  const box = (parent) => (i, x, z) => [`[node name="N${i}" type="MeshInstance3D" parent="${parent}"]`, at(x, 0, z), `mesh = SubResource("${parent === "岩石" ? "rock" : "box"}")`];
  const names = ["森林", "岩石", "Trees 1", "Trees_1", "trees_1", "shared", "CON"];
  const nodes = [];
  for (const n of names) nodes.push(`[node name="${n}" type="Node3D" parent="."]`, "", ...grid(24, 40, box(n)));
  const d = project({ [MAIN]: scene([`[sub_resource type="BoxMesh" id="box"]`, "", `[sub_resource type="SphereMesh" id="rock"]`, ""], nodes) });
  try {
    partition(d, { min_children: 20 }, (r) => {
      assert.equal(r.partitioned, names.length);
      assert.equal(r.nodes_moved, names.length * 24);
      const manifests = r.containers.map((c) => c.manifest);
      assert.equal(new Set(manifests.map((m) => m.toLowerCase())).size, names.length, `one manifest each, also without case: ${manifests}`);
      const byContainer = Object.fromEntries(r.containers.map((c) => [c.container, c.manifest.slice("scenes/main_chunks/".length)]));
      assert.equal(byContainer["森林"], "森林.gostream.json", "names in any script stay readable");
      assert.equal(byContainer["Trees_1"], "Trees_1.gostream.json", "a name that needs no change keeps it");
      assert.notEqual(byContainer["shared"], "shared.gostream.json", "the shared folder is not a container's folder");
      assert.notEqual(byContainer["CON"], "CON.gostream.json", "no file names that Windows refuses");
      const world = new ResourceFile(read(d.dir, MAIN));
      for (const c of r.containers) {
        const m = JSON.parse(read(d.dir, c.manifest));
        assert.equal(m.container, c.container);
        assert.equal(world.nodes.find((n) => n.attrs.name === c.container.split("/").pop()).get("manifest_path"), `res://${c.manifest}`);
        const moved = chunkNodes(d.dir, c.manifest);
        assert.equal(moved.length, 24, `${c.container}: every node is in one of its own chunks`);
        const mesh = c.container === "岩石" ? "rock" : "box";
        for (const { file, node } of moved) assert.match(file.ext.get(node.get("mesh").args[0]).attrs.path, new RegExp(`shared/${mesh}\\.tres$`));
      }
    });
  } finally {
    d.cleanup();
  }
});

test("partition: a node with a unique name (%Name) stays in the world scene", () => {
  const d = project({
    "scenes/hud.gd": "extends Node\n@export var thing: Node3D\n",
    [MAIN]: scene(
      [`[ext_resource type="Script" path="res://scenes/hud.gd" id="1_h"]`, "", `[sub_resource type="BoxMesh" id="box"]`, ""],
      [
        `[node name="Hud" type="Node" parent="." node_paths=PackedStringArray("thing")]`, `script = ExtResource("1_h")`, `thing = NodePath("%Special")`, "",
        `[node name="Props" type="Node3D" parent="."]`, "",
        ...grid(30, 50, (i, x, z) => [`[node name="Box${i}" type="MeshInstance3D" parent="Props"]`, at(x, 0, z), `mesh = SubResource("box")`]),
        `[node name="Special" type="MeshInstance3D" parent="Props"]`, `unique_name_in_owner = true`, at(10, 0, 10), `mesh = SubResource("box")`, "",
        // Found only from code (%Marker in a script): the unique name alone keeps it.
        `[node name="Holder" type="Node3D" parent="Props"]`, at(20, 0, 20), "",
        `[node name="Marker" type="MeshInstance3D" parent="Props/Holder"]`, `unique_name_in_owner = true`, `mesh = SubResource("box")`, "",
      ],
    ),
  });
  try {
    partition(d, { min_children: 10 }, (r) => {
      assert.equal(r.nodes_moved, 30);
      const world = read(d.dir, MAIN);
      for (const n of ["Special", "Holder", "Marker"]) assert.match(world, new RegExp(`\\[node name="${n}"`), `${n} stays`);
      const moved = chunkNodes(d.dir, r.containers[0].manifest).map((x) => x.node.attrs.name);
      assert.ok(!moved.includes("Special") && !moved.includes("Marker"));
    });
  } finally {
    d.cleanup();
  }
});

test("partition: a node whose NodePaths point out of it stays; one whose NodePaths stay inside it moves", () => {
  const d = project({
    "scenes/watch.gd": "extends Node3D\n@export var target: Node3D\n",
    // A scene whose node points two levels above the scene's root: out of the instance and out of the container.
    "scenes/aim.tscn": [`[gd_scene format=3]`, "", `[node name="Aim" type="Node3D"]`, "", `[node name="Follow" type="RemoteTransform3D" parent="."]`, `remote_path = NodePath("../../../Player")`, ""].join("\n"),
    [MAIN]: scene(
      [`[ext_resource type="Script" path="res://scenes/watch.gd" id="1_w"]`, `[ext_resource type="PackedScene" path="res://scenes/aim.tscn" id="2_a"]`, "", `[sub_resource type="BoxMesh" id="box"]`, ""],
      [
        `[node name="Player" type="Node3D" parent="."]`, "",
        `[node name="Props" type="Node3D" parent="."]`, "",
        ...grid(30, 50, (i, x, z) => [`[node name="Box${i}" type="MeshInstance3D" parent="Props"]`, at(x, 0, z), `mesh = SubResource("box")`]),
        `[node name="Watcher" type="Node3D" parent="Props" node_paths=PackedStringArray("target")]`, at(20, 0, 20), `script = ExtResource("1_w")`, `target = NodePath("../../Player")`, "",
        `[node name="Mesh" type="MeshInstance3D" parent="Props/Watcher"]`, `mesh = SubResource("box")`, "",
        `[node name="Follow" type="RemoteTransform3D" parent="Props"]`, at(30, 0, 30), `remote_path = NodePath("../../Player")`, "",
        `[node name="Mesh" type="MeshInstance3D" parent="Props/Follow"]`, `mesh = SubResource("box")`, "",
        `[node name="Aimer" parent="Props" instance=ExtResource("2_a")]`, at(40, 0, 40), "",
        `[node name="Mesh" type="MeshInstance3D" parent="Props/Aimer"]`, `mesh = SubResource("box")`, "",
        // Points inside itself and at an absolute path: the same after the move.
        `[node name="Lamp" type="Node3D" parent="Props"]`, at(60, 0, 60), "",
        `[node name="Mesh" type="MeshInstance3D" parent="Props/Lamp"]`, `mesh = SubResource("box")`, "",
        `[node name="Hold" type="RemoteTransform3D" parent="Props/Lamp"]`, `remote_path = NodePath("../Mesh")`, "",
        `[node name="Hold2" type="RemoteTransform3D" parent="Props/Lamp"]`, `remote_path = NodePath("/root/Main/Player")`, "",
      ],
    ),
  });
  try {
    partition(d, { min_children: 10 }, (r) => {
      assert.equal(r.containers[0].kept, 3);
      assert.equal(r.nodes_moved, 31);
      const world = new ResourceFile(read(d.dir, MAIN));
      for (const n of ["Watcher", "Follow", "Aimer"]) assert.ok(world.nodes.some((s) => s.attrs.name === n && s.attrs.parent === "Props"), `${n} stays`);
      const moved = chunkNodes(d.dir, r.containers[0].manifest);
      assert.ok(moved.some((x) => x.node.attrs.name === "Lamp"), "Lamp moves");
      assert.ok(!moved.some((x) => ["Watcher", "Follow", "Aimer"].includes(x.node.attrs.name)));
    });
  } finally {
    d.cleanup();
  }
});

test("partition: stand-ins copy the node's material, overlay, shadow mode and layers, and leave hidden meshes out", () => {
  const towers = (name, extra, x0) => grid(6, 200, (i, x, z) => [`[node name="${name}${i}" type="MeshInstance3D" parent="City"]`, at(x0 + x, 20, z), `mesh = SubResource("tower")`, ...extra]);
  const d = project({
    [MAIN]: scene(
      [
        `[sub_resource type="StandardMaterial3D" id="grey"]`, "",
        `[sub_resource type="StandardMaterial3D" id="red"]`, `albedo_color = Color(1, 0, 0, 1)`, "",
        `[sub_resource type="StandardMaterial3D" id="glow"]`, "",
        `[sub_resource type="BoxMesh" id="tower"]`, `material = SubResource("grey")`, `size = Vector3(10, 40, 10)`, "",
      ],
      [
        `[node name="City" type="Node3D" parent="."]`, "",
        ...towers("Plain", [], 0),
        ...towers("Red", [`surface_material_override/0 = SubResource("red")`], 10),
        ...towers("Over", [`material_override = SubResource("red")`, `material_overlay = SubResource("glow")`], 20),
        ...towers("Shadow", [`cast_shadow = 3`, `layers = 5`], 30),
        ...towers("Hidden", [`visible = false`], 40),
      ],
    ),
  });
  try {
    partition(d, { min_children: 20, cell_size: 2000, load_radius: 100 }, (r) => {
      assert.equal(r.nodes_moved, 30);
      const ch = JSON.parse(read(d.dir, r.containers[0].manifest)).chunks;
      assert.equal(ch.length, 1);
      const f = new ResourceFile(read(d.dir, ch[0].lod_scene.slice(6)));
      const mat = (n, k) => (n.has(k) ? f.ext.get(n.get(k).args[0]).attrs.path.replace(/^.*\//, "") : null);
      const groups = f.nodes.slice(1).map((n) => ({ count: f.sub.get(n.get("multimesh").args[0]).get("instance_count"), override: mat(n, "material_override"), overlay: mat(n, "material_overlay"), shadow: n.get("cast_shadow") ?? 1, layers: n.get("layers") ?? 1 }));
      assert.deepEqual(
        groups.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        [
          { count: 6, override: "red.tres", overlay: "glow.tres", shadow: 1, layers: 1 },
          { count: 6, override: "red.tres", overlay: null, shadow: 1, layers: 1 },
          { count: 6, override: null, overlay: null, shadow: 1, layers: 1 },
          { count: 6, override: null, overlay: null, shadow: 3, layers: 5 },
        ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        "the hidden towers have no stand-in, the others look as they do",
      );
    });
  } finally {
    d.cleanup();
  }
});

test("partition: chunk centres and stand-ins are in the container's own space", () => {
  const d = project({
    [MAIN]: scene([`[sub_resource type="BoxMesh" id="tower"]`, `size = Vector3(10, 40, 10)`, ""], [
      `[node name="City" type="Node3D" parent="."]`, at(1000, 0, 0), "",
      ...grid(30, 200, (i, x, z) => [`[node name="T${i}" type="MeshInstance3D" parent="City"]`, at(x, 20, z), `mesh = SubResource("tower")`]),
    ]),
  });
  try {
    partition(d, { min_children: 20, cell_size: 100 }, (r) => {
      const chunks = JSON.parse(read(d.dir, r.containers[0].manifest)).chunks;
      const first = chunks.find((c) => c.id === "City/c_0_0");
      assert.ok(first, `the tower at the container's origin is in cell 0,0: ${chunks.map((c) => c.id)}`);
      assert.deepEqual(first.center, [0, 20, 0]);
      const f = new ResourceFile(read(d.dir, first.lod_scene.slice(6)));
      assert.deepEqual(f.nodes[1].get("transform").args.slice(9), [0, 20, 0], "the stand-in is where the tower is under the streamer");
    });
  } finally {
    d.cleanup();
  }
});

test("partition: a container inside another container is streamed once, by itself", () => {
  const d = project({
    [MAIN]: scene([`[sub_resource type="BoxMesh" id="box"]`, ""], [
      `[node name="Props" type="Node3D" parent="."]`, "",
      ...grid(30, 40, (i, x, z) => [`[node name="Box${i}" type="MeshInstance3D" parent="Props"]`, at(x, 0, z), `mesh = SubResource("box")`]),
      `[node name="Yard" type="Node3D" parent="Props"]`, at(300, 0, 300), "",
      `[node name="Stones" type="Node3D" parent="Props/Yard"]`, "",
      ...grid(30, 3, (i, x, z) => [`[node name="Stone${i}" type="MeshInstance3D" parent="Props/Yard/Stones"]`, at(x, 0, z), `mesh = SubResource("box")`]),
    ]),
  });
  try {
    const nodes0 = new ResourceFile(read(d.dir, MAIN)).nodes.length;
    partition(d, { min_children: 20 }, (r) => {
      assert.deepEqual(r.containers.map((c) => [c.container, c.moved]), [["Props", 30], ["Props/Yard/Stones", 30]]);
      const world = new ResourceFile(read(d.dir, MAIN));
      assert.equal(nodes0 - world.nodes.length, r.nodes_moved, "nodes_moved is what left the world scene");
      assert.ok(world.nodes.some((n) => n.attrs.name === "Yard"), "Yard holds a streamer, so it stays");
      for (const n of world.nodes.filter((s) => s.has("manifest_path"))) assert.ok(existsSync(join(d.dir, n.get("manifest_path").slice(6))));
      const stones = r.containers.flatMap((c) => chunkNodes(d.dir, c.manifest)).filter((x) => /^Stone/.test(x.node.attrs.name));
      assert.equal(stones.length, 30, "every stone is in one chunk");
      assert.equal(new Set(stones.map((x) => x.node.attrs.name)).size, 30);
    });
  } finally {
    d.cleanup();
  }
});

const HOUSE = [
  `[gd_scene format=3]`, "",
  `[sub_resource type="BoxMesh" id="walls"]`, `size = Vector3(8, 5, 10)`, "",
  `[sub_resource type="PrismMesh" id="roof"]`, `size = Vector3(9, 3, 11)`, "",
  `[node name="House" type="Node3D"]`, "",
  `[node name="Walls" type="MeshInstance3D" parent="."]`, `mesh = SubResource("walls")`, "",
  `[node name="Roof" type="MeshInstance3D" parent="."]`, at(0, 4, 0), `mesh = SubResource("roof")`, "",
].join("\n");

test("partition: an instance with editable children keeps the mark in its chunk", () => {
  const d = project({
    "scenes/house.tscn": HOUSE,
    [MAIN]: scene([`[ext_resource type="PackedScene" path="res://scenes/house.tscn" id="1_h"]`, ""], [
      `[node name="Town" type="Node3D" parent="."]`, "",
      ...grid(30, 60, (i, x, z) => [`[node name="House${i}" parent="Town" instance=ExtResource("1_h")]`, at(x, 0, z)]),
      `[node name="Roof" parent="Town/House3" index="1"]`, `visible = false`, "",
      `[editable path="Town/House3"]`, "",
    ]),
  });
  try {
    partition(d, { min_children: 10 }, (r) => {
      assert.equal(r.nodes_moved, 30);
      assert.doesNotMatch(read(d.dir, MAIN), /\[editable/);
      const manifest = JSON.parse(read(d.dir, r.containers[0].manifest));
      const home = manifest.chunks.find((c) => /name="House3"/.test(read(d.dir, c.scene.slice(6))));
      const text = read(d.dir, home.scene.slice(6));
      assert.match(text, /\[node name="Roof" parent="House3" index="1"\]\nvisible = false/);
      assert.match(text, /\n\[editable path="House3"\]\n/);
      assert.equal(manifest.chunks.filter((c) => /\[editable/.test(read(d.dir, c.scene.slice(6)))).length, 1);
      // The hidden roof is not in that chunk's stand-in; the other houses have theirs.
      const meshes = (c) => [...new ResourceFile(read(d.dir, c.lod_scene.slice(6))).ext.values()].map((e) => e.attrs.path.replace(/^.*\//, ""));
      assert.deepEqual(meshes(home), ["house__walls.tres"]);
      assert.deepEqual(meshes(manifest.chunks.find((c) => c !== home)).sort(), ["house__roof.tres", "house__walls.tres"]);
    });
  } finally {
    d.cleanup();
  }
});

test("partition: stand-in meshes of two scenes with the same file name get a file each", () => {
  const house = (size) => [`[gd_scene format=3]`, "", `[sub_resource type="BoxMesh" id="BoxMesh_walls"]`, `size = Vector3(${size})`, "", `[node name="House" type="Node3D"]`, "", `[node name="Walls" type="MeshInstance3D" parent="."]`, `mesh = SubResource("BoxMesh_walls")`, ""].join("\n");
  const d = project({
    "small/house.tscn": house("8, 5, 10"),
    "big/house.tscn": house("40, 25, 60"),
    [MAIN]: scene([`[ext_resource type="PackedScene" path="res://small/house.tscn" id="1_s"]`, `[ext_resource type="PackedScene" path="res://big/house.tscn" id="2_b"]`, ""], [
      `[node name="Town" type="Node3D" parent="."]`, "",
      ...grid(30, 100, (i, x, z) => [`[node name="Small${i}" parent="Town" instance=ExtResource("1_s")]`, at(x, 0, z)]),
      ...grid(30, 100, (i, x, z) => [`[node name="Big${i}" parent="Town" instance=ExtResource("2_b")]`, at(x + 50, 0, z + 50)]),
    ]),
  });
  try {
    partition(d, { min_children: 20, cell_size: 50 }, (r) => {
      assert.equal(r.stand_ins, 60);
      assert.equal(readdirSync(join(d.dir, "scenes/main_chunks/shared")).length, 2);
      for (const ch of JSON.parse(read(d.dir, r.containers[0].manifest)).chunks) {
        const instanced = new ResourceFile(read(d.dir, ch.scene.slice(6))).ext.values().next().value.attrs.path;
        const mesh = new ResourceFile(read(d.dir, ch.lod_scene.slice(6))).ext.values().next().value.attrs.path;
        const size = (p) => new ResourceFile(read(d.dir, p.slice(6))).sections.find((s) => s.tag === "resource" || s.tag === "sub_resource").get("size").args;
        assert.deepEqual(size(mesh), size(instanced), `${ch.lod_scene} draws the mesh of ${instanced}`);
      }
    });
  } finally {
    d.cleanup();
  }
});

test("partition moves nodes with a script or a group: they work again once their chunk is loaded", () => {
  const d = project({
    "scenes/spin.gd": "extends Node3D\n",
    [MAIN]: scene([`[ext_resource type="Script" path="res://scenes/spin.gd" id="1_s"]`, "", `[sub_resource type="BoxMesh" id="box"]`, ""], [
      `[node name="Props" type="Node3D" parent="."]`, "",
      ...grid(30, 50, (i, x, z) => [`[node name="Lamp${i}" type="MeshInstance3D" parent="Props" groups=["lamps"]]`, at(x, 0, z), `mesh = SubResource("box")`, ...(i % 2 ? [`script = ExtResource("1_s")`] : [])]),
    ]),
  });
  try {
    partition(d, { min_children: 20 }, (r) => {
      assert.equal(r.nodes_moved, 30);
      const moved = chunkNodes(d.dir, r.containers[0].manifest);
      assert.equal(moved.filter((x) => Array.isArray(x.node.attrs.groups) && x.node.attrs.groups[0] === "lamps").length, 30);
      assert.equal(moved.filter((x) => x.node.has("script")).length, 15);
    });
  } finally {
    d.cleanup();
  }
});

test("partition: a run that moves nothing writes nothing", () => {
  const refs = (n) => `targets = [${Array.from({ length: n }, (_, i) => `NodePath("../Town/H${i}")`).join(", ")}]`;
  const world = (n) => scene([`[ext_resource type="PackedScene" path="res://scenes/house.tscn" id="1_h"]`, ""], [
    `[node name="Refs" type="Node" parent="."]`, refs(n), "",
    `[node name="Town" type="Node3D" parent="."]`, "",
    ...grid(30, 100, (i, x, z) => [`[node name="H${i}" parent="Town" instance=ExtResource("1_h")]`, at(x, 0, z)]),
  ]);
  // 20 of 30 houses could move and would have stand-ins, but a container needs 24; then every house is referenced.
  for (const [n, args] of [[10, { load_radius: 50 }], [30, { min_children: 0 }]]) {
    const d = project({ "scenes/house.tscn": HOUSE, [MAIN]: world(n) });
    try {
      const before = snapshot(d.dir);
      const r = call("optimizer_fix", { project: d.dir, fix: "partition", scene: MAIN, ...args });
      assert.equal(r.result.partitioned, 0);
      assert.deepEqual([r.files_changed, r.files_created], [[], []], JSON.stringify(args));
      assert.deepEqual(snapshot(d.dir), before);
    } finally {
      d.cleanup();
    }
  }
});
