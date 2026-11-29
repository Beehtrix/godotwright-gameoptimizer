// Rules and the fixes they point at agree: running the plan step a finding names settles it, and a finding no fix
// can settle has none. Plus the GDScript per-frame scopes (_draw, per-frame signals, guards, editor-only code, %Name)
// and the settings that are not safe to write blindly (the physics thread, anisotropic filtering).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Project } from "../src/project.mjs";
import { analyzeScripts, physicsCallsOutsidePhysics } from "../src/analyze/scripts.mjs";
import { recommendedSettings, anisotropicUse } from "../src/analyze/settings.mjs";
import { paraboloidCandidate, rangeable, PARABOLOID_MAX_RANGE } from "../src/analyze/world.mjs";
import { call, demo, read, snapshot } from "./helpers.mjs";
import { lodsSkipped, SKINNED_LOD_MIN_TRIANGLES } from "../src/fix/settings.mjs";

// ---- fixtures -------------------------------------------------------------------------------------------------------

const GODOT = (more = "") => `config_version=5\n\n[application]\n\nconfig/name="T"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n${more}`;

function project(files, settings = "") {
  const dir = mkdtempSync(join(tmpdir(), "go-r2-"));
  for (const [p, text] of Object.entries({ "project.godot": GODOT(settings), ...files })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const audit = (dir) => call("optimizer_audit", { project: dir, detail: "full" });
const find = (a, id) => a.findings.find((f) => f.id === id);
const stepFor = (a, id) => a.plan.steps.find((s) => s.settles.includes(id));
/** Runs the plan step that settles `id` (exactly its args) and audits again. */
function runStep(dir, a, id) {
  const st = stepFor(a, id);
  assert.ok(st, `a plan step settles ${id}`);
  const r = call("optimizer_fix", st.args);
  assert.ok(r.files_changed.length + (r.files_created?.length ?? 0) > 0, `the ${st.args.fix} step changes files: ${JSON.stringify(r.result)}`);
  return { result: r.result, after: audit(dir) };
}

const xf = (x, z, y = 0) => `transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${x}, ${y}, ${z})`;

function lampsScene(ranges) {
  let sc = `[gd_scene format=3]\n\n[node name="Main" type="Node3D"]\n`;
  ranges.forEach((r, i) => (sc += `\n[node name="L${i}" type="OmniLight3D" parent="."]\n${xf(i * 20, 0, 3)}\nshadow_enabled = true\nomni_range = ${r}\n`));
  return sc;
}

// A small rock model (radius 0.32 m) placed 120 times over 385 m, bare or wrapped in a scene of its own.
const ROCK_GLTF = JSON.stringify({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: "Rock", mesh: 0 }], meshes: [{ name: "rock", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], accessors: [{ componentType: 5126, count: 24, type: "VEC3", min: [-0.2, 0, -0.2], max: [0.2, 0.3, 0.2] }, { componentType: 5123, count: 36, type: "SCALAR" }] });
const modelImport = (file, lods = true) => `[remap]\n\nimporter="scene"\nimporter_version=1\ntype="PackedScene"\nuid="uid://b${file.replace(/\W/g, "")}"\npath="res://.godot/imported/${file}-x.scn"\n\n[deps]\n\nsource_file="res://${file}"\n\n[params]\n\nmeshes/generate_lods=${lods}\nmeshes/create_shadow_meshes=true\n`;
function placed(target, count = 120) {
  let sc = `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://${target}" id="1"]\n\n[node name="Main" type="Node3D"]\n`;
  for (let i = 0; i < count; i++) sc += `\n[node name="Rock${i}" parent="." instance=ExtResource("1")]\n${xf((i % 12) * 35, Math.floor(i / 12) * 40)}\n`;
  return sc;
}
function pebbles(count = 120) {
  let sc = `[gd_scene load_steps=2 format=3]\n\n[sub_resource type="BoxMesh" id="m"]\nsize = Vector3(0.3, 0.3, 0.3)\n\n[node name="Main" type="Node3D"]\n`;
  for (let i = 0; i < count; i++) sc += `\n[node name="P${i}" type="MeshInstance3D" parent="."]\n${xf((i % 12) * 35, Math.floor(i / 12) * 40)}\nmesh = SubResource("m")\n`;
  return sc;
}

// ---- world/many-cube-shadow-omnis and the lights fix ----------------------------------------------------------------

test("cube-shadow omnis: the finding points at the lights fix only when the fix settles it", () => {
  assert.equal(PARABOLOID_MAX_RANGE, 25);
  assert.ok(paraboloidCandidate({ kind: "light", type: "OmniLight3D", shadow: true, shadowMode: 1, range: 25 }));
  assert.ok(!paraboloidCandidate({ kind: "light", type: "OmniLight3D", shadow: true, shadowMode: 1, range: 26 }));
  assert.ok(!paraboloidCandidate({ kind: "light", type: "OmniLight3D", shadow: true, shadowMode: 0, range: 10 }));

  // 16 small lamps: the step switches all 16 and the finding is gone.
  const small = project({ "main.tscn": lampsScene(Array(16).fill(10)) });
  // 16 lamps of 30 m: the fix leaves them alone, so the finding has no fix and no step lists it.
  const large = project({ "main.tscn": lampsScene(Array(16).fill(30)) });
  // 10 small and 5 large: switching the small ones leaves 5 cube shadows, under the threshold.
  const mixed = project({ "main.tscn": lampsScene([...Array(10).fill(8), ...Array(5).fill(40)]) });
  try {
    let a = audit(small.dir);
    const f = find(a, "world/many-cube-shadow-omnis");
    assert.deepEqual(f.fix, { fix: "lights", scene: "main.tscn", paraboloid: true });
    let { result, after } = runStep(small.dir, a, "world/many-cube-shadow-omnis");
    assert.equal(result.omni_dual_paraboloid, 16);
    assert.equal(find(after, "world/many-cube-shadow-omnis"), undefined);
    assert.equal(after.plan.steps.find((s) => s.args.fix === "lights"), undefined, "no lights step is left");

    a = audit(large.dir);
    const big = find(a, "world/many-cube-shadow-omnis");
    assert.equal(big.fix, null);
    assert.match(big.detail, /more than 25 m/);
    assert.ok(a.plan.manual.includes("world/many-cube-shadow-omnis"));
    assert.ok(!a.plan.steps.some((s) => s.settles.includes("world/many-cube-shadow-omnis")));
    // The lights step that is there (distance fade) does not switch them, and the finding stays as it was: no fix.
    ({ result, after } = runStep(large.dir, a, "world/lights-without-distance-fade"));
    assert.equal(result.omni_dual_paraboloid, 0);
    assert.equal(find(after, "world/many-cube-shadow-omnis").fix, null);
    assert.equal(after.plan.steps.length, a.plan.steps.length - 1);

    a = audit(mixed.dir);
    assert.equal(find(a, "world/many-cube-shadow-omnis").fix?.paraboloid, true);
    assert.equal(find(a, "world/many-cube-shadow-omnis").metric.switchable, 10);
    ({ result, after } = runStep(mixed.dir, a, "world/many-cube-shadow-omnis"));
    assert.equal(result.omni_dual_paraboloid, 10);
    assert.equal(find(after, "world/many-cube-shadow-omnis"), undefined);
    assert.match(read(mixed.dir, "main.tscn"), /\[node name="L12" type="OmniLight3D" parent="\."\]\n[^[]*omni_range = 40\n[^[]*distance_fade_enabled/);
    assert.doesNotMatch(read(mixed.dir, "main.tscn").split('[node name="L12"')[1], /omni_shadow_mode/, "a 40 m lamp keeps cube shadows");
  } finally {
    for (const p of [small, large, mixed]) p.cleanup();
  }
});

// ---- world/no-visibility-range and world/tiny-shadow-casters: models, skinned meshes and the ranges fix ----------------

test("small meshes inside placed models point at the policy fix, which settles them; nodes of their own at ranges", () => {
  const bare = project({ "rock.gltf": ROCK_GLTF, "rock.gltf.import": modelImport("rock.gltf"), "main.tscn": placed("rock.gltf") });
  const wrapped = project({ "rock.gltf": ROCK_GLTF, "rock.gltf.import": modelImport("rock.gltf"), "rock.tscn": `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://rock.gltf" id="1"]\n\n[node name="RockProp" type="Node3D"]\n\n[node name="Model" parent="." instance=ExtResource("1")]\n`, "main.tscn": placed("rock.tscn") });
  const nodes = project({ "main.tscn": pebbles() });
  try {
    for (const p of [bare, wrapped]) {
      const a = audit(p.dir);
      const range = find(a, "world/no-visibility-range");
      const tiny = find(a, "world/tiny-shadow-casters");
      assert.deepEqual(range.fix, { fix: "policy" });
      assert.deepEqual(tiny.fix, { fix: "policy" });
      assert.equal(range.metric.objects, 120);
      assert.match(range.title, /inside placed models/);
      assert.equal(range.evidence[0].model, "rock.gltf");
      assert.ok(!a.plan.steps.some((s) => s.args.fix === "ranges"), "no ranges step: it cannot edit meshes inside a model");
      const { after } = runStep(p.dir, a, "world/no-visibility-range");
      assert.equal(find(after, "world/no-visibility-range"), undefined);
      assert.equal(find(after, "world/tiny-shadow-casters"), undefined);
      assert.ok(!after.plan.steps.some((s) => s.args.fix === "policy"));
    }
    // The policy switched off again in its settings file: the findings come back.
    writeFileSync(join(bare.dir, "addons/gameoptimizer/world_policy.json"), '{"enabled": false}\n');
    assert.deepEqual(find(audit(bare.dir), "world/no-visibility-range").fix, { fix: "policy" });

    // MeshInstance3D nodes: the ranges fix edits them, and running its step settles both findings.
    const a = audit(nodes.dir);
    assert.deepEqual(find(a, "world/no-visibility-range").fix, { fix: "ranges", scene: "main.tscn" });
    assert.deepEqual(find(a, "world/tiny-shadow-casters").fix, { fix: "ranges", scene: "main.tscn", shadows: true });
    const { result, after } = runStep(nodes.dir, a, "world/no-visibility-range");
    assert.equal(result.ranges_set, 120);
    assert.equal(result.shadows_off, 120);
    assert.equal(find(after, "world/no-visibility-range"), undefined);
    assert.equal(find(after, "world/tiny-shadow-casters"), undefined);
  } finally {
    for (const p of [bare, wrapped, nodes]) p.cleanup();
  }
});

test("nodes and models in one scene: the ranges step, then the policy step, and both findings are gone", () => {
  // 120 MeshInstance3D pebbles and 120 placed rocks; then 120 skinned pebbles, which the ranges fix leaves alone.
  let both = `[gd_scene load_steps=3 format=3]\n\n[ext_resource type="PackedScene" path="res://rock.gltf" id="1"]\n\n[sub_resource type="BoxMesh" id="m"]\nsize = Vector3(0.3, 0.3, 0.3)\n\n[node name="Main" type="Node3D"]\n`;
  for (let i = 0; i < 120; i++) both += `\n[node name="P${i}" type="MeshInstance3D" parent="."]\n${xf((i % 12) * 35, Math.floor(i / 12) * 40)}\nmesh = SubResource("m")\n\n[node name="Rock${i}" parent="." instance=ExtResource("1")]\n${xf((i % 12) * 35 + 5, Math.floor(i / 12) * 40)}\n`;
  const mixed = project({ "rock.gltf": ROCK_GLTF, "rock.gltf.import": modelImport("rock.gltf"), "main.tscn": both });
  const skinned = project({ "main.tscn": pebbles().replace(/mesh = SubResource\("m"\)\n/g, 'mesh = SubResource("m")\nskeleton = NodePath("..")\n') });
  try {
    let a = audit(mixed.dir);
    let f = find(a, "world/no-visibility-range");
    assert.deepEqual(f.fix, { fix: "ranges", scene: "main.tscn" });
    assert.equal(f.metric.objects, 120);
    assert.equal(f.metric.in_models, 120);
    assert.match(f.detail, /Another 120 are meshes inside placed models/);
    let { after } = runStep(mixed.dir, a, "world/no-visibility-range");
    f = find(after, "world/no-visibility-range");
    assert.deepEqual(f.fix, { fix: "policy" }, "what is left is the model meshes");
    assert.deepEqual(find(after, "world/tiny-shadow-casters").fix, { fix: "policy" });
    ({ after } = runStep(mixed.dir, after, "world/no-visibility-range"));
    assert.equal(find(after, "world/no-visibility-range"), undefined);
    assert.equal(find(after, "world/tiny-shadow-casters"), undefined);

    a = audit(skinned.dir);
    f = find(a, "world/no-visibility-range");
    assert.deepEqual(f.fix, { fix: "policy" });
    assert.match(f.title, /^120 small skinned meshes are drawn at any distance$/);
    assert.equal(f.evidence[0].skinned, true);
  } finally {
    mixed.cleanup();
    skinned.cleanup();
  }
});

test("ranges: one section placed at several sizes is counted as the fix sizes it (its largest copy)", () => {
  // A pebble scene placed 240 times, 120 of them scaled up to a boulder: the fix sizes the one section for the
  // boulder (radius over 0.35 m), so it keeps its shadow, and the rule must not count the 120 small copies as tiny.
  let sc = `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://pebble.tscn" id="1"]\n\n[node name="Main" type="Node3D"]\n`;
  for (let i = 0; i < 240; i++) {
    const s = i % 2 ? 4 : 1;
    sc += `\n[node name="P${i}" parent="." instance=ExtResource("1")]\ntransform = Transform3D(${s}, 0, 0, 0, ${s}, 0, 0, 0, ${s}, ${(i % 12) * 35}, 0, ${Math.floor(i / 12) * 40})\n`;
  }
  const p = project({ "pebble.tscn": `[gd_scene load_steps=2 format=3]\n\n[sub_resource type="BoxMesh" id="m"]\nsize = Vector3(0.3, 0.3, 0.3)\n\n[node name="Pebble" type="MeshInstance3D"]\nmesh = SubResource("m")\n`, "main.tscn": sc });
  try {
    const a = audit(p.dir);
    assert.equal(find(a, "world/tiny-shadow-casters"), undefined, "the section's largest copy is not tiny");
    const r = call("optimizer_fix", { project: p.dir, fix: "ranges", scene: "main.tscn" });
    assert.equal(r.result.shadows_off, 0);
  } finally {
    p.cleanup();
  }
});

test("rangeable: what the ranges fix can edit", () => {
  assert.ok(rangeable({ kind: "mesh", aabb: [0, 0, 0, 1, 1, 1] }));
  assert.ok(!rangeable({ kind: "mesh", aabb: [0, 0, 0, 1, 1, 1], modelPath: "rock.glb" }));
  assert.ok(!rangeable({ kind: "mesh", aabb: [0, 0, 0, 1, 1, 1], skinned: true }));
  assert.ok(!rangeable({ kind: "mesh", aabb: null }));
});

// ---- world/heavy-meshes ---------------------------------------------------------------------------------------------

test("world/heavy-meshes: quiet for a model imported with LODs, and settled by the lods fix when they are off", () => {
  const statue = JSON.stringify({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: "Statue", mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], accessors: [{ componentType: 5126, count: 60000, type: "VEC3", min: [-1, 0, -1], max: [1, 3, 1] }, { componentType: 5125, count: 360000, type: "SCALAR" }] });
  const sc = `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://statue.gltf" id="1"]\n\n[node name="Main" type="Node3D"]\n\n[node name="Statue" parent="." instance=ExtResource("1")]\n`;
  const on = project({ "statue.gltf": statue, "statue.gltf.import": modelImport("statue.gltf", true), "main.tscn": sc });
  const off = project({ "statue.gltf": statue, "statue.gltf.import": modelImport("statue.gltf", false), "main.tscn": sc });
  try {
    assert.equal(find(audit(on.dir), "world/heavy-meshes"), undefined);
    const a = audit(off.dir);
    assert.equal(find(a, "world/heavy-meshes").evidence[0].triangles, 120000);
    const { after } = runStep(off.dir, a, "models/lods-disabled");
    assert.equal(find(after, "world/heavy-meshes"), undefined);
    assert.equal(find(after, "models/lods-disabled"), undefined);
  } finally {
    on.cleanup();
    off.cleanup();
  }
});

// ---- models/lods-disabled and the lods fix ---------------------------------------------------------------------------

/** A glTF model of `triangles` triangles; `skinned` gives its mesh node a skin with one joint. */
function modelGltf(name, triangles, { skinned = false } = {}) {
  return JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: skinned ? [0, 1] : [0] }],
    nodes: [{ name, mesh: 0, ...(skinned ? { skin: 0 } : {}) }, ...(skinned ? [{ name: "Bone" }] : [])],
    ...(skinned ? { skins: [{ joints: [1] }] } : {}),
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ componentType: 5126, count: triangles, type: "VEC3", min: [-1, 0, -1], max: [1, 2, 1] }, { componentType: 5125, count: triangles * 3, type: "SCALAR" }],
  });
}
function modelsScene(files) {
  let sc = `[gd_scene load_steps=${files.length + 1} format=3]\n`;
  files.forEach((f, i) => (sc += `\n[ext_resource type="PackedScene" path="res://${f}" id="${i + 1}"]\n`));
  sc += `\n[node name="Main" type="Node3D"]\n`;
  files.forEach((f, i) => (sc += `\n[node name="M${i}" parent="." instance=ExtResource("${i + 1}")]\n${xf(i * 10, 0)}\n`));
  return sc;
}

