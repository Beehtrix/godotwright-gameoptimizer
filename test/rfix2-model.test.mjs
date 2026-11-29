// The world model's glTF import, against the second review: naming and the -col/-occ renames stay linear with many
// same-named or unnamed nodes, KHR_node_visibility follows the engine version and an inherited scene's saved
// visible, and a GODOT_single_root file's root keeps its transform only under naming version 2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Project } from "../src/project.mjs";
import { World } from "../src/world.mjs";

const GODOT = (version) => `config_version=5\n\n[application]\n\nconfig/name="T"\nconfig/features=PackedStringArray("${version}", "Forward Plus")\n`;

function project(files, version = "4.7") {
  const dir = mkdtempSync(join(tmpdir(), "go-rfix2-model-"));
  for (const [p, text] of Object.entries({ "project.godot": GODOT(version), ...files })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const ACC = [
  { count: 8, type: "VEC3", componentType: 5126, min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
  { count: 36, type: "SCALAR", componentType: 5125 },
];
const MESH = [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }];
const gltf = (nodes, extensionsUsed) => JSON.stringify({ asset: { version: "2.0" }, ...(extensionsUsed ? { extensionsUsed } : {}), scene: 0, scenes: [{ nodes: [0] }], nodes, meshes: MESH, accessors: ACC });
const placed = (file, name = "M") => `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://${file}" id="1_m"]\n\n[node name="World" type="Node3D"]\n\n[node name="${name}" parent="." instance=ExtResource("1_m")]\n`;
const importOf = (more) => `[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[params]\n\n${more}\n`;
const meshes = (dir, file) => new World(new Project(dir)).flatten(file).objects.filter((o) => o.kind === "mesh");

// ---- scale --------------------------------------------------------------------------------------------------------

test("rfix2-model: 20k glTF nodes named Tree, unnamed, or Wall<i>-col / -occ flatten in well under 8 s (the quadratic code took 11 s and more; slow CI runners need room), with Godot's names", () => {
  const N = 20000;
  const cases = [
    ["same", () => "Tree", ["M/Root/Tree", "M/Root/Tree2", "M/Root/Tree3"]],
    ["unnamed", () => undefined, ["M/Root/Mesh", "M/Root/Mesh2", "M/Root/Mesh3"]],
    ["col", (i) => `Wall${i}-col`, ["M/Root/Wall0", "M/Root/Wall1", "M/Root/Wall2"]],
    ["occ", (i) => `Wall${i}-occ`, ["M/Root/Wall0", "M/Root/Wall1", "M/Root/Wall2"]],
  ];
  for (const [mode, name, first] of cases) {
    const nodes = [{ name: "Root", children: [] }];
    for (let i = 0; i < N; i++) {
      nodes[0].children.push(i + 1);
      nodes.push({ name: name(i), mesh: 0, translation: [i, 0, 0] });
    }
    const p = project({ "city.gltf": gltf(nodes), "world.tscn": placed("city.gltf") });
    try {
      const t0 = performance.now();
      const got = meshes(p.dir, "world.tscn");
      const ms = performance.now() - t0;
      assert.equal(got.length, N, mode);
      assert.deepEqual(got.slice(0, 3).map((o) => o.path), first, mode);
      assert.equal(new Set(got.map((o) => o.path)).size, N, `${mode}: every path is unique`);
      assert.ok(ms < 8000, `${mode}: flatten took ${Math.round(ms)} ms`);
    } finally {
      p.cleanup();
    }
  }
});

test("rfix2-model: names a probe from 2 would give: a literal Tree2 is skipped, and a -col next to its plain name keeps the suffix", () => {
  const names = ["Tree", "Tree2", "Tree", "Tree", "Wall-col", "Wall", "Door-col", "Door-col", "Door2"];
  const nodes = [{ name: "Root", children: names.map((_, i) => i + 1) }, ...names.map((name) => ({ name, mesh: 0 }))];
  const p = project({ "m.gltf": gltf(nodes), "world.tscn": placed("m.gltf") });
  try {
    assert.deepEqual(
      meshes(p.dir, "world.tscn").map((o) => o.path.slice("M/Root/".length)),
      // Door-col2 (the second Door-col) would be Door2 (_fixstr keeps the digits), which its sibling already is.
      ["Tree", "Tree2", "Tree3", "Tree4", "Wall-col", "Wall", "Door", "Door-col2", "Door2"],
    );
  } finally {
    p.cleanup();
  }
});

// ---- KHR_node_visibility ------------------------------------------------------------------------------------------

const LAMP = gltf([{ name: "Root", children: [1] }, { name: "Lamp", mesh: 0, extensions: { KHR_node_visibility: { visible: false } } }], ["KHR_node_visibility"]);

test("rfix2-model: KHR_node_visibility hides a node only where Godot reads it (4.6+, and 4.5 under naming versions 0 and 1)", () => {
  const cases = [
    ["4.3", null, true],
    ["4.4", null, true],
    ["4.5", null, true], // a new 4.5 import uses naming version 2, whose _generate_scene_node does not call set_visible
    ["4.5", 1, false],
    ["4.6", null, false],
    ["4.7", null, false],
    ["4.7", 1, false],
  ];
  for (const [version, naming, visible] of cases) {
    const files = { "lamp.gltf": LAMP, "world.tscn": placed("lamp.gltf", "L") };
    if (naming !== null) files["lamp.gltf.import"] = importOf(`gltf/naming_version=${naming}`);
    const p = project(files, version);
    try {
      const [lamp] = meshes(p.dir, "world.tscn");
      assert.equal(lamp.path, "L/Root/Lamp");
      assert.equal(lamp.visible, visible, `${version}, naming ${naming}`);
    } finally {
      p.cleanup();
    }
  }
});

test("rfix2-model: an inherited scene's saved visible decides both ways, over KHR_node_visibility", () => {
  const inherit = (value) => `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://lamp.gltf" id="1_l"]\n\n[node name="lamp" instance=ExtResource("1_l")]\n\n[node name="Lamp" parent="Root" index="0"]\nvisible = ${value}\n`;
  const shown = gltf([{ name: "Root", children: [1] }, { name: "Lamp", mesh: 0 }]);
  for (const [model, value, visible] of [
    [LAMP, true, true],
    [LAMP, false, false],
    [shown, false, false],
    [shown, true, true],
  ]) {
    const p = project({ "lamp.gltf": model, "lamp.tscn": inherit(value) });
    try {
      assert.equal(meshes(p.dir, "lamp.tscn")[0].visible, visible, `visible = ${value}`);
    } finally {
      p.cleanup();
    }
  }
});

// ---- GODOT_single_root ----------------------------------------------------------------------------------------------

test("rfix2-model: a GODOT_single_root root keeps its glTF transform under naming version 2 only", () => {
  const prop = gltf([{ name: "Prop", translation: [100, 0, 0], children: [1] }, { name: "Box", mesh: 0 }], ["GODOT_single_root"]);
  for (const [version, naming, x] of [
    ["4.3", null, 0],
    ["4.4", null, 0],
    ["4.7", 1, 0],
    ["4.7", 0, 0],
    ["4.7", null, 100],
    ["4.5", 2, 100],
  ]) {
    const files = { "prop.gltf": prop, "world.tscn": placed("prop.gltf", "P") };
    if (naming !== null) files["prop.gltf.import"] = importOf(`gltf/naming_version=${naming}`);
    const p = project(files, version);
    try {
      const [box] = meshes(p.dir, "world.tscn");
      assert.equal(box.path, "P/Box");
      assert.equal(box.transform[9], x, `${version}, naming ${naming}`);
    } finally {
      p.cleanup();
    }
  }
});
