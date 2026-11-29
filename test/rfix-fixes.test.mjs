// The partition fix: a sub-resource that the world keeps using and the chunks use too stays one resource; the
// ext_resource paths copied into chunk, stand-in and shared files still name the same files from their new folder;
// an instanced scene is read from the folder of the scene that instances it. And the README's undo line says what
// --force does. Every partition case checks that undo restores every byte and that a second run changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { call, read, snapshot } from "./helpers.mjs";
import { ResourceFile } from "../src/godot/tscn.mjs";
import { Project } from "../src/project.mjs";
import { undo } from "../src/journal.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A project with these files (path → text or bytes), `main` as its main scene, and the runtime kit installed. */
function project(main, files) {
  const dir = mkdtempSync(join(tmpdir(), "go-rfix-"));
  writeFileSync(join(dir, "project.godot"), `config_version=5\n\n[application]\n\nconfig/name="Rfix"\nrun/main_scene="res://${main}"\n`);
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  call("optimizer_fix", { project: dir, fix: "install" });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const at = (x, z) => `transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${x}, 0, ${z})`;
const lines = (...l) => l.join("\n") + "\n";

/** Partitions `scene`, then checks idempotence and that undo gives back every byte. Returns the fix's answer. */
function partition(d, scene, args, check) {
  const before = snapshot(d.dir);
  const r = call("optimizer_fix", { project: d.dir, fix: "partition", scene, ...args });
  // files_created is a count past 12 files: what is new on disk instead.
  const after = snapshot(d.dir);
  check(r.result, [...after.keys()].filter((f) => !before.has(f)).sort());
  const again = call("optimizer_fix", { project: d.dir, fix: "partition", scene, ...args });
  assert.equal(again.result.partitioned, 0, "a second run partitions nothing");
  assert.deepEqual([again.files_changed, again.files_created], [[], []], "a second run changes nothing");
  call("optimizer_undo", { project: d.dir });
  assert.deepEqual(snapshot(d.dir), before, "undo restores every byte");
  return r.result;
}

/** Where Godot's text loader finds an [ext_resource] of `owner`: a relative path is read from the owner's folder. */
function extTarget(owner, sec) {
  const p = String(sec.attrs.path);
  if (p.startsWith("res://")) return p.slice(6);
  const dir = posix.dirname(owner);
  return posix.normalize(posix.join(dir === "." ? "" : dir, p));
}

/** The resource a property of `file` (at res path `owner`) names: a file path for an ExtResource, owner::id otherwise. */
function identity(owner, file, raw) {
  const m = /^(ExtResource|SubResource)\("([^"]+)"\)$/.exec(raw ?? "");
  if (!m) return null;
  return m[1] === "ExtResource" ? extTarget(owner, file.ext.get(m[2])) : `${owner}::${m[2]}`;
}

/** Every node's `key` in the world and the files the fix created, as resource identities. */
function usesOf(dir, files, key) {
  const out = [];
  for (const f of files.filter((x) => /\.(tscn|tres)$/.test(x))) {
    const file = new ResourceFile(read(dir, f));
    for (const n of file.nodes) if (n.has(key)) out.push({ file: f, node: String(n.attrs.name), res: identity(f, file, n.rawOf(key)) });
  }
  return out;
}

// A world whose kept Ground (it has a script) and Hill (its own material passes on to the trees' one) use the trees'
// material and mesh: 30 trees on a 2 m grid move into chunks.
const SHARED_WORLD = (local = false) =>
  lines(
    `[gd_scene format=3]`,
    "",
    `[ext_resource type="Script" path="res://tint.gd" id="1_s"]`,
    "",
    `[sub_resource type="NoiseTexture2D" id="noise"]`,
    "",
    `[sub_resource type="StandardMaterial3D" id="mat"]`,
    ...(local ? ["resource_local_to_scene = true"] : []),
    `albedo_color = Color(0.2, 0.6, 0.2, 1)`,
    `albedo_texture = SubResource("noise")`,
    "",
    `[sub_resource type="StandardMaterial3D" id="hill"]`,
    `next_pass = SubResource("mat")`,
    "",
    `[sub_resource type="BoxMesh" id="box"]`,
    "",
    `[sub_resource type="SphereMesh" id="own"]`,
    "",
    `[node name="Main" type="Node3D"]`,
    "",
    `[node name="Ground" type="MeshInstance3D" parent="."]`,
    local ? `mesh = SubResource("own")` : `mesh = SubResource("box")`,
    `material_override = SubResource("mat")`,
    `script = ExtResource("1_s")`,
    "",
    ...(local ? [] : [`[node name="Hill" type="MeshInstance3D" parent="."]`, `mesh = SubResource("own")`, `material_override = SubResource("hill")`, ""]),
    `[node name="Trees" type="Node3D" parent="."]`,
    "",
    ...Array.from({ length: 30 }, (_, i) => [`[node name="T${i}" type="MeshInstance3D" parent="Trees"]`, at((i % 6) * 2, Math.floor(i / 6) * 2), `mesh = SubResource("box")`, `material_override = SubResource("mat")`, ""]).flat(),
  );