test("lodsSkipped: skinned models under 20k triangles, the ones the lods fix leaves alone", () => {
  assert.equal(SKINNED_LOD_MIN_TRIANGLES, 20000);
  assert.equal(lodsSkipped({ skins: 1, triangles: 19999 }), true);
  assert.equal(lodsSkipped({ skins: 2, triangles: 20000 }), false);
  assert.equal(lodsSkipped({ skins: 0, triangles: 500 }), false);
  assert.equal(lodsSkipped({}), false);
});

test("models/lods-disabled lists what the lods fix settles: audit -> fix lods -> quiet -> undo -> back; a small skinned model is left to both", () => {
  const files = {
    "statue.gltf": modelGltf("Statue", 8000),
    "statue.gltf.import": modelImport("statue.gltf", false),
    "dragon.gltf": modelGltf("Dragon", 30000, { skinned: true }),
    "dragon.gltf.import": modelImport("dragon.gltf", false),
    "hero.gltf": modelGltf("Hero", 12000, { skinned: true }),
    "hero.gltf.import": modelImport("hero.gltf", false),
    "main.tscn": modelsScene(["statue.gltf", "dragon.gltf", "hero.gltf"]),
  };
  const p = project(files);
  // Only the small skinned model: nothing to report, and the fix has nothing to do.
  const onlyHero = project({ "hero.gltf": files["hero.gltf"], "hero.gltf.import": files["hero.gltf.import"], "main.tscn": modelsScene(["hero.gltf"]) });
  try {
    const a = audit(p.dir);
    const f = find(a, "models/lods-disabled");
    assert.deepEqual(f.evidence.map((e) => e.file), ["dragon.gltf", "statue.gltf"], "largest first; the 12k skinned hero is not listed");
    assert.match(f.title, /^2 models/);
    assert.deepEqual(f.fix, { fix: "lods" });
    const before = snapshot(p.dir);
    const { result, after } = runStep(p.dir, a, "models/lods-disabled");
    assert.deepEqual(result.files.map((x) => x.file).sort(), ["dragon.gltf", "statue.gltf"], "the fix turns LODs on for exactly the listed models");
    assert.equal(find(after, "models/lods-disabled"), undefined, "the step settles the finding");
    assert.match(read(p.dir, "hero.gltf.import"), /meshes\/generate_lods=false/, "the hero keeps its import");
    assert.match(read(p.dir, "dragon.gltf.import"), /meshes\/generate_lods=true/);
    assert.deepEqual(call("optimizer_fix", { project: p.dir, fix: "lods" }).files_changed, [], "a second run changes nothing");
    call("optimizer_undo", { project: p.dir });
    assert.deepEqual(snapshot(p.dir), before, "undo restores every byte");
    assert.deepEqual(find(audit(p.dir), "models/lods-disabled").evidence.map((e) => e.file), ["dragon.gltf", "statue.gltf"], "and the finding is back");

    assert.equal(find(audit(onlyHero.dir), "models/lods-disabled"), undefined);
    assert.equal(call("optimizer_fix", { project: onlyHero.dir, fix: "lods", dry_run: true }).result.models, 0);
  } finally {
    p.cleanup();
    onlyHero.cleanup();
  }
});

