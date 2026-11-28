// Regression tests for the journal (undo safety, folders, paths outside the project), the instancing fix
// (materials, per-node render settings, root names), and the section writer (multi-line values, comments, CRLF,
// .md5 stamps of VRAM-compressed textures, the companion files Godot makes).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { demo, call, read } from "./helpers.mjs";
import { Project, OptimizerError } from "../src/project.mjs";
import { Transaction, undo, journalEntries, UNDO_FORCE_PROP } from "../src/journal.mjs";
import { ResourceFile, parseSections, writeSections } from "../src/godot/tscn.mjs";
import { editProjectSettings } from "../src/fix/settings.mjs";
import { fixInstancing } from "../src/fix/scene.mjs";

const PROJECT_GODOT = `; Engine configuration file.\n\nconfig_version=5\n\n[application]\n\nconfig/name="T"\nrun/main_scene="res://scenes/main.tscn"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n`;

function tmpProject(files, root) {
  const dir = root ?? mkdtempSync(join(tmpdir(), "go-fj-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A grid of MeshInstance3D nodes under `parent`, `count` of them, each with the extra property lines. */
function meshNodes(prefix, parent, count, mesh, extra = [], { x0 = 0, z0 = 0 } = {}) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const x = x0 + (i % 4) * 3;
    const z = z0 + Math.floor(i / 4) * 3;
    out.push(`[node name="${prefix}${i}" type="MeshInstance3D" parent="${parent}"]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${x}, 0, ${z})\nmesh = SubResource("${mesh}")\n${extra.map((l) => l + "\n").join("")}`);
  }
  return out;
}

const CRATE = `[sub_resource type="ArrayMesh" id="crate"]
_surfaces = [{
"aabb": AABB(-0.5, -0.5, -0.5, 1, 1, 1),
"format": 34359742465,
"index_count": 36,
"material": SubResource("wood"),
"primitive": 3,
"vertex_count": 24
}, {
"aabb": AABB(-0.5, 0.5, -0.5, 1, 0.2, 1),
"format": 34359742465,
"index_count": 36,
"material": SubResource("metal"),
"primitive": 3,
"vertex_count": 24
}]
`;

function scene(containers, nodes) {
  const subs = ["red", "blue", "wood", "metal", "painted"].map((id) => `[sub_resource type="StandardMaterial3D" id="${id}"]\nalbedo_color = Color(0.5, 0.5, 0.5, 1)\n`);
  subs.push(`[sub_resource type="BoxMesh" id="box"]\nsize = Vector3(1, 1, 1)\n`, CRATE);
  const head = `[gd_scene load_steps=${subs.length + 1} format=3]\n`;
  const root = `[node name="Main" type="Node3D"]\n`;
  const cont = containers.map((c) => `[node name="${c}" type="Node3D" parent="."]\n`);
  return [head, ...subs, root, ...cont, ...nodes].join("\n");
}

const mmNodes = (file, parent) => file.nodes.filter((n) => n.attrs.type === "MultiMeshInstance3D" && n.attrs.parent === parent);
const countOf = (file, mm) => file.sub.get(mm.get("multimesh").args[0]).get("instance_count");

// ---- instancing -------------------------------------------------------------------------------------------

test("instancing keeps material_override over a surface override, and never repaints a multi-surface mesh", () => {
  const nodes = [
    ...meshNodes("Box", "Crates", 16, "box", ['material_override = SubResource("red")', 'surface_material_override/0 = SubResource("blue")']),
    ...meshNodes("Plain", "Plain", 16, "box", ['surface_material_override/0 = SubResource("blue")']),
    ...meshNodes("Crate", "Multi", 16, "crate", ['surface_material_override/0 = SubResource("painted")']),
  ];
  const p = tmpProject({ "project.godot": PROJECT_GODOT, "scenes/main.tscn": scene(["Crates", "Plain", "Multi"], nodes) });
  try {
    call("optimizer_fix", { project: p.dir, fix: "instancing", scene: "scenes/main.tscn" });
    const file = new ResourceFile(read(p.dir, "scenes/main.tscn"));
    const crates = mmNodes(file, "Crates");
    assert.equal(crates.length, 1);
    assert.equal(crates[0].rawOf("material_override"), 'SubResource("red")', "material_override wins over the surface override, as in Godot");
    // A one-surface mesh: the surface override is the material of the whole geometry.
    assert.equal(mmNodes(file, "Plain")[0].rawOf("material_override"), 'SubResource("blue")');
    // Two surfaces: a MultiMesh-wide material_override would repaint surface 1 too, so these stay nodes.
    assert.equal(mmNodes(file, "Multi").length, 0);
    assert.equal(file.nodes.filter((n) => n.attrs.parent === "Multi" && n.attrs.type === "MeshInstance3D").length, 16);
  } finally {
    p.cleanup();
  }
});

test("instancing keeps cast_shadow modes, layers, lod_bias and fade mode apart and copies them", () => {
  const nodes = [
    ...meshNodes("ShadowOnly", "Rocks", 16, "box", ["cast_shadow = 3"]),
    ...meshNodes("Rock", "Rocks", 16, "box"),
    ...meshNodes("Layer2Post", "Posts", 16, "box", ["layers = 2"]),
    ...meshNodes("Post", "Posts", 16, "box"),
    ...meshNodes("Far", "Far", 16, "box", ["lod_bias = 2.0", "visibility_range_fade_mode = 1", "gi_mode = 2"]),
  ];
  const p = tmpProject({ "project.godot": PROJECT_GODOT, "scenes/main.tscn": scene(["Rocks", "Posts", "Far"], nodes) });
  try {
    const r = call("optimizer_fix", { project: p.dir, fix: "instancing", scene: "scenes/main.tscn" });
    assert.equal(r.result.merged, 80);
    const file = new ResourceFile(read(p.dir, "scenes/main.tscn"));
    const rocks = mmNodes(file, "Rocks");
    assert.equal(rocks.length, 2, "a shadows-only proxy and a visible rock are not one MultiMesh");
    assert.deepEqual(rocks.map((n) => countOf(file, n)), [16, 16]);
    assert.deepEqual(rocks.map((n) => n.rawOf("cast_shadow") ?? "1").sort(), ["1", "3"]);
    const posts = mmNodes(file, "Posts");
    assert.equal(posts.length, 2);
    assert.deepEqual(posts.map((n) => n.rawOf("layers") ?? "1").sort(), ["1", "2"]);
    const far = mmNodes(file, "Far");
    assert.equal(far.length, 1);
    assert.equal(far[0].rawOf("lod_bias"), "2.0");
    assert.equal(far[0].rawOf("visibility_range_fade_mode"), "1");
    assert.equal(far[0].rawOf("gi_mode"), "2");
    // Sibling names stay unique when two sub-groups land in the same cell.
    const names = file.nodes.map((n) => `${n.attrs.parent}/${n.attrs.name}`);
    assert.equal(new Set(names).size, names.length);
  } finally {
    p.cleanup();
  }
});

test("instancing twice under the scene root never makes two siblings with one name", () => {
  const p = tmpProject({ "project.godot": PROJECT_GODOT, "scenes/main.tscn": scene([], meshNodes("Box", ".", 32, "box")) });
  try {
    const first = call("optimizer_fix", { project: p.dir, fix: "instancing", scene: "scenes/main.tscn" });
    assert.equal(first.result.merged, 32);
    writeFileSync(join(p.dir, "scenes/main.tscn"), read(p.dir, "scenes/main.tscn") + "\n" + meshNodes("NewBox", ".", 16, "box").join("\n"));
    const second = call("optimizer_fix", { project: p.dir, fix: "instancing", scene: "scenes/main.tscn" });
    assert.equal(second.result.merged, 16);
    const file = new ResourceFile(read(p.dir, "scenes/main.tscn"));
    const root = file.nodes.filter((n) => n.attrs.parent === ".").map((n) => String(n.attrs.name));
    assert.equal(new Set(root).size, root.length, `unique names under the root: ${root.join(", ")}`);
  } finally {
    p.cleanup();
  }
});

// ---- paths outside the project -----------------------------------------------------------------------------

test("a scene outside the project is refused: nothing is written inside or outside it", () => {
  const base = mkdtempSync(join(tmpdir(), "go-fj-out-"));
  try {
    const sceneText = scene(["Crates"], meshNodes("Box", "Crates", 16, "box"));
    // Shallow: <base>/a/game and <base>/other/scenes/main.tscn.
    tmpProject({ "a/game/project.godot": PROJECT_GODOT, "other/scenes/main.tscn": sceneText }, base);
    const game = join(base, "a/game");
    const outside = join(base, "other/scenes/main.tscn");
    assert.throws(() => call("optimizer_fix", { project: game, fix: "instancing", scene: outside }));
    assert.equal(readFileSync(outside, "utf8"), sceneText, "the outside scene is untouched");
    assert.ok(!existsSync(join(game, ".gameoptimizer")), "no journal was started");
    // Deep: the journal backup of ../../../../world/world.tscn would land on the project's own world/world.tscn.
    const own = scene(["Forest"], meshNodes("Tree", "Forest", 4, "box"));
    tmpProject({ "deep/a/b/c/game/project.godot": PROJECT_GODOT, "deep/a/b/c/game/world/world.tscn": own, "deep/world/world.tscn": sceneText }, base);
    const deep = join(base, "deep/a/b/c/game");
    assert.throws(() => call("optimizer_fix", { project: deep, fix: "instancing", scene: join(base, "deep/world/world.tscn") }));
    assert.equal(read(deep, "world/world.tscn"), own, "the project's own scene is untouched");
    assert.equal(read(base, "deep/world/world.tscn"), sceneText);
    assert.ok(!existsSync(join(deep, ".gameoptimizer")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a transaction refuses to write, delete or back up a path outside the project", () => {
  const p = tmpProject({ "project.godot": PROJECT_GODOT, "a.txt": "a" });
  try {
    const project = new Project(p.dir);
    const tx = new Transaction(project, "test");
    for (const bad of ["../evil.txt", "res://../evil.txt", join(p.dir, "..", "evil.txt"), "a/../../evil.txt", ".", ""]) {
      assert.throws(() => tx.write(bad, "x"), (e) => e instanceof OptimizerError && e.message.includes(bad || '""'), `write ${bad}`);
      assert.throws(() => tx.delete(bad), OptimizerError, `delete ${bad}`);
    }
    tx.write("res://b/c.txt", "c");
    tx.write(join(p.dir, "d.txt"), "d");
    tx.delete("a.txt");
    const r = tx.commit();
    assert.deepEqual(r.created.sort(), ["b/c.txt", "d.txt"]);
    assert.ok(!existsSync(join(p.dir, "..", "evil.txt")));
    // An entry that names a path outside the project (written by 0.2.0 for an outside scene) is not undone.
    const e = journalEntries(project).at(-1);
    const entryFile = join(e.dir, "entry.json");
    const json = JSON.parse(readFileSync(entryFile, "utf8"));
    writeFileSync(entryFile, JSON.stringify({ ...json, changed: ["../../other/main.tscn"] }));
    const refused = undo(project);
    assert.equal(refused.undone, null);
    assert.deepEqual(refused.outside, ["../../other/main.tscn"]);
  } finally {
    p.cleanup();
  }
});

// ---- undo safety -------------------------------------------------------------------------------------------

test("undo refuses to overwrite edits made after the fix, unless forced; 0.2.0 entries undo as before", () => {
  const d = demo({ trees: 40, rocks: 20, houses: 4, lamps: 4, fences: 24, extent: 200, textureSize: 64 });
  try {
    const project = () => new Project(d.dir);
    const lampBefore = read(d.dir, "world/lamp.tscn");
    const fx = call("optimizer_fix", { project: d.dir, fix: "lights" });
    assert.ok(fx.journal);
    assert.ok(fx.files_changed.includes("world/lamp.tscn"));
    const sign = '\n[node name="Sign" type="Label3D" parent="."]\n';
    writeFileSync(join(d.dir, "world/lamp.tscn"), read(d.dir, "world/lamp.tscn") + sign);
    const refused = undo(project());
    assert.equal(refused.undone, null);
    assert.deepEqual(refused.changed_since, ["world/lamp.tscn"]);
    assert.match(refused.message, /world\/lamp\.tscn/);
    assert.match(refused.message, /force/);
    assert.ok(read(d.dir, "world/lamp.tscn").includes("Sign"), "the later edit is still there");
    assert.equal(journalEntries(project()).length, 1, "the entry is kept");
    const forced = undo(project(), undefined, { force: true });
    assert.equal(forced.undone, fx.journal);
    assert.deepEqual(forced.overwritten, ["world/lamp.tscn"]);
    assert.equal(read(d.dir, "world/lamp.tscn"), lampBefore);

    // A file the fix created and the user changed afterwards is not deleted silently either.
    const inst = call("optimizer_fix", { project: d.dir, fix: "install" });
    writeFileSync(join(d.dir, "addons/gameoptimizer/quality_tiers.json"), '{"mine": true}\n');
    const r2 = undo(project());
    assert.equal(r2.undone, null);
    assert.deepEqual(r2.changed_since, ["addons/gameoptimizer/quality_tiers.json"]);
    assert.ok(existsSync(join(d.dir, "addons/gameoptimizer/quality_tiers.json")));
    // Entries written by 0.2.0 have no hashes: they undo as they always did.
    const e = journalEntries(project()).find((x) => x.id === inst.journal);
    const json = JSON.parse(readFileSync(join(e.dir, "entry.json"), "utf8"));
    assert.ok(json.hashes && json.hashes["addons/gameoptimizer/quality_tiers.json"], "the entry stores what the fix wrote");
    delete json.hashes;
    delete json.dirs_created;
    writeFileSync(join(e.dir, "entry.json"), JSON.stringify(json));
    assert.equal(undo(project()).undone, inst.journal);
    assert.ok(!existsSync(join(d.dir, "addons/gameoptimizer/quality_tiers.json")));
    // The schema the undo tool exposes for it.
    assert.equal(UNDO_FORCE_PROP.type, "boolean");
  } finally {
    d.cleanup();
  }
});

function listing(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const n of readdirSync(abs).sort()) {
      if (n === ".gameoptimizer" || n === ".godot") continue;
      const p = join(abs, n);
      const r = rel + n;
      if (statSync(p).isDirectory()) {
        out.push(r + "/");
        walk(p, r + "/");
      } else out.push(r + " " + createHash("sha1").update(readFileSync(p)).digest("hex"));
    }
  };
  walk(dir, "");
  return out;
}

test("undo refuses to take back install while a partitioned scene uses its files, and removes the folders it made", () => {
  const d = demo();
  try {
    const before = listing(d.dir);
    const install = call("optimizer_fix", { project: d.dir, fix: "install" });
    const part = call("optimizer_fix", { project: d.dir, fix: "partition" });
    assert.ok(install.journal && part.journal);
    assert.match(read(d.dir, "world/world.tscn"), /res:\/\/addons\/gameoptimizer\/go_streamer\.gd/);
    const refused = undo(new Project(d.dir), install.journal);
    assert.equal(refused.undone, null);
    assert.match(refused.message, new RegExp(`${part.journal} \\(partition\\)`));
    assert.match(refused.message, /addons\/gameoptimizer\/go_streamer\.gd/);
    assert.ok(existsSync(join(d.dir, "addons/gameoptimizer/go_streamer.gd")));
    // Forcing does not break the scene either: force is about later edits, not about dependencies.
    assert.equal(undo(new Project(d.dir), install.journal, { force: true }).undone, null);
    assert.equal(undo(new Project(d.dir)).undone, part.journal);
    assert.equal(undo(new Project(d.dir)).undone, install.journal);
    assert.deepEqual(listing(d.dir), before, "every file and folder is as it was, no empty addons/ or world_chunks/ left");
  } finally {
    d.cleanup();
  }
});

// ---- project.godot and .import editing ---------------------------------------------------------------------

test("editing project.godot keeps multi-line string values and other sections byte for byte", () => {
  const app = `[application]\n\nconfig/name="T"\nconfig/description="Credits:\n\n\n  Music by A\n\n\n\n  Art by B"\n\n`;
  const text = `; Engine configuration file.\n\nconfig_version=5\n\n${app}[rendering]\n\nanti_aliasing/quality/msaa_3d=2\n`;
  const out = editProjectSettings(text, { "autoload/GOQuality": "*res://addons/gameoptimizer/go_quality.gd", "rendering/occlusion_culling/use_occlusion_culling": true });
  assert.ok(out.includes(app), "the [application] section is unchanged");
  const p = tmpProject({ "project.godot": out });
  try {
    assert.equal(new Project(p.dir).setting("application/config/description"), "Credits:\n\n\n  Music by A\n\n\n\n  Art by B");
  } finally {
    p.cleanup();
  }
  assert.match(out, /\[autoload\]\n\nGOQuality="\*res:\/\/addons\/gameoptimizer\/go_quality.gd"\n\n\[rendering\]/);
  // Removing a setting that is not there changes nothing, and adds no empty section.
  assert.equal(editProjectSettings(text, { "autoload/GOProbe": undefined }), text);
});

test("editing a section keeps the comment lines inside it, in place", () => {
  const text = `config_version=5\n\n[rendering]\n\n; keep 2x MSAA: the trailer capture needs it\nanti_aliasing/quality/msaa_3d=2\n# lights\nlights_and_shadows/positional_shadow/atlas_size=4096\n`;
  const out = editProjectSettings(text, { "rendering/anti_aliasing/quality/msaa_3d": 1, "rendering/occlusion_culling/use_occlusion_culling": true });
  assert.equal(out, `config_version=5\n\n[rendering]\n\n; keep 2x MSAA: the trailer capture needs it\nanti_aliasing/quality/msaa_3d=1\n# lights\nlights_and_shadows/positional_shadow/atlas_size=4096\nocclusion_culling/use_occlusion_culling=true\n`);
  // Removing a key drops only its line.
  assert.equal(editProjectSettings(out, { "rendering/anti_aliasing/quality/msaa_3d": undefined }), out.replace("anti_aliasing/quality/msaa_3d=1\n", ""));
  // A scene section keeps its multi-line values and the lines around an edited property.
  const tscn = `[gd_scene format=3]\n\n[node name="A" type="Node3D"]\nmetadata/text = "one\n\n\ntwo"\nvisible = false\n`;
  const f = new ResourceFile(tscn);
  f.nodes[0].set("visible", "true");
  f.nodes[0].set("visibility_range_end", "50");
  assert.equal(f.toString(), `[gd_scene format=3]\n\n[node name="A" type="Node3D"]\nmetadata/text = "one\n\n\ntwo"\nvisible = true\nvisibility_range_end = 50\n`);
});

function crlf(dir, files) {
  for (const f of files) writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8").replace(/\r?\n/g, "\r\n"));
}

test("fixes keep CRLF line endings: the output is the LF output with CRLF", () => {
  const opts = { trees: 40, rocks: 20, houses: 4, lamps: 4, fences: 24, extent: 200, textureSize: 64 };
  const lf = demo(opts);
  const cr = demo(opts);
  const files = ["project.godot", "world/lamp.tscn", "textures/bark.png.import", "world/world.tscn"];
  try {
    crlf(cr.dir, files);
    for (const fix of ["install", "lights", "textures", "ranges"]) {
      call("optimizer_fix", { project: lf.dir, fix });
      call("optimizer_fix", { project: cr.dir, fix });
    }
    for (const f of files) {
      const out = read(cr.dir, f);
      assert.ok(!/(^|[^\r])\n/.test(out), `${f}: every line still ends in CRLF`);
      assert.equal(out.replace(/\r\n/g, "\n"), read(lf.dir, f), `${f}: same edits as on the LF file`);
    }
    // A parsed CRLF file is written back unchanged when nothing is edited, and edited sections keep CRLF.
    const t = read(cr.dir, "world/lamp.tscn");
    const rf = new ResourceFile(t);
    assert.equal(rf.toString(), t);
    rf.nodes[0].set("visible", "false");
    rf.addResourceSection(Object.assign(parseSections('[sub_resource type="BoxMesh" id="x"]\nsize = Vector3(1, 1, 1)\n')[0], { raw: null }));
    assert.ok(!/(^|[^\r])\n/.test(rf.toString()));
    assert.equal(writeSections(parseSections(t)), t);
  } finally {
    lf.cleanup();
    cr.cleanup();
  }
});

test("textures: the .md5 stamp of an already VRAM-compressed texture (path.s3tc) is deleted and restored by undo", () => {
  const d = demo({ trees: 40, rocks: 20, houses: 4, lamps: 4, fences: 24, extent: 200, textureSize: 64 });
  try {
    // The demo's own ids, and the name Godot really uses: <file>-<md5 of the res:// path>.
    const imp = read(d.dir, "textures/bark.png.import");
    const id = /bark\.png-([^."]+)\.ctex/.exec(imp)[1];
    const hash = createHash("md5").update("res://textures/rock.png").digest("hex");
    const s3tc = (text, file, h) => text.replace(/^path="res:\/\/\.godot\/imported\/([^"]+)\.ctex"$/m, `path.s3tc="res://.godot/imported/${file}-${h}.s3tc.ctex"\npath.etc2="res://.godot/imported/${file}-${h}.etc2.ctex"`).replace(/^compress\/mode=0$/m, "compress/mode=2");
    writeFileSync(join(d.dir, "textures/bark.png.import"), s3tc(imp, "bark.png", id));
    writeFileSync(join(d.dir, "textures/rock.png.import"), s3tc(read(d.dir, "textures/rock.png.import"), "rock.png", hash));
    const stamps = [`.godot/imported/bark.png-${id}.md5`, `.godot/imported/rock.png-${hash}.md5`];
    for (const s of stamps) tmpProject({ [s]: 'source_md5="a"\ndest_md5="b"\n' }, d.dir);
    const r = call("optimizer_fix", { project: d.dir, fix: "textures" });
    const set = Object.fromEntries(r.result.files.map((f) => [f.file, f.set]));
    assert.deepEqual(set["textures/bark.png"], { "mipmaps/generate": true });
    for (const s of stamps) assert.ok(r.files_deleted.includes(s), `${s} deleted so Godot re-imports`);
    for (const s of stamps) assert.ok(!existsSync(join(d.dir, s)));
    undo(new Project(d.dir));
    for (const s of stamps) assert.ok(existsSync(join(d.dir, s)), `${s} restored`);
  } finally {
    d.cleanup();
  }
});

test("a dirty section that keeps every value writes back its original bytes", () => {
  const text = `[gd_scene format=3]\n\n[node name="A" type="Node3D"]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)\n\n[node name="B" type="Node3D" parent="."]\n`;
  const f = new ResourceFile(text);
  f.nodes[0].set("transform", f.nodes[0].rawOf("transform"));
  assert.equal(f.toString(), text);
  // fixInstancing is exported for direct use; a scene without repeated meshes is left alone.
  const p = tmpProject({ "project.godot": PROJECT_GODOT, "scenes/main.tscn": text });
  try {
    const project = new Project(p.dir);
    const tx = new Transaction(project, "instancing", { dryRun: true });
    assert.equal(fixInstancing(project, tx, { scene: "scenes/main.tscn" }).merged, 0);
    assert.equal(tx.size, 0);
  } finally {
    p.cleanup();
  }
});

test("undo: a re-import that rewrites an .import file is not an edit; changed import settings are", () => {
  const d = demo({ trees: 40, rocks: 20, houses: 4, lamps: 4, fences: 24, extent: 200, textureSize: 64 });
  try {
    const before = read(d.dir, "textures/bark.png.import");
    const fx = call("optimizer_fix", { project: d.dir, fix: "textures" });
    assert.ok(fx.files_changed.includes("textures/bark.png.import"));
    // What Godot writes after the re-import: the same [params], other [remap] and [deps], keys in another order.
    const rewrite = (text, edit = (x) => x) => {
      const secs = parseSections(text, { ini: true });
      const params = secs.find((s) => s.tag === "params").props.map((p) => `${p.key}=${p.raw}`).reverse();
      return `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\npath.s3tc="res://.godot/imported/bark.png-x.s3tc.ctex"\nmetadata={\n"imported_formats": ["s3tc_bptc"],\n"vram_texture": true\n}\n\n[deps]\n\nsource_file="res://textures/bark.png"\ndest_files=["res://.godot/imported/bark.png-x.s3tc.ctex"]\n\n[params]\n\n${edit(params).join("\n")}\n`;
    };
    const written = read(d.dir, "textures/bark.png.import");
    writeFileSync(join(d.dir, "textures/bark.png.import"), rewrite(written));
    const r = undo(new Project(d.dir));
    assert.equal(r.undone, fx.journal, r.message);
    assert.equal(read(d.dir, "textures/bark.png.import"), before);
    // The user changed an import setting in the Import dock after the fix: that is an edit.
    const fx2 = call("optimizer_fix", { project: d.dir, fix: "textures" });
    writeFileSync(join(d.dir, "textures/bark.png.import"), rewrite(read(d.dir, "textures/bark.png.import"), (rows) => rows.map((l) => (l.startsWith("mipmaps/limit=") ? "mipmaps/limit=4" : l))));
    const refused = undo(new Project(d.dir));
    assert.equal(refused.undone, null);
    assert.ok(refused.changed_since.includes("textures/bark.png.import"));
    assert.equal(undo(new Project(d.dir), fx2.journal, { force: true }).undone, fx2.journal);
  } finally {
    d.cleanup();
  }
});

test("undo removes the .uid files Godot made for scripts a fix created, and keeps ones that were there", () => {
  const d = demo({ trees: 40, rocks: 20, houses: 4, lamps: 4, fences: 24, extent: 200, textureSize: 64 });
  try {
    const before = listing(d.dir);
    const fx = call("optimizer_fix", { project: d.dir, fix: "install" });
    // Godot 4.4+ writes <script>.uid on its next scan.
    for (const f of readdirSync(join(d.dir, "addons/gameoptimizer"))) if (f.endsWith(".gd")) writeFileSync(join(d.dir, "addons/gameoptimizer", f + ".uid"), "uid://b123\n");
    const r = undo(new Project(d.dir));
    assert.equal(r.undone, fx.journal, r.message);
    assert.ok(r.removed.includes("addons/gameoptimizer/go_quality.gd.uid"));
    assert.deepEqual(listing(d.dir), before, "no addons/ folder left");
    // A .uid that was there before the fix is not the fix's to remove.
    tmpProject({ "addons/gameoptimizer/go_quality.gd.uid": "uid://mine\n" }, d.dir);
    call("optimizer_fix", { project: d.dir, fix: "install" });
    undo(new Project(d.dir));
    assert.equal(read(d.dir, "addons/gameoptimizer/go_quality.gd.uid"), "uid://mine\n");
  } finally {
    d.cleanup();
  }
});
