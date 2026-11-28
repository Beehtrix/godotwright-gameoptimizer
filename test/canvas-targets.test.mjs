import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { call, read, snapshot, demo } from "./helpers.mjs";
import { Project } from "../src/project.mjs";
import { recommendedSettings } from "../src/analyze/settings.mjs";
import { targetRenderer, exportPresets } from "../src/analyze/targets.mjs";
import { sceneNodes } from "../src/analyze/canvas.mjs";
import { World } from "../src/world.mjs";
import { encodePng } from "../src/png.mjs";

/** A project in a temp dir: `settings` are extra lines for project.godot sections, `files` the rest. */
function project({ version = "4.7", renderer = "Forward Plus", settings = {}, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-canvas-"));
  const sections = { application: [`config/name="T"`, `run/main_scene="res://main.tscn"`, `config/features=PackedStringArray("${version}", "${renderer}")`], ...settings };
  let text = "config_version=5\n\n";
  for (const [tag, lines] of Object.entries(sections)) text += `[${tag}]\n\n${lines.join("\n")}\n\n`;
  writeFileSync(join(dir, "project.godot"), text.replace(/\n+$/, "\n"));
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const audit = (dir, target) => call("optimizer_audit", { project: dir, detail: "full", target });
const ids = (r) => r.findings.map((f) => f.id);
const find = (r, id) => r.findings.find((f) => f.id === id);
const node = (name, type, props = [], parent = ".") => `[node name="${name}" type="${type}" parent="${parent}"]\n${props.join("\n")}\n`;
const scene = (body, { ext = "", sub = "", root = "Node2D" } = {}) => `[gd_scene format=3]\n\n${ext}${sub}[node name="Main" type="${root}"]\n\n${body}`;
const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join("\n");

// ---- canvas ---------------------------------------------------------------------------------------------------

test("canvas: many shadowed 2D lights with occluders are reported, few or unshadowed ones are not", () => {
  const occ = `[sub_resource type="OccluderPolygon2D" id="occ"]\npolygon = PackedVector2Array(0, 0, 10, 0, 10, 10)\n\n`;
  const lights = (n, shadow) => many(n, (i) => node(`L${i}`, "PointLight2D", [`position = Vector2(${i * 50}, 0)`, ...(shadow ? ["shadow_enabled = true"] : [])]));
  const wall = node("Wall", "LightOccluder2D", ['occluder = SubResource("occ")']);
  const bad = project({ files: { "main.tscn": scene(lights(10, true) + "\n" + wall, { sub: occ }) } });
  const unshadowed = project({ files: { "main.tscn": scene(lights(10, false) + "\n" + wall, { sub: occ }) } });
  const few = project({ files: { "main.tscn": scene(lights(4, true) + "\n" + wall, { sub: occ }) } });
  try {
    const f = find(audit(bad.dir), "canvas/many-shadowed-2d-lights");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "low");
    assert.equal(f.metric.shadowed_lights, 10);
    assert.equal(f.metric.occluders, 1);
    assert.equal(f.metric.occluder_draws_max, 40);
    assert.equal(f.scene, "main.tscn");
    for (const p of [unshadowed, few]) assert.ok(!ids(audit(p.dir)).some((id) => id.startsWith("canvas/")), p.dir);
  } finally {
    for (const p of [bad, unshadowed, few]) p.cleanup();
  }
});

test("canvas: TileMap is deprecated from 4.3 on, many filled layers are reported, TileMapLayer is quiet", () => {
  const layers = (n) => many(n, (i) => `layer_${i}/name = "L${i}"\nlayer_${i}/tile_data = PackedInt32Array(0, 0, 0, 1, 0, 0)`);
  const map = (n) => scene(`[node name="Map" type="TileMap" parent="."]\nformat = 2\n${layers(n)}\n`);
  const old = project({ version: "4.2", files: { "main.tscn": map(2) } });
  const one = project({ files: { "main.tscn": map(2) } });
  const deep = project({ files: { "levels/deep.tscn": map(9), "main.tscn": scene("") } });
  const modern = project({ files: { "main.tscn": scene(node("Ground", "TileMapLayer", ['tile_map_data = PackedByteArray("AAA=")'])) } });
  try {
    const f = find(audit(one.dir), "canvas/tilemap-deprecated");
    assert.equal(f.severity, "info");
    assert.deepEqual(f.evidence[0], { file: "main.tscn", node: "Map", layers: 2, cells: 4 });
    assert.ok(!ids(audit(one.dir)).includes("canvas/tilemap-many-layers"));
    // A level the main scene does not instance is still scanned.
    const d = audit(deep.dir);
    assert.ok(ids(d).includes("canvas/tilemap-deprecated"));
    assert.deepEqual(find(d, "canvas/tilemap-many-layers").evidence[0], { file: "levels/deep.tscn", node: "Map", layers: 9, filled: 9, cells: 18 });
    assert.ok(!ids(audit(old.dir)).includes("canvas/tilemap-deprecated"), "TileMapLayer does not exist before 4.3");
    assert.ok(!ids(audit(modern.dir)).some((id) => id.startsWith("canvas/")));
  } finally {
    for (const p of [old, one, deep, modern]) p.cleanup();
  }
});

test("canvas: thousands of static sprites of one texture, also through instances; scripted ones are not tiles", () => {
  const ext = `[ext_resource type="Texture2D" path="res://tile.png" id="tex"]\n[ext_resource type="Script" path="res://mover.gd" id="s"]\n\n`;
  const sprites = (n, extra = []) => many(n, (i) => node(`S${i}`, "Sprite2D", ['texture = ExtResource("tex")', `position = Vector2(${(i % 100) * 16}, ${Math.floor(i / 100) * 16})`, ...extra]));
  const png = encodePng(16, 16, Buffer.alloc(16 * 16 * 4, 255));
  const files = (main) => ({ "main.tscn": main, "tile.png": png, "mover.gd": "extends Sprite2D\n" });
  const bad = project({ files: files(scene(sprites(1200), { ext })) });
  const scripted = project({ files: files(scene(sprites(1200, ['script = ExtResource("s")']), { ext })) });
  const few = project({ files: files(scene(sprites(300), { ext })) });
  // 1200 placed copies of a one-sprite scene: still 1200 Sprite2D nodes.
  const tree = `[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="res://tile.png" id="tex"]\n\n[node name="Tree" type="Sprite2D"]\ntexture = ExtResource("tex")\n`;
  const enemy = `[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="res://tile.png" id="tex"]\n[ext_resource type="Script" path="res://mover.gd" id="s"]\n\n[node name="Enemy" type="Node2D"]\nscript = ExtResource("s")\n\n[node name="Body" type="Sprite2D" parent="."]\ntexture = ExtResource("tex")\n`;
  const place = (target, n) => scene(many(n, (i) => `[node name="I${i}" parent="." instance=ExtResource("t")]\nposition = Vector2(${i * 8}, 0)\n`), { ext: `[ext_resource type="PackedScene" path="res://${target}" id="t"]\n\n` });
  const forest = project({ files: { ...files(place("tree.tscn", 1200)), "tree.tscn": tree } });
  const army = project({ files: { ...files(place("enemy.tscn", 1200)), "enemy.tscn": enemy } });
  try {
    const f = find(audit(bad.dir), "canvas/sprites-instead-of-tiles");
    assert.equal(f.severity, "low");
    assert.equal(f.metric.sprites, 1200);
    assert.deepEqual(f.evidence[0], { texture: "tile.png", count: 1200, example: "S0" });
    const g = find(audit(forest.dir), "canvas/sprites-instead-of-tiles");
    assert.equal(g.metric.sprites, 1200);
    assert.equal(g.evidence[0].example, "I0");
    for (const p of [scripted, few, army]) assert.ok(!ids(audit(p.dir)).includes("canvas/sprites-instead-of-tiles"), p.dir);
  } finally {
    for (const p of [bad, scripted, few, forest, army]) p.cleanup();
  }
});

test("canvas: a material copy per node breaks batching; a shared one, or a renderer that does not batch, is quiet", () => {
  const shader = "shader_type canvas_item;\nuniform float t;\nvoid fragment() { COLOR.a *= t; }\n";
  const ext = `[ext_resource type="Shader" path="res://glow.gdshader" id="sh"]\n\n`;
  const subs = (n) => many(n, (i) => `[sub_resource type="ShaderMaterial" id="m${i}"]\nshader = ExtResource("sh")\nshader_parameter/t = ${i / n}\n`) + "\n";
  const polys = (n, mat) => many(n, (i) => node(`P${i}`, "Polygon2D", [`material = SubResource("${mat(i)}")`]));
  const own = scene(polys(30, (i) => `m${i}`), { ext, sub: subs(30) });
  const shared = scene(polys(30, () => "m0"), { ext, sub: subs(1) });
  const bad = project({ files: { "main.tscn": own, "glow.gdshader": shader } });
  const good = project({ files: { "main.tscn": shared, "glow.gdshader": shader } });
  // Forward+ in 4.3 draws every canvas item on its own: there is no batch to break.
  const old = project({ version: "4.3", files: { "main.tscn": own, "glow.gdshader": shader } });
  const oldCompat = project({ version: "4.3", renderer: "GL Compatibility", settings: { rendering: ['renderer/rendering_method="gl_compatibility"', 'renderer/rendering_method.mobile="gl_compatibility"'] }, files: { "main.tscn": own, "glow.gdshader": shader } });
  // An instanced scene's sub-resource is shared by every instance unless it is local to scene.
  const enemy = (local) => `[gd_scene format=3]\n\n${ext}[sub_resource type="ShaderMaterial" id="m"]\n${local ? "resource_local_to_scene = true\n" : ""}shader = ExtResource("sh")\n\n[node name="Enemy" type="Sprite2D"]\nmaterial = SubResource("m")\n`;
  const place = scene(many(25, (i) => `[node name="E${i}" parent="." instance=ExtResource("e")]\n`), { ext: `[ext_resource type="PackedScene" path="res://enemy.tscn" id="e"]\n\n` });
  const local = project({ files: { "main.tscn": place, "enemy.tscn": enemy(true), "glow.gdshader": shader } });
  const sharedInstances = project({ files: { "main.tscn": place, "enemy.tscn": enemy(false), "glow.gdshader": shader } });
  try {
    const f = find(audit(bad.dir), "canvas/material-per-node");
    assert.equal(f.severity, "low");
    assert.deepEqual(f.evidence[0], { material: "ShaderMaterial", shader: "glow.gdshader", copies: 30, example: "P0" });
    assert.equal(find(audit(oldCompat.dir), "canvas/material-per-node").metric.items, 30, "Compatibility batches in 4.3");
    assert.equal(find(audit(local.dir), "canvas/material-per-node").metric.items, 25);
    for (const p of [good, old, sharedInstances]) assert.ok(!ids(audit(p.dir)).includes("canvas/material-per-node"), p.dir);
    // The web runs Compatibility, which batches, so the 4.3 Forward+ project is reported for target web.
    assert.ok(ids(audit(old.dir, "web")).includes("canvas/material-per-node"));
  } finally {
    for (const p of [bad, good, old, oldCompat, local, sharedInstances]) p.cleanup();
  }
});

test("canvas: the walker applies a parent's overrides inside an instance", () => {
  const lamp = `[gd_scene format=3]\n\n[node name="Lamp" type="Node2D"]\n\n[node name="Light" type="PointLight2D" parent="."]\n`;
  const main = scene(`[node name="A" parent="." instance=ExtResource("l")]\n\n[node name="Light" parent="A"]\nshadow_enabled = true\n\n[node name="B" parent="." instance=ExtResource("l")]\n`, { ext: `[ext_resource type="PackedScene" path="res://lamp.tscn" id="l"]\n\n` });
  const p = project({ files: { "main.tscn": main, "lamp.tscn": lamp } });
  try {
    const nodes = sceneNodes(new World(new Project(p.dir)), "main.tscn");
    const lights = nodes.filter((n) => n.type === "PointLight2D");
    assert.deepEqual(lights.map((n) => [n.path, n.get("shadow_enabled") === true]), [["A/Light", true], ["B/Light", false]]);
  } finally {
    p.cleanup();
  }
});

// ---- targets --------------------------------------------------------------------------------------------------

const world3d = ({ lamps = 0, spacing = 4, fade = false, env = "", extraNodes = "" } = {}) => {
  const sub = `[sub_resource type="PlaneMesh" id="ground"]\nsize = Vector2(100, 100)\n\n${env ? `[sub_resource type="Environment" id="env"]\n${env}\n\n` : ""}`;
  const lights = many(lamps, (i) => node(`Lamp${i}`, "OmniLight3D", [`transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${i * spacing - 20}, 2, 0)`, ...(fade ? ["distance_fade_enabled = true", "distance_fade_begin = 5.0", "distance_fade_length = 2.0"] : [])]));
  return scene(`${node("Ground", "MeshInstance3D", ['mesh = SubResource("ground")'])}\n${env ? node("Env", "WorldEnvironment", ['environment = SubResource("env")']) + "\n" : ""}${lights}\n${extraNodes}`, { sub, root: "Node3D" });
};

test("targets: desktop adds no target findings and no settings; the 3D demo stays quiet on canvas rules", () => {
  const p = project({ settings: { rendering: ["anti_aliasing/quality/use_taa=true"] }, files: { "main.tscn": world3d({ lamps: 12, env: "sdfgi_enabled = true" }) } });
  const d = demo();
  try {
    assert.ok(!ids(audit(p.dir)).some((id) => id.startsWith("target/")));
    assert.ok(!ids(audit(p.dir, "desktop")).some((id) => id.startsWith("target/")));
    const proj = new Project(p.dir);
    assert.deepEqual(recommendedSettings(proj, { is3d: true, target: "desktop" }), recommendedSettings(proj, { is3d: true }));
    assert.deepEqual(recommendedSettings(proj, { is3d: false }), []);
    const r = audit(d.dir);
    assert.ok(!ids(r).some((id) => id.startsWith("canvas/") || id.startsWith("target/")), ids(r).join(", "));
  } finally {
    p.cleanup();
    d.cleanup();
  }
});

test("targets: the renderer a target runs follows Godot's feature overrides", () => {
  const plain = project();
  const compat = project({ renderer: "GL Compatibility", settings: { rendering: ['renderer/rendering_method="gl_compatibility"', 'renderer/rendering_method.mobile="gl_compatibility"'] } });
  try {
    const a = new Project(plain.dir);
    assert.deepEqual(["desktop", "mobile", "web", "steamdeck", "vr"].map((t) => targetRenderer(a, t)), ["forward_plus", "mobile", "gl_compatibility", "forward_plus", "forward_plus"]);
    assert.equal(targetRenderer(new Project(compat.dir), "mobile"), "gl_compatibility");
  } finally {
    plain.cleanup();
    compat.cleanup();
  }
});

test("targets: mobile lists the effects its renderer lacks; a Mobile-renderer project is quiet", () => {
  const bad = project({ files: { "main.tscn": world3d({ env: "sdfgi_enabled = true\nssr_enabled = true\nglow_enabled = true" }) } });
  const good = project({ renderer: "Mobile", settings: { rendering: ['renderer/rendering_method="mobile"', "textures/vram_compression/import_etc2_astc=true"] }, files: { "main.tscn": world3d({ env: "glow_enabled = true" }) } });
  const forced = project({ settings: { rendering: ['renderer/rendering_method.mobile="forward_plus"'] }, files: { "main.tscn": world3d() } });
  try {
    const f = find(audit(bad.dir, "mobile"), "target/renderer-differs");
    assert.equal(f.severity, "medium");
    assert.deepEqual(f.evidence.slice(1).map((e) => e.effect), ["SDFGI", "SSR"]);
    assert.ok(f.detail.includes("--rendering-method mobile"));
    assert.ok(!ids(audit(good.dir, "mobile")).some((id) => id.startsWith("target/")), ids(audit(good.dir, "mobile")).join(", "));
    const g = find(audit(forced.dir, "mobile"), "target/renderer-not-for-target");
    assert.equal(g.severity, "high");
    assert.ok(!ids(audit(forced.dir, "mobile")).includes("target/renderer-differs"));
  } finally {
    for (const p of [bad, good, forced]) p.cleanup();
  }
});

test("targets: ETC2/ASTC for mobile is a high finding and a recommended setting, also for 2D; the fix writes it once and undoes byte for byte", () => {
  const presets = `[preset.0]\n\nname="Android"\nplatform="Android"\n\n[preset.0.options]\n\ngradle_build/use_gradle_build=false\n`;
  const p = project({ files: { "main.tscn": scene(node("S", "Sprite2D")), "export_presets.cfg": presets } });
  try {
    const r = audit(p.dir, "mobile");
    const f = find(r, "target/etc2-astc-off");
    assert.equal(f.severity, "high");
    assert.deepEqual(f.fix, { fix: "settings" });
    assert.deepEqual(f.evidence[1], { file: "export_presets.cfg", preset: "Android", platform: "Android" });
    const rec = recommendedSettings(new Project(p.dir), { is3d: false, target: "mobile" });
    assert.deepEqual(rec.map((x) => x.path), ["rendering/textures/vram_compression/import_etc2_astc"]);
    assert.ok(r.plan.steps.some((s) => s.args.fix === "settings" && s.settles.includes("target/etc2-astc-off")));
    assert.ok(!ids(audit(p.dir)).includes("target/etc2-astc-off"), "desktop target is quiet");
    const before = snapshot(p.dir);
    const fx = call("optimizer_fix", { project: p.dir, fix: "settings", target: "mobile" });
    assert.ok(fx.result.settings.some((s) => s.setting === "rendering/textures/vram_compression/import_etc2_astc" && s.to === true));
    assert.match(read(p.dir, "project.godot"), /textures\/vram_compression\/import_etc2_astc=true/);
    assert.ok(!ids(audit(p.dir, "mobile")).includes("target/etc2-astc-off"));
    const again = snapshot(p.dir);
    call("optimizer_fix", { project: p.dir, fix: "settings", target: "mobile" });
    assert.deepEqual(snapshot(p.dir), again, "second run changes nothing");
    call("optimizer_undo", { project: p.dir, id: fx.journal });
    assert.deepEqual(snapshot(p.dir), before);
  } finally {
    p.cleanup();
  }
});

test("targets: VR needs ETC2/ASTC only for standalone headsets; web only for a mobile-browser preset", () => {
  const pc = project({ files: { "main.tscn": world3d(), "export_presets.cfg": `[preset.0]\n\nname="Windows"\nplatform="Windows Desktop"\n` } });
  const quest = project({ files: { "main.tscn": world3d(), "export_presets.cfg": `[preset.0]\n\nname="Quest"\nplatform="Android"\n` } });
  const web = (forMobile) => project({ files: { "main.tscn": world3d(), "export_presets.cfg": `[preset.0]\n\nname="Web"\nplatform="Web"\n\n[preset.0.options]\n\nvram_texture_compression/for_desktop=true\nvram_texture_compression/for_mobile=${forMobile}\n` } });
  const webMobile = web(true);
  const webDesktop = web(false);
  try {
    assert.ok(!ids(audit(pc.dir, "vr")).includes("target/etc2-astc-off"));
    assert.equal(find(audit(quest.dir, "vr"), "target/etc2-astc-off").severity, "high");
    assert.equal(exportPresets(new Project(webMobile.dir))[0].option("vram_texture_compression/for_mobile"), true);
    assert.ok(ids(audit(webMobile.dir, "web")).includes("target/etc2-astc-off"));
    assert.ok(!ids(audit(webDesktop.dir, "web")).includes("target/etc2-astc-off"));
  } finally {
    for (const p of [pc, quest, webMobile, webDesktop]) p.cleanup();
  }
});

test("targets: a ground mesh under more than 8 omni lights trips the Mobile and Compatibility limit; fewer or faded lights do not", () => {
  const crowded = project({ settings: { rendering: ['renderer/rendering_method="mobile"'] }, files: { "main.tscn": world3d({ lamps: 10 }) } });
  const sparse = project({ settings: { rendering: ['renderer/rendering_method="mobile"'] }, files: { "main.tscn": world3d({ lamps: 6 }) } });
  // Faded after 7 m and 30 m apart: never more than one at a time.
  const faded = project({ settings: { rendering: ['renderer/rendering_method="mobile"'] }, files: { "main.tscn": world3d({ lamps: 10, spacing: 30, fade: true }) } });
  try {
    const f = find(audit(crowded.dir, "mobile"), "target/lights-per-mesh");
    assert.equal(f.severity, "medium");
    assert.deepEqual(f.evidence[0], { scene: "main.tscn", node: "Ground", omni: 10, spot: 0 });
    assert.equal(f.metric.limit, 8);
    assert.ok(ids(audit(crowded.dir, "web")).includes("target/lights-per-mesh"), "Compatibility has the same default limit");
    assert.ok(!ids(audit(crowded.dir)).includes("target/lights-per-mesh"), "Forward+ on desktop clusters lights");
    for (const p of [sparse, faded]) assert.ok(!ids(audit(p.dir, "mobile")).includes("target/lights-per-mesh"), p.dir);
  } finally {
    for (const p of [crowded, sparse, faded]) p.cleanup();
  }
});

test("targets: textures over 2048 on phones; capped or small ones are quiet", () => {
  const png = (w, h) => encodePng(w, h, Buffer.alloc(w * h * 4, 200));
  const imp = (limit) => `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\ncompress/mode=0\nprocess/size_limit=${limit}\n`;
  const p = project({ settings: { rendering: ["textures/vram_compression/import_etc2_astc=true"] }, files: { "main.tscn": scene(""), "big.png": png(4096, 4), "big.png.import": imp(0), "capped.png": png(4096, 4), "capped.png.import": imp(2048), "small.png": png(1024, 4), "small.png.import": imp(0) } });
  try {
    const f = find(audit(p.dir, "mobile"), "target/mobile-texture-size");
    assert.equal(f.severity, "low");
    assert.deepEqual(f.evidence.map((e) => e.file), ["big.png"]);
    assert.equal(f.fix, null, "a 2D texture is not one the textures fix edits");
    assert.ok(!ids(audit(p.dir)).includes("target/mobile-texture-size"));
    assert.ok(!ids(audit(p.dir, "web")).includes("target/mobile-texture-size"));
  } finally {
    p.cleanup();
  }
});

test("targets: the plan's textures step caps 3D textures at 2048 for phones, and undoes", () => {
  const png = encodePng(4096, 4, Buffer.alloc(4096 * 4 * 4, 90));
  const mat = `[gd_resource type="StandardMaterial3D" format=3]\n\n[ext_resource type="Texture2D" path="res://big.png" id="1"]\n\n[resource]\nalbedo_texture = ExtResource("1")\n`;
  const imp = `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\ncompress/mode=2\nmipmaps/generate=true\nprocess/size_limit=0\n`;
  const p = project({ settings: { rendering: ["textures/vram_compression/import_etc2_astc=true"] }, files: { "main.tscn": world3d(), "big.png": png, "big.png.import": imp, "rock.tres": mat } });
  try {
    const r = audit(p.dir, "mobile");
    assert.deepEqual(find(r, "target/mobile-texture-size").fix, { fix: "textures", size_limit: 2048 });
    const step = r.plan.steps.find((s) => s.args.fix === "textures");
    assert.ok(step.settles.includes("target/mobile-texture-size"));
    const before = snapshot(p.dir);
    const fx = call("optimizer_fix", { project: p.dir, ...step.args });
    assert.match(read(p.dir, "big.png.import"), /process\/size_limit=2048/);
    assert.ok(!ids(audit(p.dir, "mobile")).includes("target/mobile-texture-size"));
    call("optimizer_undo", { project: p.dir, id: fx.journal });
    assert.deepEqual(snapshot(p.dir), before);
  } finally {
    p.cleanup();
  }
});

test("targets: web occluders, Steam Deck native resolution, VR temporal AA and foveation settings", () => {
  const occluder = node("Occ", "OccluderInstance3D");
  const web = project({ files: { "main.tscn": world3d({ extraNodes: occluder }) } });
  const deck = project({ files: { "main.tscn": world3d() } });
  const deckFsr = project({ settings: { rendering: ["scaling_3d/mode=1", "scaling_3d/scale=0.77"] }, files: { "main.tscn": world3d() } });
  const vr = project({ renderer: "Mobile", settings: { rendering: ['renderer/rendering_method="mobile"', "anti_aliasing/quality/use_taa=true"], xr: ["openxr/enabled=true", "shaders/enabled=true"] }, files: { "main.tscn": world3d() } });
  const vrGood = project({ renderer: "Mobile", settings: { rendering: ['renderer/rendering_method="mobile"', "anti_aliasing/quality/msaa_3d=1", "vrs/mode=2", "textures/vram_compression/import_etc2_astc=true"], xr: ["openxr/enabled=true", "openxr/foveation_level=3", "openxr/foveation_dynamic=true"] }, files: { "main.tscn": world3d() } });
  try {
    const w = audit(web.dir, "web");
    assert.equal(find(w, "target/web-occluders-ignored").severity, "info");
    assert.equal(find(w, "target/renderer-differs").severity, "info");
    assert.ok(!recommendedSettings(new Project(web.dir), { is3d: true, target: "web" }).some((s) => s.path === "rendering/occlusion_culling/use_occlusion_culling"));
    assert.ok(recommendedSettings(new Project(web.dir), { is3d: true }).some((s) => s.path === "rendering/occlusion_culling/use_occlusion_culling"));
    assert.equal(find(audit(deck.dir, "steamdeck"), "target/steamdeck-native-resolution").severity, "low");
    assert.ok(!ids(audit(deckFsr.dir, "steamdeck")).includes("target/steamdeck-native-resolution"));
    const v = audit(vr.dir, "vr");
    assert.equal(find(v, "target/vr-temporal-aa").severity, "medium");
    const rec = recommendedSettings(new Project(vr.dir), { is3d: true, target: "vr" }).map((s) => [s.path, s.value]);
    for (const want of [["xr/openxr/foveation_level", 3], ["xr/openxr/foveation_dynamic", true], ["rendering/vrs/mode", 2]]) assert.ok(rec.some((r) => r[0] === want[0] && r[1] === want[1]), want[0]);
    const g = audit(vrGood.dir, "vr");
    assert.deepEqual(ids(g).filter((id) => id.startsWith("target/")), ["target/vr-foveation-with-msaa"]);
    assert.equal(find(g, "target/vr-foveation-with-msaa").severity, "info");
    assert.ok(!recommendedSettings(new Project(vrGood.dir), { is3d: true, target: "vr" }).some((s) => s.path.startsWith("xr/") || s.path === "rendering/vrs/mode"));
  } finally {
    for (const p of [web, deck, deckFsr, vr, vrGood]) p.cleanup();
  }
});

test("explain: canvas and targets topics, and their finding ids", () => {
  for (const [topic, title] of [["canvas", /2D/], ["targets", /Target hardware/], ["canvas/material-per-node", /2D/], ["canvas/many-shadowed-2d-lights", /2D/], ["target/mobile-texture-size", /Target hardware/], ["target/web-occluders-ignored", /Target hardware/], ["target/lights-per-mesh", /Target hardware/]]) {
    const r = call("optimizer_explain", { topic });
    assert.notEqual(r.found, false, topic);
    assert.match(r.title, title, topic);
  }
});