// ---- settings/recommended and the settings fix: the audit's own context ------------------------------------------------

const gdLines = (...lines) => lines.join("\n") + "\n";
const settingsOf = (r) => r.evidence.map((e) => [e.setting, e.set]);

test("the settings fix writes exactly what settings/recommended lists: a world built from code", () => {
  const p = project({
    "main.tscn": `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://world.gd" id="1"]\n\n[node name="Main" type="Node3D"]\nscript = ExtResource("1")\n`,
    "world.gd": gdLines("extends Node3D", "", "func _ready() -> void:", "\tvar box := BoxMesh.new()", "\tfor i in 5000:", "\t\tvar m := MeshInstance3D.new()", "\t\tm.mesh = box", "\t\tm.position = Vector3(i % 100, 0, i / 100) * 8.0", "\t\tadd_child(m)"),
  });
  try {
    const a = audit(p.dir);
    assert.ok(find(a, "script/mesh-node-per-object"), "the world is built in a loop");
    // The context of the settings rules rides along, but stays out of the JSON.
    assert.deepEqual(a.ctx, { is3d: true, openWorld: true, manyBodies: false, hasQualityKit: false, target: "desktop" });
    assert.ok(!Object.keys(a).includes("ctx") && !("ctx" in JSON.parse(JSON.stringify(a))));
    const rec = find(a, "settings/recommended");
    assert.match(rec.detail, /with an open world/);
    const listed = settingsOf(rec);
    assert.ok(listed.some(([k, v]) => k === "rendering/limits/spatial_indexer/threaded_cull_minimum_instances" && v === 500), JSON.stringify(listed));
    const { result, after } = runStep(p.dir, a, "settings/recommended");
    assert.deepEqual(result.settings.map((x) => [x.setting, x.to]), listed, "the fix writes the list, no more and no less");
    assert.equal(find(after, "settings/recommended"), undefined);
  } finally {
    p.cleanup();
  }
});

