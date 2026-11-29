// Regression tests for the audit-rule review fixes: overrides of inherited scenes in objectProps, the S3TC/BPTC
// import guard from export_presets.cfg, the findings an unapplied runtime kit hides, the textures fix only where it
// edits, and the explain topic of physics/run-on-separate-thread. Each rule is tested both ways.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { call, read, snapshot } from "./helpers.mjs";
import { Project } from "../src/project.mjs";
import { World } from "../src/world.mjs";
import { objectProps } from "../src/analyze/materials.mjs";
import { exportsDesktop } from "../src/analyze/targets.mjs";
import { recommendedSettings } from "../src/analyze/settings.mjs";
import { EXPLAIN, resolveExplain } from "../src/explain.mjs";
import { encodePng } from "../src/png.mjs";

const S3TC = "rendering/textures/vram_compression/import_s3tc_bptc";

/** A project in a temp dir: `rendering` lines go into [rendering] of project.godot, `files` are written as given. */
function project({ renderer = "Forward Plus", version = "4.5", rendering = [], files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-rfix-rules-"));
  let text = `config_version=5\n\n[application]\n\nconfig/name="T"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("${version}", "${renderer}")\n`;
  if (rendering.length) text += `\n[rendering]\n\n${rendering.join("\n")}\n`;
  writeFileSync(join(dir, "project.godot"), text);
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const audit = (dir, target) => call("optimizer_audit", { project: dir, detail: "full", ...(target ? { target } : {}) });
const ids = (r) => r.findings.map((f) => f.id);
const find = (r, id) => r.findings.find((f) => f.id === id);
const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join("\n");
const at = (x) => `transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${x}, 0, 0)`;
/** A main scene that places `n` copies of `scene` in a row. */
const placing = (scene, n, extra = "") => `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://${scene}" id="1"]\n\n[node name="Main" type="Node3D"]\n\n${many(n, (i) => `[node name="E${i + 1}" parent="." instance=ExtResource("1")]\n${at((i + 1) * 3)}\n`)}${extra}`;
/** A scene that inherits `base` and writes `lines` on the node at `path` ("." the root). */
const inheriting = (base, path, lines, { ext = "" } = {}) => `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://${base}" id="1"]\n${ext}\n[node name="Base" instance=ExtResource("1")]\n${path === "." ? lines.join("\n") + "\n" : `\n[node name="${path}" parent="." index="0"]\n${lines.join("\n")}\n`}`;

// ---- objectProps: the overrides of every scene in an inheritance chain ------------------------------------------

const LAMP = `[gd_scene format=3]\n\n[node name="Lamp" type="Node3D"]\n\n[node name="Snd" type="AudioStreamPlayer3D" parent="."]\n`;

test("audio: an inherited scene that sets max_distance, placed by a third scene, is quiet; one that does not is reported", () => {
  const good = project({ files: { "lamp.tscn": LAMP, "enemy.tscn": inheriting("lamp.tscn", "Snd", ["max_distance = 25.0"]), "main.tscn": placing("enemy.tscn", 12) } });
  const bad = project({ files: { "lamp.tscn": LAMP, "enemy.tscn": inheriting("lamp.tscn", "Snd", ["volume_db = -3.0"]), "main.tscn": placing("enemy.tscn", 12) } });
  try {
    assert.ok(!ids(audit(good.dir)).includes("audio/players-without-max-distance"), "the variant's max_distance applies to every copy");
    const f = find(audit(bad.dir), "audio/players-without-max-distance");
    assert.ok(f, "a variant without max_distance still counts");
    assert.deepEqual(f.evidence[0], { file: "lamp.tscn", node: "Snd", copies: 12, autoplay: false });
  } finally {
    good.cleanup();
    bad.cleanup();
  }
});

test("materials: an inherited scene that swaps an alpha material for an opaque one, placed 60 times, is quiet", () => {
  const glass = `[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\ntransparency = 1\nalbedo_color = Color(1, 1, 1, 0.5)\n`;
  const solid = `[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\nalbedo_color = Color(0.5, 0.4, 0.3, 1)\n`;
  const base = `[gd_scene load_steps=3 format=3]\n\n[ext_resource type="Material" path="res://glass.tres" id="1"]\n\n[sub_resource type="BoxMesh" id="BoxMesh_1"]\n\n[node name="Crate" type="MeshInstance3D"]\nmesh = SubResource("BoxMesh_1")\nmaterial_override = ExtResource("1")\n`;
  // The variant's own ext_resource ids: "2" exists only in crate_solid.tscn, so the value resolves in that file.
  const variant = inheriting("base.tscn", ".", ['material_override = ExtResource("2")', "visibility_range_end = 80.0"], { ext: `[ext_resource type="Material" path="res://solid.tres" id="2"]\n` });
  const files = { "glass.tres": glass, "solid.tres": solid, "base.tscn": base, "crate_solid.tscn": variant };
  const good = project({ files: { ...files, "main.tscn": placing("crate_solid.tscn", 60) } });
  const bad = project({ files: { ...files, "main.tscn": placing("base.tscn", 60) } });
  try {
    assert.ok(!ids(audit(good.dir)).includes("materials/alpha-blend-on-many"), "every placed crate draws with solid.tres");
    const f = find(audit(bad.dir), "materials/alpha-blend-on-many");
    assert.ok(f, "the base scene itself still draws with glass.tres");
    assert.equal(f.evidence[0].material, "glass.tres");
    assert.equal(f.evidence[0].instances, 60);
    // objectProps agrees with the world model, which already applies the variant's visibility_range_end.
    const p = new Project(good.dir);
    const world = new World(p);
    const flat = world.flatten("main.tscn");
    const props = objectProps(world, flat);
    const i = flat.objects.findIndex((o) => o.kind === "mesh");
    assert.equal(flat.objects[i].scene, "base.tscn");
    assert.deepEqual(props(i)("material_override"), { value: { $: "ExtResource", args: ["2"] }, file: "crate_solid.tscn" });
    assert.equal(props(i)("visibility_range_end").value, 80);
  } finally {
    good.cleanup();
    bad.cleanup();
  }
});

test("objectProps: every file of an inheritance chain is a layer, the scene nearer the top wins", () => {
  const files = {
    "lamp.tscn": LAMP,
    "enemy.tscn": inheriting("lamp.tscn", "Snd", ["max_distance = 25.0", "unit_size = 4.0"]),
    "top.tscn": inheriting("enemy.tscn", "Snd", ["unit_size = 8.0"]),
    // The instancing scene writes on the node inside the copy: it wins over the whole chain.
    "main.tscn": placing("top.tscn", 1, `\n[node name="Snd" parent="E1" index="0"]\nmax_distance = 60.0\n`),
  };
  const p = project({ files });
  try {
    const world = new World(new Project(p.dir));
    const at = (scene) => {
      const flat = world.flatten(scene);
      const i = flat.objects.findIndex((o) => o.type === "AudioStreamPlayer3D");
      return objectProps(world, flat)(i);
    };
    // Two levels of inheritance at the top: the middle file's value is kept, the top file's wins where it writes.
    assert.deepEqual(at("top.tscn")("max_distance"), { value: 25, file: "enemy.tscn" });
    assert.deepEqual(at("top.tscn")("unit_size"), { value: 8, file: "top.tscn" });
    assert.deepEqual(at("enemy.tscn")("max_distance"), { value: 25, file: "enemy.tscn" });
    assert.equal(at("lamp.tscn")("max_distance"), undefined);
    // The same chain placed by a third scene.
    assert.deepEqual(at("main.tscn")("max_distance"), { value: 60, file: "main.tscn" });
    assert.deepEqual(at("main.tscn")("unit_size"), { value: 8, file: "top.tscn" });
  } finally {
    p.cleanup();
  }
});

// ---- import_s3tc_bptc: only for a game that exports S3TC/BPTC textures -------------------------------------------

const PRESET = (n, name, platform, options = []) => `[preset.${n}]\n\nname="${name}"\nplatform="${platform}"\nrunnable=true\nexport_filter="all_resources"\nscript_export_mode=2\n\n[preset.${n}.options]\n\n${options.join("\n")}\n`;
const MOBILE = ['renderer/rendering_method="mobile"', "textures/vram_compression/import_etc2_astc=true", "textures/vram_compression/import_s3tc_bptc=false", "occlusion_culling/use_occlusion_culling=true", "anti_aliasing/quality/use_debanding=true"];
const MESH = `[gd_scene load_steps=2 format=3]\n\n[sub_resource type="BoxMesh" id="BoxMesh_1"]\n\n[node name="Main" type="Node3D"]\n\n[node name="M" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_1")\n`;

test("exportsDesktop: which presets ship S3TC/BPTC textures (the exporters' preset features)", () => {
  const cases = [
    [null, undefined],
    [PRESET(0, "Android", "Android"), false],
    [PRESET(0, "Android", "Android") + "\n" + PRESET(1, "iOS", "iOS") + "\n" + PRESET(2, "Vision", "visionOS"), false],
    [PRESET(0, "Win", "Windows Desktop"), true],
    [PRESET(0, "Win ARM", "Windows Desktop", ["texture_format/s3tc_bptc=false", "texture_format/etc2_astc=true"]), false],
    [PRESET(0, "Linux", "Linux"), true],
    [PRESET(0, "Linux", "Linux/X11"), true],
    [PRESET(0, "Mac", "macOS", ['binary_format/architecture="universal"']), true],
    [PRESET(0, "Mac", "macOS", ['binary_format/architecture="arm64"']), false],
    [PRESET(0, "Web", "Web"), true],
    [PRESET(0, "Web", "Web", ["vram_texture_compression/for_desktop=false", "vram_texture_compression/for_mobile=true"]), false],
    [PRESET(0, "Android", "Android") + "\n" + PRESET(1, "Win", "Windows Desktop"), true],
    [PRESET(0, "Console", "Some Console"), true], // an exporter this list does not know may ship S3TC
  ];
  for (const [cfg, want] of cases) {
    const p = project({ files: cfg ? { "export_presets.cfg": cfg } : {} });
    try {
      assert.equal(exportsDesktop(new Project(p.dir)), want, cfg ?? "no presets");
    } finally {
      p.cleanup();
    }
  }
});

test("settings: an Android-only game is not asked for import_s3tc_bptc, for target mobile, vr or none; a desktop preset is", () => {
  const android = project({ renderer: "Mobile", rendering: MOBILE, files: { "main.tscn": MESH, "export_presets.cfg": PRESET(0, "Android", "Android", ["shader_baker/enabled=true"]) } });
  const both = project({ renderer: "Mobile", rendering: MOBILE, files: { "main.tscn": MESH, "export_presets.cfg": PRESET(0, "Android", "Android") + "\n" + PRESET(1, "Windows", "Windows Desktop") } });
  const none = project({ renderer: "Mobile", rendering: MOBILE, files: { "main.tscn": MESH } });
  const s3tc = (r) => (find(r, "settings/recommended")?.evidence ?? []).some((e) => e.setting === S3TC);
  try {
    for (const target of ["mobile", "vr", undefined]) assert.ok(!s3tc(audit(android.dir, target)), `android only, target ${target}`);
    assert.ok(!ids(audit(android.dir, "mobile")).includes("settings/recommended"), "a mobile project set up right is quiet");
    const before = snapshot(android.dir);
    // The settings fix reads the same context (audit().ctx): it writes nothing either.
    const dry = call("optimizer_fix", { project: android.dir, fix: "settings", target: "mobile", dry_run: true });
    assert.deepEqual(dry.result.settings, []);
    assert.deepEqual(snapshot(android.dir), before);
    // Shipping a desktop build too, or no presets yet (unknown): the recommendation stays, and the fix writes it.
    for (const p of [both, none]) assert.ok(s3tc(audit(p.dir, "mobile")), p.dir);
    const dryBoth = call("optimizer_fix", { project: both.dir, fix: "settings", target: "mobile", dry_run: true });
    assert.deepEqual(dryBoth.result.settings.map((s) => s.setting), [S3TC]);
    assert.ok(recommendedSettings(new Project(none.dir), { target: "mobile" }).some((r) => r.path === S3TC));
  } finally {
    for (const p of [android, both, none]) p.cleanup();
  }
});

test("fix textures: writes import_s3tc_bptc only when a preset ships S3TC/BPTC; undo restores every byte", () => {
  const png = encodePng(256, 256, Buffer.alloc(256 * 256 * 4, 90));
  const mat = `[gd_resource type="StandardMaterial3D" format=3]\n\n[ext_resource type="Texture2D" path="res://rock.png" id="1"]\n\n[resource]\nalbedo_texture = ExtResource("1")\n`;
  const scene = `[gd_scene load_steps=3 format=3]\n\n[ext_resource type="Material" path="res://rock.tres" id="1"]\n\n[sub_resource type="BoxMesh" id="BoxMesh_1"]\nmaterial = ExtResource("1")\n\n[node name="Main" type="Node3D"]\n\n[node name="M" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_1")\n`;
  const imp = `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\ncompress/mode=0\nmipmaps/generate=false\n`;
  const files = { "main.tscn": scene, "rock.png": png, "rock.png.import": imp, "rock.tres": mat };
  const android = project({ renderer: "Mobile", rendering: MOBILE, files: { ...files, "export_presets.cfg": PRESET(0, "Android", "Android") } });
  const desktop = project({ renderer: "Mobile", rendering: MOBILE, files: { ...files, "export_presets.cfg": PRESET(0, "Windows", "Windows Desktop") } });
  try {
    for (const [p, wants] of [[android, false], [desktop, true]]) {
      const before = snapshot(p.dir);
      const fx = call("optimizer_fix", { project: p.dir, fix: "textures" });
      assert.equal(fx.result.textures, 1);
      assert.match(read(p.dir, "rock.png.import"), /compress\/mode=2/);
      assert.equal(/import_s3tc_bptc=true/.test(read(p.dir, "project.godot")), wants, p.dir);
      if (!wants) assert.equal(read(p.dir, "project.godot"), Buffer.from(before.get("project.godot"), "base64").toString(), "project.godot untouched");
      call("optimizer_undo", { project: p.dir, id: fx.journal });
      assert.deepEqual(snapshot(p.dir), before);
    }
  } finally {
    android.cleanup();
    desktop.cleanup();
  }
});

// ---- runtime/kit-not-applied names every finding the kit keeps quiet --------------------------------------------

const ENV_SCENE = (env) => `[gd_scene load_steps=3 format=3]\n\n[sub_resource type="BoxMesh" id="BoxMesh_1"]\n\n[sub_resource type="Environment" id="Env_1"]\n${env.join("\n")}\n\n[node name="Main" type="Node3D"]\n\n[node name="WE" type="WorldEnvironment" parent="."]\nenvironment = SubResource("Env_1")\n\n[node name="A" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_1")\n\n[node name="B" type="MeshInstance3D" parent="."]\n${at(400)}\nmesh = SubResource("BoxMesh_1")\n`;
const FOG = ["environment/volumetric_fog/volume_size=128", "environment/volumetric_fog/volume_depth=128"];

test("runtime/kit-not-applied: the raised fog buffer and SDFGI on an open world are named as hidden by the kit", () => {
  const heavy = project({ rendering: FOG, files: { "main.tscn": ENV_SCENE(["sdfgi_enabled = true", "volumetric_fog_enabled = true"]) } });
  const light = project({ files: { "main.tscn": ENV_SCENE(["volumetric_fog_enabled = true"]) } });
  try {
    // Without the kit both are reported: the masked list mirrors what the audit says then.
    const r0 = ids(audit(heavy.dir));
    for (const id of ["environment/volumetric-fog-resolution", "world/sdfgi-open-world"]) assert.ok(r0.includes(id), id);
    for (const p of [heavy, light]) call("optimizer_fix", { project: p.dir, fix: "install" });
    const r = audit(heavy.dir);
    assert.ok(!ids(r).includes("environment/volumetric-fog-resolution") && !ids(r).includes("world/sdfgi-open-world"), "the kit keeps them quiet");
    const f = find(r, "runtime/kit-not-applied");
    assert.ok(f, ids(r).join(" "));
    assert.deepEqual(f.metric.masked, ["environment/volumetric-fog-resolution", "world/sdfgi-open-world"]);
    assert.ok(f.detail.includes("(here: environment/volumetric-fog-resolution, world/sdfgi-open-world)"));
    assert.ok(f.evidence.some((e) => e.quiet_while_kit_installed === "world/sdfgi-open-world" && e.title === "SDFGI is on"));
    // Default buffer, no SDFGI: nothing hidden.
    assert.deepEqual(find(audit(light.dir), "runtime/kit-not-applied").metric.masked, []);
    assert.match(EXPLAIN["runtime-kit"].text, /volumetric fog buffer, SDFGI on an open world/);
  } finally {
    heavy.cleanup();
    light.cleanup();
  }
});

// ---- the textures fix only where it edits -----------------------------------------------------------------------

/** A DDS header as texture_loader_dds.cpp reads it: DXT5 (DDPF_FOURCC), no mipmaps. */
function dds5(width, height) {
  const b = Buffer.alloc(128);
  b.write("DDS ", 0, "latin1");
  b.writeUInt32LE(124, 4);
  b.writeUInt32LE(0x1007, 8);
  b.writeUInt32LE(height, 12);
  b.writeUInt32LE(width, 16);
  b.writeUInt32LE(32, 76);
  b.writeUInt32LE(0x4, 80);
  b.write("DXT5", 84, "latin1");
  b.writeUInt32LE(0x1000, 108);
  return b;
}
const matOn = (file, type = "Texture2D") => `[gd_resource type="StandardMaterial3D" format=3]\n\n[ext_resource type="${type}" path="res://${file}" id="1"]\n\n[resource]\nalbedo_texture = ExtResource("1")\n`;
const meshWith = (mats) => `[gd_scene load_steps=${mats.length + 1} format=3]\n\n${mats.map((m, i) => `[ext_resource type="Material" path="res://${m}" id="${i + 1}"]\n`).join("")}\n${mats.map((_, i) => `[sub_resource type="BoxMesh" id="Box_${i}"]\nmaterial = ExtResource("${i + 1}")\n`).join("\n")}\n[node name="Main" type="Node3D"]\n\n${mats.map((_, i) => `[node name="M${i}" type="MeshInstance3D" parent="."]\nmesh = SubResource("Box_${i}")\n`).join("\n")}`;
const TEX_IMPORT = (params) => `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\n${params.join("\n")}\n`;

test("target/mobile-texture-size: a DDS or a texture not imported yet gets no textures fix; an imported one does, and the step settles it", () => {
  const big = encodePng(4096, 4, Buffer.alloc(4096 * 4 * 4, 90));
  const dds = project({ renderer: "Mobile", rendering: MOBILE, files: { "main.tscn": meshWith(["mat.tres"]), "big.dds": dds5(4096, 4096), "mat.tres": matOn("big.dds") } });
  const fresh = project({ renderer: "Mobile", rendering: MOBILE, files: { "main.tscn": meshWith(["mat.tres"]), "big.png": big, "mat.tres": matOn("big.png") } });
  const mixed = project({ renderer: "Mobile", rendering: MOBILE, files: { "main.tscn": meshWith(["a.tres", "b.tres"]), "big.dds": dds5(4096, 4096), "a.tres": matOn("big.dds"), "big.png": big, "big.png.import": TEX_IMPORT(["compress/mode=2", "mipmaps/generate=true", "process/size_limit=0"]), "b.tres": matOn("big.png") } });
  try {
    const d = find(audit(dds.dir, "mobile"), "target/mobile-texture-size");
    assert.equal(d.fix, null, "fixTextures never edits a DDS");
    assert.match(d.detail, /DDS or KTX file: Godot loads those as they are, with no import settings, so export it again at 2048 pixels or less/);
    assert.doesNotMatch(d.detail, /process\/size_limit/);
    const n = find(audit(fresh.dir, "mobile"), "target/mobile-texture-size");
    assert.equal(n.fix, null, "no .import file: nothing for the fix to edit");
    assert.match(n.detail, /no \.import file yet: import the project first/);
    // An imported texture next to the DDS: the step caps it, and the finding stays for the DDS alone, with no fix.
    const r = audit(mixed.dir, "mobile");
    const m = find(r, "target/mobile-texture-size");
    assert.deepEqual(m.fix, { fix: "textures", size_limit: 2048 });
    assert.match(m.detail, /One is a DDS or KTX file.*Cap the others with process\/size_limit = 2048/);
    call("optimizer_fix", { project: mixed.dir, ...r.plan.steps.find((s) => s.args.fix === "textures").args });
    const after = find(audit(mixed.dir, "mobile"), "target/mobile-texture-size");
    assert.deepEqual(after.evidence.map((e) => e.file), ["big.dds"]);
    assert.equal(after.fix, null);
    assert.ok(!audit(mixed.dir, "mobile").plan.steps.some((s) => s.args.fix === "textures"), "no textures step that changes nothing");
  } finally {
    for (const p of [dds, fresh, mixed]) p.cleanup();
  }
});

test("textures/no-mipmaps-3d: an atlas import is not listed, a layered import gets no textures fix, a texture import does", () => {
  const sheet = encodePng(256, 256, Buffer.alloc(256 * 256 * 4, 90));
  const atlasImport = `[remap]\n\nimporter="texture_atlas"\ntype="AtlasTexture"\n\n[params]\n\natlas_file="res://atlas.png"\nimport_mode=0\ncrop_to_region=false\ntrim_alpha_border_from_region=true\n`;
  const sprite = `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Texture2D" path="res://sheet.png" id="1"]\n\n[node name="Main" type="Node3D"]\n\n[node name="S" type="Sprite3D" parent="."]\ntexture = ExtResource("1")\n`;
  const layered = (params) => `[remap]\n\nimporter="2d_array_texture"\ntype="CompressedTexture2DArray"\n\n[params]\n\ncompress/mode=2\n${params.join("\n")}\nslices/horizontal=1\nslices/vertical=1\n`;
  const atlas = project({ files: { "main.tscn": sprite, "sheet.png": sheet, "sheet.png.import": atlasImport } });
  const array = project({ files: { "main.tscn": meshWith(["mat.tres"]), "sheet.png": sheet, "sheet.png.import": layered(["mipmaps/generate=false"]), "mat.tres": matOn("sheet.png", "Texture2DArray") } });
  // mipmaps/generate defaults to true in ResourceImporterLayeredTexture: an import without the key has mipmaps.
  const arrayDefault = project({ files: { "main.tscn": meshWith(["mat.tres"]), "sheet.png": sheet, "sheet.png.import": layered([]), "mat.tres": matOn("sheet.png", "Texture2DArray") } });
  const plain = project({ files: { "main.tscn": sprite, "sheet.png": sheet, "sheet.png.import": TEX_IMPORT(["compress/mode=2", "mipmaps/generate=false"]) } });
  try {
    assert.ok(!ids(audit(atlas.dir)).includes("textures/no-mipmaps-3d"), "texture_atlas has no mipmaps option");
    const a = find(audit(array.dir), "textures/no-mipmaps-3d");
    assert.ok(a, "a layered import without mipmaps is still listed");
    assert.equal(a.fix, null, "fixTextures only edits the texture importer's files");
    assert.match(a.detail, /cubemap, texture array or 3D texture.*mipmaps\/generate in its import settings/);
    assert.ok(!ids(audit(arrayDefault.dir)).includes("textures/no-mipmaps-3d"));
    const t = find(audit(plain.dir), "textures/no-mipmaps-3d");
    assert.deepEqual(t.fix, { fix: "textures" });
    assert.doesNotMatch(t.detail, /cubemap/);
    call("optimizer_fix", { project: plain.dir, fix: "textures" });
    assert.ok(!ids(audit(plain.dir)).includes("textures/no-mipmaps-3d"), "the step settles it");
  } finally {
    for (const p of [atlas, array, arrayDefault, plain]) p.cleanup();
  }
});

// ---- optimizer_explain ------------------------------------------------------------------------------------------

test("explain: physics/run-on-separate-thread is the physics topic, which says what the thread restricts", () => {
  assert.equal(resolveExplain("physics/run-on-separate-thread"), "physics");
  const r = call("optimizer_explain", { topic: "physics/run-on-separate-thread" });
  const text = JSON.stringify(r);
  for (const want of ["run_on_separate_thread", "direct_space_state", "_physics_process", "Space state is inaccessible right now", "Body state is inaccessible right now"]) assert.ok(text.includes(want), want);
});

test("explain: every finding id the rules write resolves to a topic that lists it, exactly or by its prefix", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const files = [...readdirSync(join(src, "analyze")).map((f) => join(src, "analyze", f)), join(src, "audit.mjs"), join(src, "census.mjs")];
  const found = new Set();
  for (const f of files) for (const m of readFileSync(f, "utf8").matchAll(/\bid: "([a-z0-9-]+\/[a-z0-9-]+)"/g)) found.add(m[1]);
  assert.ok(found.size > 50, String(found.size));
  for (const id of found) {
    const topic = resolveExplain(id);
    assert.ok(topic, id);
    const listed = EXPLAIN[topic].findings ?? [];
    assert.ok(listed.includes(id) || listed.some((f) => f.endsWith("/") && id.startsWith(f)), `${id} -> ${topic}`);
  }
});