const TINT = "extends MeshInstance3D\n\nfunc _ready() -> void:\n\tmaterial_override.albedo_color = Color.RED # reaches every tree: one material\n";

for (const cell of [1000, 6]) {
  test(`partition: a sub-resource that kept and moved nodes share stays one resource (cell_size ${cell})`, () => {
    const d = project("main.tscn", { "main.tscn": SHARED_WORLD(), "tint.gd": TINT });
    try {
      partition(d, "main.tscn", { cell_size: cell }, (r, created) => {
        assert.equal(r.nodes_moved, 30);
        const files = ["main.tscn", ...created];
        const material = usesOf(d.dir, files, "material_override");
        const trees = material.filter((u) => /^T\d+$/.test(u.node));
        assert.equal(trees.length, 30, "every tree is in a chunk, with its material");
        if (cell === 6) assert.ok(material.some((u) => u.node.startsWith("StandIn")), "the stand-ins draw with the material too");
        const ground = material.find((u) => u.node === "Ground");
        assert.match(ground.res, /^main_chunks\/shared\/mat\.tres$/, "the world loads the shared file");
        for (const u of material.filter((x) => x.node !== "Ground" && x.node !== "Hill")) assert.equal(u.res, ground.res, `${u.file} ${u.node}: the same resource as Ground`);
        assert.equal(usesOf(d.dir, files, "mesh").filter((u) => u.node !== "Hill" && !u.node.startsWith("StandIn")).every((u) => u.res === "main_chunks/shared/box.tres"), true, "the mesh too");
        // Hill's own material stays in the world; what it passes on to is the shared file.
        const world = new ResourceFile(read(d.dir, "main.tscn"));
        assert.deepEqual([...world.sub.keys()].sort(), ["hill", "own"], "the world keeps only what nothing else uses");
        assert.equal(identity("main.tscn", world, world.sub.get("hill").rawOf("next_pass")), ground.res);
        // One copy of each: the material's texture is in its file, nowhere else.
        let copies = 0;
        for (const f of files) copies += read(d.dir, f).match(/^\[(?:sub_resource|gd_resource) type="NoiseTexture2D"/gm)?.length ?? 0;
        assert.equal(copies, 1, "the noise texture exists once");
        assert.match(read(d.dir, ground.res), /^albedo_color = Color\(0\.2, 0\.6, 0\.2, 1\)$/m);
      });
    } finally {
      d.cleanup();
    }
  });
}

test("partition: the world keeps its own copies when nothing it keeps uses the moved nodes' resources", () => {
  const text = SHARED_WORLD().replace('mesh = SubResource("box")\nmaterial_override = SubResource("mat")\nscript', 'mesh = SubResource("own")\nscript').replace(/\[node name="Hill"[^]*?\n\n/, "");
  const d = project("main.tscn", { "main.tscn": text, "tint.gd": TINT });
  try {
    partition(d, "main.tscn", { cell_size: 1000 }, (r, created) => {
      assert.equal(r.nodes_moved, 30);
      assert.equal(created.filter((f) => f.includes("/shared/")).length, 0, "one chunk uses them: no shared file");
      const world = read(d.dir, "main.tscn");
      assert.doesNotMatch(world, /_chunks\/shared\//);
      assert.match(world, /\[sub_resource type="SphereMesh" id="own"\]/);
      const chunk = read(d.dir, "main_chunks/Trees/c_0_0.tscn");
      assert.match(chunk, /\[sub_resource type="StandardMaterial3D" id="mat"\]/, "the chunk holds the material itself");
    });
  } finally {
    d.cleanup();
  }
});

test("partition: a resource_local_to_scene material is not moved to the shared folder for the world", () => {
  // Godot duplicates it for every scene it instantiates (SceneState::make_local_resource), so a shared file would
  // not make it one object; its texture, which the copies share, is shared.
  const d = project("main.tscn", { "main.tscn": SHARED_WORLD(true), "tint.gd": TINT });
  try {
    partition(d, "main.tscn", { cell_size: 1000 }, (r, created) => {
      assert.equal(r.nodes_moved, 30);
      assert.deepEqual(created.filter((f) => f.includes("/shared/")), ["main_chunks/shared/noise.tres"]);
      const world = new ResourceFile(read(d.dir, "main.tscn"));
      assert.equal(world.sub.get("mat")?.get("resource_local_to_scene"), true, "the world keeps its own");
      assert.equal(identity("main.tscn", world, world.sub.get("mat").rawOf("albedo_texture")), "main_chunks/shared/noise.tres");
      const chunk = new ResourceFile(read(d.dir, "main_chunks/Trees/c_0_0.tscn"));
      assert.equal(identity("main_chunks/Trees/c_0_0.tscn", chunk, chunk.sub.get("mat").rawOf("albedo_texture")), "main_chunks/shared/noise.tres");
    });
  } finally {
    d.cleanup();
  }
});

// A minimal PNG header: enough for the project to list the file.
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000100000001008020000009091683600000000", "hex");

test("partition: relative ext_resource paths in a world in a subfolder still name the same files from chunk, stand-in and shared files", () => {
  const world = lines(
    `[gd_scene format=3]`,
    "",
    `[ext_resource type="PackedScene" path="tree.tscn" id="1_t"]`,
    `[ext_resource type="Texture2D" path="tex/grass.png" id="2_g"]`,
    `[ext_resource type="Texture2D" uid="uid://bnotregistered" path="../textures/rock.png" id="3_r"]`,
    `[ext_resource type="PackedScene" uid="uid://cnotregistered" path="res://levels/bush.tscn" id="4_b"]`,
    "",
    `[sub_resource type="StandardMaterial3D" id="grass"]`,
    `albedo_texture = ExtResource("2_g")`,
    "",
    `[sub_resource type="StandardMaterial3D" id="rock"]`,
    `albedo_texture = ExtResource("3_r")`,
    "",
    `[sub_resource type="BoxMesh" id="box"]`,
    "",
    `[node name="World" type="Node3D"]`,
    "",
    `[node name="Landmark" parent="." instance=ExtResource("1_t")]`,
    "",
    `[node name="Trees" type="Node3D" parent="."]`,
    "",
    ...Array.from({ length: 30 }, (_, i) => {
      const x = (i % 6) * 2;
      const z = Math.floor(i / 6) * 2;
      if (i % 3 === 0) return [`[node name="T${i}" parent="Trees" instance=ExtResource("1_t")]`, at(x, z), ""];
      if (i % 3 === 1) return [`[node name="B${i}" parent="Trees" instance=ExtResource("4_b")]`, at(x, z), ""];
      return [`[node name="G${i}" type="MeshInstance3D" parent="Trees"]`, at(x, z), `mesh = SubResource("box")`, `material_override = SubResource("grass")`, ""];
    }).flat(),
    // Far from the rest, alone in its cell: its material is written into its chunk.
    `[node name="Rock" type="MeshInstance3D" parent="Trees"]`,
    at(200, 200),
    `mesh = SubResource("box")`,
    `material_override = SubResource("rock")`,
    "",
  );
  const tree = lines(
    `[gd_scene format=3]`,
    "",
    `[ext_resource type="Texture2D" path="tex/bark.png" id="b"]`,
    "",
    `[sub_resource type="StandardMaterial3D" id="bark"]`,
    `albedo_texture = ExtResource("b")`,
    "",
    `[sub_resource type="BoxMesh" id="trunk"]`,
    `material = SubResource("bark")`,
    "",
    `[node name="Tree" type="MeshInstance3D"]`,
    `mesh = SubResource("trunk")`,
    `material_override = SubResource("bark")`,
  );
  const bush = lines(`[gd_scene format=3]`, "", `[sub_resource type="SphereMesh" id="s"]`, "", `[node name="Bush" type="MeshInstance3D"]`, `mesh = SubResource("s")`);
  const d = project("levels/world.tscn", {
    "levels/world.tscn": world,
    "levels/tree.tscn": tree,
    "levels/bush.tscn": bush,
    "levels/tex/grass.png": PNG,
    "levels/tex/bark.png": PNG,
    "textures/rock.png": PNG,
  });
  try {
    partition(d, "levels/world.tscn", { cell_size: 6 }, (r, created) => {
      assert.equal(r.nodes_moved, 31);
      const made = created.filter((f) => /\.(tscn|tres)$/.test(f));
      assert.ok(made.some((f) => f.endsWith("_standin.tscn")), "stand-ins were written");
      assert.ok(made.some((f) => /shared\/tree__bark\.tres$/.test(f)), "a resource of tree.tscn was copied for the stand-ins");
      assert.ok(made.some((f) => /shared\/grass\.tres$/.test(f)), "the grass material is shared");
      const seen = new Set();
      for (const f of made) {
        const file = new ResourceFile(read(d.dir, f));
        for (const [id, sec] of file.ext) {
          const target = extTarget(f, sec);
          assert.ok(existsSync(join(d.dir, target)), `${f}: ext_resource ${id} names res://${target}, which is missing`);
          assert.match(String(sec.attrs.path), /^res:\/\//, `${f}: ${sec.header()}`);
          seen.add(target);
          // What needed no change is copied as it was: uid and all.
          if (target === "levels/bush.tscn") assert.equal(sec.header(), `[ext_resource type="PackedScene" uid="uid://cnotregistered" path="res://levels/bush.tscn" id="4_b"]`);
          if (target === "textures/rock.png") assert.equal(sec.header(), `[ext_resource type="Texture2D" uid="uid://bnotregistered" path="res://textures/rock.png" id="3_r"]`);
        }
      }
      for (const t of ["levels/tree.tscn", "levels/bush.tscn", "levels/tex/grass.png", "levels/tex/bark.png", "textures/rock.png"]) assert.ok(seen.has(t), `something refers to ${t}`);
      // The world scene keeps its own headers (Landmark still uses one): they are read from its folder as before.
      assert.match(read(d.dir, "levels/world.tscn"), /^\[ext_resource type="PackedScene" path="tree\.tscn" id="1_t"\]$/m);
    });
  } finally {
    d.cleanup();
  }
});

test("partition: an instanced scene named by a relative path is read from the instancing scene's folder", () => {
  // lamp.tscn's root points at its parent: in a chunk that path would no longer reach the same node, so the lamp
  // stays. A lamp whose path stays inside it moves. A lamp.tscn at the project root, which does not climb, must not
  // be the one that is read.
  const lamp = (path) => lines(`[gd_scene format=3]`, "", `[sub_resource type="BoxMesh" id="m"]`, "", `[node name="Lamp" type="MeshInstance3D"]`, `mesh = SubResource("m")`, `skeleton = NodePath("${path}")`, "", `[node name="Bulb" type="MeshInstance3D" parent="."]`, `mesh = SubResource("m")`);
  const world = lines(
    `[gd_scene format=3]`,
    "",
    `[ext_resource type="PackedScene" path="tree.tscn" id="1_t"]`,
    `[ext_resource type="PackedScene" path="lamp.tscn" id="2_l"]`,
    "",
    `[node name="World" type="Node3D"]`,
    "",
    `[node name="Trees" type="Node3D" parent="."]`,
    "",
    ...Array.from({ length: 30 }, (_, i) => [`[node name="T${i}" parent="Trees" instance=ExtResource("1_t")]`, at((i % 6) * 3, Math.floor(i / 6) * 3), ""]).flat(),
    `[node name="Lamp" parent="Trees" instance=ExtResource("2_l")]`,
    at(4, 4),
    "",
  );
  const tree = lines(`[gd_scene format=3]`, "", `[sub_resource type="BoxMesh" id="b"]`, "", `[node name="Tree" type="MeshInstance3D"]`, `mesh = SubResource("b")`);
  for (const [path, kept] of [["..", 1], ["Bulb", 0]]) {
    const d = project("levels/world.tscn", { "levels/world.tscn": world, "levels/tree.tscn": tree, "levels/lamp.tscn": lamp(path), "lamp.tscn": lamp("Bulb") });
    try {
      partition(d, "levels/world.tscn", { cell_size: 1000 }, (r) => {
        assert.equal(r.containers[0].kept, kept, `skeleton = NodePath("${path}")`);
        assert.equal(r.nodes_moved, 31 - kept);
        assert.equal(/\[node name="Lamp" parent="Trees"/.test(read(d.dir, "levels/world.tscn")), kept === 1);
      });
    } finally {
      d.cleanup();
    }
  }
});

test("README: --force on optimizer_undo overrides only later edits, as undo does", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const row = readme.split("\n").find((l) => l.startsWith("| `optimizer_undo` |"));
  assert.ok(row, "the README lists optimizer_undo");
  assert.doesNotMatch(row, /undoes it anyway/, "force does not undo a fix that a later one depends on");
  assert.match(row, /later fix touched the same files or uses what this one created \(undo that one first\)/);
  assert.match(row, /edited since \(`--force` overwrites those edits\)/);
  // What the row says: a later fix on the same file refuses even with force.
  const d = project("main.tscn", { "main.tscn": lines(`[gd_scene format=3]`, "", `[node name="Main" type="Node3D"]`) });
  try {
    const later = call("optimizer_fix", { project: d.dir, fix: "settings" });
    assert.ok(later.journal, "settings wrote a journal entry");
    const forced = undo(new Project(d.dir), 1, { force: true });
    assert.equal(forced.undone, null);
    assert.match(forced.message, /Undo those first/);
  } finally {
    d.cleanup();
  }
});