test("the settings fix writes exactly what settings/recommended lists: a 2D game for phones, through the plan's step", () => {
  const presets = `[preset.0]\n\nname="Android"\nplatform="Android"\n\n[preset.0.options]\n\ngradle_build/use_gradle_build=false\n`;
  const p = project({ "main.tscn": `[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="S" type="Sprite2D" parent="."]\n`, "export_presets.cfg": presets });
  try {
    const mobile = () => call("optimizer_audit", { project: p.dir, detail: "full", target: "mobile" });
    const a = mobile();
    assert.equal(a.ctx.is3d, false);
    assert.equal(a.ctx.target, "mobile");
    const rec = find(a, "settings/recommended");
    const listed = settingsOf(rec);
    assert.deepEqual(listed, [["rendering/textures/vram_compression/import_etc2_astc", true]], "a 2D game: the target's needs only");
    const step = stepFor(a, "settings/recommended");
    assert.deepEqual(step.args, { project: p.dir, fix: "settings", target: "mobile" }, "the step carries the audit's target");
    assert.match(step.cli, / --target mobile$/);
    const before = snapshot(p.dir);
    const r = call("optimizer_fix", step.args);
    assert.deepEqual(r.result.settings.map((x) => [x.setting, x.to]), listed);
    const text = read(p.dir, "project.godot");
    for (const k of ["occlusion_culling", "import_s3tc_bptc", "use_debanding"]) assert.ok(!text.includes(k), `no 3D setting in a 2D game: ${k}`);
    assert.equal(find(mobile(), "settings/recommended"), undefined);
    call("optimizer_undo", { project: p.dir });
    assert.deepEqual(snapshot(p.dir), before);
    // Without a target the audit and its step are the desktop ones, as before.
    assert.deepEqual(stepFor(audit(p.dir), "settings/recommended")?.args ?? { project: p.dir, fix: "settings" }, { project: p.dir, fix: "settings" });
  } finally {
    p.cleanup();
  }
});

