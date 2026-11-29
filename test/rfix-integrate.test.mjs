// Review fixes that span areas: the world rules report what the world model leaves out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { audit } from "../src/audit.mjs";

const GODOT = `config_version=5\n\n[application]\n\nconfig/name="T"\nrun/main_scene="res://world.tscn"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n`;
const BOXES = (bad) =>
  `[gd_scene format=3]\n\n[sub_resource type="BoxMesh" id="BoxMesh_1"]\n\n[node name="World" type="Node3D"]\n\n[node name="A" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_1")\n\n[node name="B" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${bad}, 0, 0)\nmesh = SubResource("BoxMesh_1")\n\n[node name="Child" type="OmniLight3D" parent="B"]\n`;

test("audit: world/non-finite-transform names a node with a nan or inf transform, and a sound scene has none", async () => {
  for (const [bad, expected] of [["nan", true], ["inf", true], ["3", false]]) {
    const dir = mkdtempSync(join(tmpdir(), "go-rfix-int-"));
    try {
      for (const [p, text] of Object.entries({ "project.godot": GODOT, "world.tscn": BOXES(bad) })) {
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        writeFileSync(join(dir, p), text);
      }
      const r = await audit(dir, {});
      const f = r.findings.find((x) => x.id === "world/non-finite-transform");
      assert.equal(!!f, expected, `${bad}: ${r.findings.map((x) => x.id).join(", ")}`);
      if (f) {
        assert.equal(f.scene, "world.tscn");
        assert.deepEqual(f.evidence, [{ node: "B", file: "world.tscn", value: "transform" }]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("instancing leaves out a mesh with a nan transform: it has no world cell", async () => {
  const { World } = await import("../src/world.mjs");
  const { Project } = await import("../src/project.mjs");
  const { instancingGroups } = await import("../src/analyze/world.mjs");
  const nodes = Array.from({ length: 13 }, (_, i) => `[node name="R${i}" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${i === 0 ? "nan" : i * 3}, 0, 0)\nmesh = SubResource("BoxMesh_1")\n`).join("\n");
  const dir = mkdtempSync(join(tmpdir(), "go-rfix-int-"));
  try {
    writeFileSync(join(dir, "project.godot"), GODOT);
    writeFileSync(join(dir, "world.tscn"), `[gd_scene format=3]\n\n[sub_resource type="BoxMesh" id="BoxMesh_1"]\n\n[node name="World" type="Node3D"]\n\n${nodes}`);
    const flat = new World(new Project(dir)).flatten("world.tscn");
    const [group] = instancingGroups(flat);
    assert.equal(group.count, 12);
    assert.ok(group.items.every((o) => o.path !== "R0"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