// ---- world/no-occluders and world/sdfgi-open-world --------------------------------------------------------------------

test("world/no-occluders is manual work: no settings step claims it, before or after the settings fix", () => {
  const d = demo();
  try {
    let a = audit(d.dir);
    const f = find(a, "world/no-occluders");
    assert.equal(f.fix, null);
    assert.match(f.detail, /use_occlusion_culling/);
    assert.ok(a.plan.manual.includes("world/no-occluders"));
    assert.ok(!a.plan.steps.some((s) => s.settles.includes("world/no-occluders")));
    call("optimizer_fix", { project: d.dir, fix: "settings" });
    a = audit(d.dir);
    assert.doesNotMatch(find(a, "world/no-occluders").detail, /use_occlusion_culling/, "the setting is on now: only baking is left");
    assert.equal(a.plan.steps.find((s) => s.args.fix === "settings"), undefined, "the settings step is settled");
  } finally {
    d.cleanup();
  }
});

test("world/sdfgi-open-world goes quiet once the install step has put GOQuality in", () => {
  const sc = `[gd_scene load_steps=3 format=3]\n\n[sub_resource type="Environment" id="env"]\nsdfgi_enabled = true\n\n[sub_resource type="BoxMesh" id="m"]\n\n[node name="Main" type="Node3D"]\n\n[node name="WorldEnvironment" type="WorldEnvironment" parent="."]\nenvironment = SubResource("env")\n\n[node name="A" type="MeshInstance3D" parent="."]\nmesh = SubResource("m")\n\n[node name="B" type="MeshInstance3D" parent="."]\n${xf(400, 0)}\nmesh = SubResource("m")\n`;
  const p = project({ "main.tscn": sc });
  try {
    const a = audit(p.dir);
    assert.deepEqual(find(a, "world/sdfgi-open-world").fix, { fix: "install" });
    const { after } = runStep(p.dir, a, "world/sdfgi-open-world");
    assert.equal(find(after, "world/sdfgi-open-world"), undefined);
    assert.equal(after.plan.steps.find((s) => s.args.fix === "install"), undefined, "no install step is left");
  } finally {
    p.cleanup();
  }
});

// ---- GDScript per-frame scopes ------------------------------------------------------------------------------------------

function scripts(files) {
  const p = project(files);
  try {
    return new Map(analyzeScripts(new Project(p.dir)).findings.map((f) => [f.id, f]));
  } finally {
    p.cleanup();
  }
}
const gd = (...lines) => lines.join("\n") + "\n";
const lines = (f) => (f?.evidence ?? []).map((e) => e.line);

test("_draw is per-frame only when a per-frame function asks for a redraw", () => {
  const draw = ['func _draw() -> void:', '\tvar font := load("res://ui/font.tres")', '\tvar icon := get_node("Icon") as Sprite2D', "\tdraw_string(font, Vector2.ZERO, icon.name)"];
  const once = scripts({ "hud.gd": gd("extends Node2D", "", "func _ready() -> void:", "\tqueue_redraw()", "", ...draw) });
  assert.equal(once.size, 0, JSON.stringify([...once.keys()]));
  const other = scripts({ "hud.gd": gd("extends Node2D", "@onready var minimap := $Minimap", "", "func _process(_d: float) -> void:", "\tminimap.queue_redraw()", "", ...draw) });
  assert.ok(!other.has("script/load-in-frame"), "redrawing another node does not redraw this one");
  const every = scripts({ "hud.gd": gd("extends Node2D", "", "func _process(_d: float) -> void:", "\t_tick()", "", "func _tick() -> void:", "\tqueue_redraw()", "", ...draw) });
  assert.deepEqual(lines(every.get("script/load-in-frame")), [10]);
  assert.deepEqual(lines(every.get("script/lookup-every-frame")), [11]);
});

test("functions connected to per-frame signals are per-frame code", () => {
  const body = ["func _tick() -> void:", '\tvar player := get_node("../Player")', '\tvar spark := load("res://fx/spark.png")', '\tvar foes := get_tree().get_nodes_in_group("enemies")'];
  for (const connect of ["get_tree().process_frame.connect(_tick)", 'get_tree().process_frame.connect(Callable(self, "_tick"))', 'get_tree().connect("process_frame", _tick)', "get_tree().physics_frame.connect(self._tick.bind())", "RenderingServer.frame_post_draw.connect(_tick)"]) {
    const ids = scripts({ "manager.gd": gd("extends Node", "", "func _ready() -> void:", `\t${connect}`, "", ...body) });
    assert.deepEqual(lines(ids.get("script/lookup-every-frame")), [7, 9], connect);
    assert.deepEqual(lines(ids.get("script/load-in-frame")), [8], connect);
  }
  const quiet = scripts({
    "manager.gd": gd("extends Node", "", "func _ready() -> void:", "\tget_tree().process_frame.connect(_tick, CONNECT_ONE_SHOT)", "\tawait get_tree().process_frame", "\ttimer.timeout.connect(_tick)", "", ...body),
  });
  assert.equal(quiet.size, 0, JSON.stringify([...quiet.keys()]));
});

test("script/print-every-frame: a print behind a guard is quiet, one that runs every frame is not", () => {
  const guarded = scripts({ "p.gd": gd("extends Node3D", "", "func _process(_d: float) -> void:", '\tif Input.is_action_just_pressed("debug_dump"):', '\t\tprint("player at ", global_position)', "\tif OS.is_debug_build(): print(global_position)") });
  assert.ok(!guarded.has("script/print-every-frame"));
  const throttled = scripts({ "p.gd": gd("extends Node3D", "var t := 0.0", "", "func _process(d: float) -> void:", "\tt += d", "\tif t < 1.0:", "\t\treturn", "\tprint(t)") });
  assert.ok(!throttled.has("script/print-every-frame"), "after a throttling return");
  const every = scripts({ "p.gd": gd("extends Node3D", "", "func _process(_d: float) -> void:", "\tprint(global_position)", "\tfor e in get_children():", "\t\tprint(e)") });
  assert.deepEqual(lines(every.get("script/print-every-frame")), [4, 6], "top level and inside a loop");
});

test("editor-only code in @tool scripts is not the game's frame", () => {
  const tool = scripts({
    "gizmo.gd": gd("@tool", "extends Node3D", "", "func _process(_d: float) -> void:", "\tif not Engine.is_editor_hint():", "\t\treturn", '\tvar g := get_node("Gizmo")', '\tvar cfg := FileAccess.open("res://gizmo.cfg", FileAccess.READ)', "\t_draw_gizmo()", "", "func _draw_gizmo() -> void:", '\tvar m := load("res://gizmo.tres")'),
    "inline.gd": gd("@tool", "extends Node3D", "", "func _process(_d: float) -> void:", "\tif not Engine.is_editor_hint(): return", '\tvar g := get_node("Gizmo")'),
    "block.gd": gd("@tool", "extends Node3D", "", "func _process(_d: float) -> void:", "\tif Engine.is_editor_hint():", '\t\tvar gizmo := get_node("Gizmo")', "\t\tgizmo.visible = true"),
  });
  assert.equal(tool.size, 0, JSON.stringify([...tool.values()].map((f) => f.evidence)));
  // The other way round: the editor returns early and the rest is the game's code.
  const game = scripts({ "game.gd": gd("@tool", "extends Node3D", "", "func _process(_d: float) -> void:", "\tif Engine.is_editor_hint():", "\t\treturn", '\tvar p := get_node("Player")', '\tvar cfg := FileAccess.open("user://save.cfg", FileAccess.READ)') });
  assert.deepEqual(lines(game.get("script/lookup-every-frame")), [7]);
  assert.deepEqual(lines(game.get("script/file-io-every-frame")), [8]);
  // A guard inside another block does not make the rest of the function editor-only.
  const nested = scripts({ "n.gd": gd("@tool", "extends Node3D", "var on := true", "", "func _process(_d: float) -> void:", "\tif on:", "\t\tif not Engine.is_editor_hint():", "\t\t\treturn", '\tvar p := get_node("Player")') });
  assert.deepEqual(lines(nested.get("script/lookup-every-frame")), [9]);
});

test("%UniqueName lookups, not the modulo operator", () => {
  const modulo = scripts({ "grid.gd": gd("extends Node2D", "const COLUMNS := 8", "var index := 0", "var columns := 8", "", "func _process(_d: float) -> void:", "\tvar col := (index)%COLUMNS", "\tvar row := arr()[0]%COLUMNS", "\tvar c := index %COLUMNS", "\tvar d := index %columns", '\tvar s := "%d" %index', "", "func arr() -> Array:", "\treturn [index]") });
  assert.ok(!modulo.has("script/lookup-every-frame"), JSON.stringify(modulo.get("script/lookup-every-frame")?.evidence));
  const unique = scripts({ "hud.gd": gd("extends Control", "", "func _process(_d: float) -> void:", "\t%HealthBar.value = 3", "\tvar l := %health_label as Label", "\tif %Panel.visible:", "\t\tpass", "\tfoo(%Bar)", "", "func foo(n: Node) -> int:", "\treturn %Score.get_index()") });
  assert.deepEqual(lines(unique.get("script/lookup-every-frame")), [4, 5, 6, 8, 11]);
});

// ---- the physics thread -------------------------------------------------------------------------------------------------

function crates(script) {
  let sc = `[gd_scene load_steps=4 format=3]\n\n[ext_resource type="Script" path="res://picker.gd" id="1"]\n\n[sub_resource type="BoxMesh" id="m"]\n\n[sub_resource type="BoxShape3D" id="s"]\n\n[node name="Main" type="Node3D"]\nscript = ExtResource("1")\n\n[node name="Ground" type="MeshInstance3D" parent="."]\nmesh = SubResource("m")\n`;
  for (let i = 0; i < 220; i++) sc += `\n[node name="Crate${i}" type="RigidBody3D" parent="."]\n${xf(i % 20, Math.floor(i / 20), 1)}\n\n[node name="Shape" type="CollisionShape3D" parent="Crate${i}"]\nshape = SubResource("s")\n`;
  return project({ "main.tscn": sc, "picker.gd": script });
}
const ray = (fn, ...pre) => gd("extends Node3D", "", ...pre, `func ${fn}:`, "\tvar q := PhysicsRayQueryParameters3D.create(Vector3.ZERO, Vector3.DOWN * 100.0)", "\tvar hit := get_world_3d().direct_space_state.intersect_ray(q)");

test("physics/3d/run_on_separate_thread is never written by the settings fix", () => {
  const input = crates(ray("_unhandled_input(event: InputEvent) -> void"));
  const physics = crates(ray("_physics_process(_d: float) -> void"));
  try {
    for (const p of [input, physics]) {
      const pr = new Project(p.dir);
      assert.ok(!recommendedSettings(pr, { is3d: true, manyBodies: true }).some((r) => r.path === "physics/3d/run_on_separate_thread"));
      const a = audit(p.dir);
      assert.ok(!find(a, "settings/recommended").evidence.some((e) => e.setting === "physics/3d/run_on_separate_thread"));
      const dry = call("optimizer_fix", { project: p.dir, fix: "settings", dry_run: true });
      assert.ok(dry.result.settings.length > 0);
      assert.ok(!dry.result.settings.some((s) => s.setting === "physics/3d/run_on_separate_thread"));
    }
    // A ray cast from _unhandled_input would get a null space state: no word about the thread at all.
    assert.deepEqual(physicsCallsOutsidePhysics(new Project(input.dir)).map((h) => [h.file, h.line, h.func]), [["picker.gd", 5, "_unhandled_input"]]);
    assert.equal(find(audit(input.dir), "physics/run-on-separate-thread"), undefined);
    // Ray casts only in _physics_process: a manual finding with the restriction, risk gameplay.
    assert.deepEqual(physicsCallsOutsidePhysics(new Project(physics.dir)), []);
    const f = find(audit(physics.dir), "physics/run-on-separate-thread");
    assert.equal(f.risk, "gameplay");
    assert.equal(f.fix, null);
    assert.match(f.detail, /restricts API access to only physics process/);
    // Once set by hand, quiet.
    writeFileSync(join(physics.dir, "project.godot"), GODOT("\n[physics]\n\n3d/run_on_separate_thread=true\n"));
    assert.equal(find(audit(physics.dir), "physics/run-on-separate-thread"), undefined);
  } finally {
    input.cleanup();
    physics.cleanup();
  }
});

test("physicsCallsOutsidePhysics: what the physics process alone reaches is fine, anything else is not", () => {
  const p = project({
    "a.gd": gd("extends CharacterBody3D", "", "func _physics_process(_d: float) -> void:", "\t_probe()", "\tmove_and_slide()", "", "func _probe() -> void:", "\tvar s := get_world_3d().direct_space_state"),
    "b.gd": gd("extends Node3D", "", "func _process(_d: float) -> void:", "\t_probe()", "", "func _physics_process(_d: float) -> void:", "\t_probe()", "", "func _probe() -> void:", "\t$Ray.force_raycast_update()"),
    "c.gd": gd("extends Node3D", "@onready var space := get_world_3d().direct_space_state"),
    "d.gd": gd("extends Node3D", "", "func _ready() -> void:", "\tget_tree().physics_frame.connect(_step)", "", "func _step() -> void:", "\tvar s := get_world_3d().direct_space_state"),
    "e.gd": gd("extends CharacterBody2D", "", "func _process(_d: float) -> void:", "\tmove_and_slide()"),
    "f.gd": gd("extends Node", "", "func _process(_d: float) -> void:", "\tvar s := get_world_2d().direct_space_state"),
    "Mover.cs": "public partial class Mover : CharacterBody3D\n{\n    public override void _PhysicsProcess(double delta)\n    {\n        MoveAndSlide();\n    }\n\n    public override void _Input(InputEvent e)\n    {\n        var s = GetWorld3D().DirectSpaceState;\n    }\n}\n",
  });
  try {
    const hits = physicsCallsOutsidePhysics(new Project(p.dir)).map((h) => `${h.file}:${h.line}:${h.func}`);
    assert.deepEqual(hits.sort(), ["Mover.cs:10:_Input", "b.gd:10:_probe", "c.gd:2:null"]);
  } finally {
    p.cleanup();
  }
});

// ---- anisotropic filtering and the visual mark -----------------------------------------------------------------------

const scene3d = `[gd_scene format=3]\n\n[sub_resource type="BoxMesh" id="m"]\n\n[node name="Main" type="Node3D"]\n\n[node name="Box" type="MeshInstance3D" parent="."]\nmesh = SubResource("m")\n`;

test("anisotropic_filtering_level is recommended only where something uses anisotropic filtering", () => {
  const ANISO = "rendering/textures/default_filters/anisotropic_filtering_level";
  const cases = [
    [{}, "", false, "default materials"],
    [{ "ground.tres": '[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\ntexture_filter = 3\n' }, "", false, "linear with mipmaps"],
    [{ "ground.tres": '[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\ntexture_filter = 5\n' }, "", true, "a BaseMaterial3D anisotropic filter"],
    [{ "hud.tscn": '[gd_scene format=3]\n\n[node name="Hud" type="Sprite2D"]\ntexture_filter = 4\n' }, "", false, "CanvasItem 4 is linear with mipmaps"],
    [{ "hud.tscn": '[gd_scene format=3]\n\n[node name="Hud" type="Sprite2D"]\ntexture_filter = 6\n' }, "", true, "CanvasItem 6 is linear with mipmaps anisotropic"],
    [{ "sign.tscn": '[gd_scene format=3]\n\n[node name="Sign" type="Sprite3D"]\ntexture_filter = 4\n' }, "", true, "a Sprite3D (BaseMaterial3D enum)"],
    [{ "road.gdshader": "shader_type spatial;\nuniform sampler2D albedo : filter_linear_mipmap_anisotropic;\n" }, "", true, "a shader hint"],
    [{ "m.tscn": '[gd_scene format=3]\n\n[sub_resource type="Shader" id="s"]\ncode = "shader_type spatial;\nuniform sampler2D t : filter_nearest_mipmap_anisotropic;\n"\n\n[node name="M" type="Node3D"]\n' }, "", true, "an embedded shader"],
    [{}, "\n[rendering]\n\ntextures/decals/filter=5\n", true, "the decal filter"],
  ];
  for (const [files, settings, want, why] of cases) {
    const p = project({ "main.tscn": scene3d, ...files }, settings);
    try {
      const pr = new Project(p.dir);
      assert.equal(!!anisotropicUse(pr), want, why);
      const rec = recommendedSettings(pr, { is3d: true });
      assert.equal(rec.some((r) => r.path === ANISO), want, why);
      if (want) {
        const a = audit(p.dir);
        assert.equal(find(a, "settings/recommended").evidence.find((e) => e.setting === ANISO).visual, true);
        call("optimizer_fix", { project: p.dir, fix: "settings" });
        assert.equal(find(audit(p.dir), "settings/recommended"), undefined, `settled: ${why}`);
      }
    } finally {
      p.cleanup();
    }
  }
});

test("settings/recommended marks the entries that change the picture", () => {
  const p = project({ "main.tscn": scene3d, "ground.tres": '[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\ntexture_filter = 5\n' });
  const plain = project({ "main.tscn": scene3d }, "\n[rendering]\n\nanti_aliasing/quality/use_debanding=true\n");
  try {
    const f = find(audit(p.dir), "settings/recommended");
    const visual = f.evidence.filter((e) => e.visual).map((e) => e.setting);
    assert.deepEqual(visual.sort(), ["rendering/anti_aliasing/quality/use_debanding", "rendering/textures/default_filters/anisotropic_filtering_level"]);
    assert.ok(f.evidence.filter((e) => !e.visual).every((e) => !("visual" in e)));
    assert.equal(f.risk, "visual-safe");
    const g = find(audit(plain.dir), "settings/recommended");
    assert.ok(g.evidence.every((e) => !e.visual));
    assert.equal(g.risk, "safe");
  } finally {
    p.cleanup();
    plain.cleanup();
  }
});
