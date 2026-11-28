import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { demo, call, snapshot } from "./helpers.mjs";
import { Project } from "../src/project.mjs";
import { buildDeps, findUnused, codeStrings, wildcard, chainOf } from "../src/deps.mjs";
import { analyze, startupClosure } from "../src/analyze/loadtime.mjs";
import { main as cliMain } from "../src/cli.mjs";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "go-deps-"));
  for (const [f, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), content);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function glb(json) {
  let body = Buffer.from(JSON.stringify(json));
  body = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + body.length, 8);
  head.writeUInt32LE(body.length, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([head, body]);
}

const res = (type, body = "", uid = "") => `[gd_resource type="${type}" format=3${uid ? ` uid="${uid}"` : ""}]\n\n[resource]\n${body}`;
const scene = (ext = [], uid = "") => `[gd_scene format=3${uid ? ` uid="${uid}"` : ""}]\n\n${ext.join("\n")}\n\n[node name="Root" type="Node3D"]\n`;

/** A project that refers to its files in every way Godot allows, plus files nothing refers to. */
const FIXTURE = {
  "project.godot": `config_version=5

[application]

config/name="Deps"
run/main_scene="uid://mainscene01"
config/icon="res://icon.svg"
boot_splash/image="res://art/splash.png"
config/features=PackedStringArray("4.7", "Forward Plus")

[autoload]

Game="*res://autoload/game.gd"
Plain="res://autoload/plain.gd"

[editor_plugins]

enabled=PackedStringArray("res://addons/tool/plugin.cfg")

[gui]

theme/custom="res://ui/theme.tres"

[internationalization]

locale/translations=PackedStringArray("res://i18n/text.en.translation")
locale/translation_remaps={
"res://art/logo.png": PackedStringArray("res://art/logo_fr.png:fr")
}

[rendering]

environment/defaults/default_environment="res://env.tres"
`,
  "scenes/main.tscn": scene(
    [
      `[ext_resource type="Script" path="res://scenes/main.gd" id="1"]`,
      `[ext_resource type="Material" path="../materials/rel.tres" id="2"]`,
      `[ext_resource type="Material" uid="uid://byuid0001" path="res://moved/old_name.tres" id="3"]`,
      `[ext_resource type="Shader" path="res://shaders/water.gdshader" id="4"]`,
      `[ext_resource type="PackedScene" path="res://models/tree.gltf" id="5"]`,
      `[ext_resource type="PackedScene" path="res://models/rock.glb" id="6"]`,
    ],
    "uid://mainscene01",
  ),
  "scenes/main.gd": `extends "base.gd"

const Strong = preload("res://data/strong.tres")
const Near = preload("near.tres")
# const Old = preload("res://old/commented.tres")

func _ready():
	var lvl = load("res://levels/first.tscn")
	var any = load("res://levels/" + level_name + ".tscn")
	var enemy = load("res://enemies/%s.tscn" % kind)
	get_tree().change_scene_to_file("res://scenes/menu.tscn")
	ResourceLoader.load_threaded_request("res://big/world.tscn")
	var g = load(npc_dir + "goblin.tscn")
	Util.hello()
	var cfg = "res://data/settings.json"
`,
  "scenes/base.gd": "extends Node3D\n",
  "scenes/near.tres": res("Resource"),
  "scenes/menu.tscn": scene(),
  "data/strong.tres": res("Resource"),
  "data/settings.json": `{"music": "res://audio/theme.ogg"}`,
  "audio/theme.ogg": "OggS",
  "levels/first.tscn": scene(),
  "levels/second.tscn": scene(),
  "enemies/orc.tscn": scene(),
  "big/world.tscn": scene(),
  "npc/goblin.tscn": scene(),
  "scripts/util.gd": "class_name Util\nextends RefCounted\n\nstatic func hello():\n\tpass\n",
  "materials/rel.tres": `[gd_resource type="StandardMaterial3D" load_steps=2 format=3]\n\n[ext_resource type="Texture2D" path="res://art/rel.png" id="1"]\n\n[resource]\nalbedo_texture = ExtResource("1")\n`,
  "materials/byuid.tres": res("StandardMaterial3D", "", "uid://byuid0001"),
  "materials/rock_ext.tres": res("StandardMaterial3D"),
  "art/rel.png": "png",
  "art/splash.png": "png",
  "art/logo.png": "png",
  "art/logo_fr.png": "png",
  "icon.svg": "<svg/>",
  "env.tres": res("Environment"),
  "default_bus_layout.tres": res("AudioBusLayout"),
  "ui/theme.tres": res("Theme"),
  "ui/hud.tscn": scene(),
  "shaders/water.gdshader": 'shader_type spatial;\n#include "common.gdshaderinc"\n#include "res://shaders/lib/noise.gdshaderinc"\n',
  "shaders/common.gdshaderinc": "// common\n",
  "shaders/lib/noise.gdshaderinc": "// noise\n",
  "models/tree.gltf": JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "tree.bin", byteLength: 4 }], images: [{ uri: "bark%20tex.png" }] }),
  "models/tree.bin": "abcd",
  "models/bark tex.png": "png",
  "models/rock.glb": glb({ asset: { version: "2.0" } }),
  "models/rock.glb.import": `[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[deps]\n\nsource_file="res://models/rock.glb"\n\n[params]\n\n_subresources={\n"materials": {\n"Rock": {\n"use_external/enabled": true,\n"use_external/path": "res://materials/rock_ext.tres"\n}\n}\n}\n`,
  "models/rock_Albedo.png": "png",
  "models/rock_Albedo.png.import": `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\ngenerator_parameters={\n"md5": "0123"\n}\n\n[params]\n\ncompress/mode=2\n`,
  "models/lost_Albedo.png": "png",
  "models/lost_Albedo.png.import": `[remap]\n\nimporter="texture"\ngenerator_parameters={\n"md5": "4567"\n}\n`,
  "autoload/game.gd": 'extends Node\n\nvar hud := preload("res://ui/hud.tscn")\n',
  "autoload/game.gd.uid": "uid://gamescript01\n",
  "autoload/plain.gd": "extends Node\n",
  "i18n/text.csv": "keys,en\nHELLO,Hello\n",
  "i18n/text.csv.import": `[remap]\n\nimporter="csv_translation"\ntype="Translation"\n\n[deps]\n\nfiles=["res://i18n/text.en.translation"]\nsource_file="res://i18n/text.csv"\ndest_files=["res://i18n/text.en.translation"]\n\n[params]\n\ncompress=true\n`,
  "i18n/text.en.translation": "RSRC",
  "Scripts/Thing.cs": 'using Godot;\n// GD.Load<PackedScene>("res://old/in_comment.tscn");\npublic partial class Thing : Node { public override void _Ready() { GD.Load<PackedScene>(@"res://cs/scene.tscn"); } }\n',
  "cs/scene.tscn": scene(),
  "export_presets.cfg": `[preset.0]\n\nname="Linux"\nplatform="Linux/X11"\nrunnable=true\nexport_filter="all_resources"\ninclude_filter="extra/*.json"\nexclude_filter="excluded/*"\nexport_path=""\n\n[preset.0.options]\n\ncustom_template/debug=""\n`,
  "extra/data.json": "{}",
  "excluded/big.png": "png",
  "addons/tool/plugin.cfg": '[plugin]\n\nname="Tool"\nscript="plugin.gd"\n',
  "addons/tool/plugin.gd": "@tool\nextends EditorPlugin\n",
  "addons/tool/unused_icon.svg": "<svg/>",
  "raw/.gdignore": "",
  "raw/source.png": "png",
  "docs/notes.md": "# notes about res://old/old_level.tscn\n",
  ".hidden/x.png": "png",
  // Nothing refers to these.
  "old/old_level.tscn": scene([`[ext_resource type="Texture2D" path="res://old/old_tex.png" id="1"]`]),
  "old/old_tex.png": "png",
  "old/old_tex.png.import": `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\nuid="uid://oldtex0001"\n\n[deps]\n\nsource_file="res://old/old_tex.png"\n\n[params]\n\ncompress/mode=0\n`,
  "old/commented.tres": res("Resource"),
  "old/in_comment.tscn": scene(),
  "unused.png": "png",
};

const edgeKind = (g, from, to) => g.edges.find((e) => e.from === from && e.to === to)?.kind;

test("deps: edges of every kind, uid and relative paths, comments ignored", () => {
  const p = project(FIXTURE);
  try {
    const g = buildDeps(new Project(p.dir));
    const want = [
      ["scenes/main.tscn", "scenes/main.gd", "ext_resource"],
      ["scenes/main.tscn", "materials/rel.tres", "ext_resource"], // ../materials/rel.tres, relative to the scene
      ["scenes/main.tscn", "materials/byuid.tres", "ext_resource"], // the uid wins over a stale path
      ["materials/rel.tres", "art/rel.png", "ext_resource"],
      ["scenes/main.gd", "scenes/base.gd", "extends"],
      ["scenes/main.gd", "scenes/near.tres", "preload"],
      ["scenes/main.gd", "data/strong.tres", "preload"],
      ["scenes/main.gd", "levels/first.tscn", "load"],
      ["scenes/main.gd", "scenes/menu.tscn", "load"],
      ["scenes/main.gd", "big/world.tscn", "load"],
      ["scenes/main.gd", "npc/goblin.tscn", "name"],
      ["scenes/main.gd", "scripts/util.gd", "class_name"],
      ["scenes/main.gd", "data/settings.json", "string"],
      ["data/settings.json", "audio/theme.ogg", "string"],
      ["shaders/water.gdshader", "shaders/common.gdshaderinc", "include"],
      ["shaders/water.gdshader", "shaders/lib/noise.gdshaderinc", "include"],
      ["models/tree.gltf", "models/bark tex.png", "import"],
      ["models/tree.gltf", "models/tree.bin", "import"],
      ["models/rock.glb", "materials/rock_ext.tres", "import"],
      ["models/rock.glb", "models/rock_Albedo.png", "import"], // extracted from the model on import
      ["i18n/text.csv", "i18n/text.en.translation", "import"],
      ["i18n/text.en.translation", "i18n/text.csv", "generated"],
      ["autoload/game.gd", "ui/hud.tscn", "preload"],
      ["Scripts/Thing.cs", "cs/scene.tscn", "load"],
      ["old/old_level.tscn", "old/old_tex.png", "ext_resource"],
      ["addons/tool/plugin.cfg", "addons/tool/plugin.gd", "load"],
    ];
    for (const [from, to, kind] of want) assert.equal(edgeKind(g, from, to), kind, `${from} -> ${to}`);
    // Commented-out code refers to nothing; companions are not nodes.
    assert.ok(!g.edges.some((e) => e.to === "old/commented.tres" || e.to === "old/in_comment.tscn"));
    assert.ok(!g.nodes.includes("autoload/game.gd.uid") && !g.nodes.includes("models/rock.glb.import"));
    assert.ok(!g.nodes.includes("raw/source.png"), ".gdignore'd folders are not part of the project");
    assert.ok(g.edges.every((e) => typeof e.from === "string" && typeof e.to === "string" && typeof e.kind === "string"));

    const root = (file, kind) => g.roots.some((r) => r.file === file && r.kind === kind);
    assert.ok(root("scenes/main.tscn", "main_scene"), "main scene by uid");
    assert.deepEqual(g.roots.filter((r) => r.kind === "autoload").map((r) => [r.via, r.file]), [["Game", "autoload/game.gd"], ["Plain", "autoload/plain.gd"]]);
    for (const f of ["icon.svg", "art/splash.png", "ui/theme.tres", "env.tres", "i18n/text.en.translation", "art/logo.png", "art/logo_fr.png", "addons/tool/plugin.cfg", "default_bus_layout.tres"]) assert.ok(root(f, "setting"), f);
    assert.ok(root("extra/data.json", "export_filter"));
    assert.ok(root("Scripts/Thing.cs", "csharp"));
    assert.ok(root("models/lost_Albedo.png", "generated"), "an extracted texture whose model is gone is kept");

    const prefixes = g.dynamicPrefixes.map((d) => `${d.prefix}@${d.from}:${d.line}`);
    assert.ok(prefixes.includes("levels/@scenes/main.gd:9"), prefixes.join(" "));
    assert.ok(prefixes.includes("enemies/@scenes/main.gd:10"), prefixes.join(" "));
    assert.equal(g.missing.length, 0, JSON.stringify(g.missing));
  } finally {
    p.cleanup();
  }
});

test("deps: string literals skip comments, wildcards follow Godot's matchn", () => {
  const gd = codeStrings('var a = "x" # "y"\nvar b = """t"q"""\nvar c = \'z\\\'s\'\n');
  assert.deepEqual(gd.map((s) => s.value), ["x", 't"q', "z's"]);
  const cs = codeStrings('var a = @"c:\\d""e"; /* "no" */ var b = "f"; // "no"\n', true);
  assert.deepEqual(cs.map((s) => s.value), ['c:\\d"e', "f"]);
  assert.ok(wildcard("old/*").test("old/a/b.png"));
  assert.ok(wildcard("*.PNG").test("res://x.png"));
  assert.ok(!wildcard("a?png").test("a.png"));
});

test("load time: startup closure follows ext_resource and preload only, with the chain", () => {
  const p = project(FIXTURE);
  try {
    const s = startupClosure(new Project(p.dir));
    const files = [...s.parents.keys()].sort();
    for (const f of ["scenes/main.tscn", "scenes/main.gd", "scenes/base.gd", "scenes/near.tres", "data/strong.tres", "materials/rel.tres", "art/rel.png", "materials/byuid.tres", "shaders/lib/noise.gdshaderinc", "models/rock.glb", "materials/rock_ext.tres", "autoload/game.gd", "ui/hud.tscn", "autoload/plain.gd"]) assert.ok(files.includes(f), f);
    for (const f of ["levels/first.tscn", "scenes/menu.tscn", "big/world.tscn", "scripts/util.gd", "npc/goblin.tscn", "data/settings.json"]) assert.ok(!files.includes(f), `${f} loads later, not at startup`);
    assert.deepEqual(chainOf(s.parents, "art/rel.png"), ["scenes/main.tscn", "materials/rel.tres", "art/rel.png"]);
    assert.deepEqual(chainOf(s.parents, "ui/hud.tscn"), ["autoload/game.gd", "ui/hud.tscn"]);
    assert.ok(files.includes("models/tree.bin"));
    assert.equal(s.files, files.length - 1, "a glTF's .bin is read by the import, not by the game");
    // A small project is quiet.
    assert.deepEqual(analyze(new Project(p.dir), {}).map((f) => f.id), []);
  } finally {
    p.cleanup();
  }
});

/** A start that pulls in a large file through two scenes, and an autoload that preloads a heavy pack. */
function heavyProject(big) {
  const p = project({
    "project.godot": `config_version=5\n\n[application]\n\nrun/main_scene="res://main.tscn"\n\n[autoload]\n\nContent="*res://content.gd"\n`,
    "main.tscn": scene([`[ext_resource type="PackedScene" path="res://level.tscn" id="1"]`]),
    "level.tscn": scene([`[ext_resource type="Mesh" path="res://level/terrain.res" id="1"]`]),
    "level/terrain.res": "",
    "content.gd": 'extends Node\n\nconst PACK = preload("res://heavy/pack.tscn")\nvar later = "res://heavy/later.tscn"\n',
    "heavy/pack.tscn": scene([`[ext_resource type="Mesh" path="res://heavy/pack.res" id="1"]`]),
    "heavy/pack.res": "",
    "heavy/later.tscn": scene(),
    "old/unused.res": "",
  });
  const MB = 1048576;
  truncateSync(join(p.dir, "level/terrain.res"), big ? 160 * MB : MB);
  truncateSync(join(p.dir, "heavy/pack.res"), big ? 40 * MB : MB);
  truncateSync(join(p.dir, "old/unused.res"), big ? 12 * MB : 64 * 1024);
  return p;
}

test("load time: a heavy startup, a heavy autoload and unused files are reported, a light one is quiet", () => {
  const heavy = heavyProject(true);
  try {
    const f = analyze(new Project(heavy.dir), {});
    const byId = new Map(f.map((x) => [x.id, x]));
    const start = byId.get("load/heavy-startup");
    assert.ok(start, f.map((x) => x.id).join(" "));
    assert.equal(start.severity, "medium");
    assert.equal(start.metric.mb, 200);
    assert.equal(start.evidence[0].file, "level/terrain.res");
    assert.equal(start.evidence[0].chain, "main.tscn -> level.tscn -> level/terrain.res");
    assert.ok(start.evidence.some((e) => e.chain === "content.gd -> heavy/pack.tscn -> heavy/pack.res"));
    assert.ok(!start.evidence.some((e) => e.file === "heavy/later.tscn"), "a path string is not a startup load");
    const auto = byId.get("load/autoload-preloads-heavy");
    assert.ok(auto);
    assert.equal(auto.evidence[0].autoload, "Content");
    assert.equal(auto.evidence[0].chain, "content.gd -> heavy/pack.tscn -> heavy/pack.res");
    const unused = byId.get("assets/unused");
    assert.ok(unused);
    assert.equal(unused.severity, "info");
    assert.deepEqual(unused.evidence, [{ folder: "old/", files: 1, mb: 12 }]);
    for (const x of f) assert.ok(x.title && x.detail && x.category && Array.isArray(x.evidence), x.id);
  } finally {
    heavy.cleanup();
  }
  const light = heavyProject(false);
  try {
    assert.deepEqual(analyze(new Project(light.dir), {}).map((x) => x.id), []);
  } finally {
    light.cleanup();
  }
});

test("unused: lists what nothing refers to by folder, keeps dynamic folders, writes nothing", () => {
  const p = project(FIXTURE);
  try {
    const before = snapshot(p.dir);
    const r = call("optimizer_unused", { project: p.dir, exclude_filter: true });
    assert.deepEqual(snapshot(p.dir), before, "read-only");
    const files = r.folders.flatMap((g) => g.list.map((x) => x.file)).sort();
    assert.deepEqual(files, ["excluded/big.png", "old/commented.tres", "old/in_comment.tscn", "old/old_level.tscn", "old/old_tex.png", "unused.png"]);
    assert.equal(r.unused.files, 6);
    assert.equal(r.unused.shipped_files, 5, "excluded/big.png is already left out of the export");
    assert.ok(r.folders.find((g) => g.folder === "old/").whole_folder);
    assert.deepEqual(r.folders.find((g) => g.folder === "excluded/").list, [{ file: "excluded/big.png", kb: 0, excluded: true }]);
    assert.deepEqual(r.dynamic_prefixes.map((d) => d.prefix).sort(), ["enemies/", "levels/"]);
    assert.deepEqual(r.skipped.addons, { files: 3, unreached: 1 });
    assert.equal(r.skipped.not_exported, 2, "notes.md and tree.bin are not packed by an export");
    assert.ok(r.skipped.companions >= 3);
    assert.equal(r.exclude_filter.add, "old/*, unused.png");
    assert.equal(r.exclude_filter.presets[0].set, "excluded/*, old/*, unused.png");
    assert.ok(r.caveats.some((c) => /C# scripts are all kept/.test(c)));
    // A folder filter narrows the list, not the search.
    const old = call("optimizer_unused", { project: p.dir, folder: "res://old" });
    assert.equal(old.unused.files, 4);
  } finally {
    p.cleanup();
  }
});

test("unused: a path built from res:// itself is a caveat, not a reason to keep everything", () => {
  const p = project({
    "project.godot": `config_version=5\n\n[application]\n\nrun/main_scene="res://main.tscn"\n`,
    "main.tscn": scene([`[ext_resource type="Script" path="res://main.gd" id="1"]`]),
    "main.gd": 'extends Node\n\nfunc open(path):\n\treturn load("res://" + path)\n',
    "stray.png": "png",
  });
  try {
    const r = call("optimizer_unused", { project: p.dir });
    assert.deepEqual(r.folders.flatMap((g) => g.list.map((x) => x.file)), ["stray.png"]);
    assert.ok(r.caveats.some((c) => c.startsWith("main.gd:4 builds paths from res:// itself")), r.caveats.join("\n"));
  } finally {
    p.cleanup();
  }
});

test("unused: without a main scene the audit stays quiet and the tool says why", () => {
  const p = project({ "project.godot": "config_version=5\n", "a.res": "", "b.tres": res("Resource") });
  truncateSync(join(p.dir, "a.res"), 20 * 1048576);
  try {
    assert.deepEqual(analyze(new Project(p.dir), {}).map((x) => x.id), []);
    const r = call("optimizer_unused", { project: p.dir });
    assert.equal(r.unused.files, 2);
    assert.ok(r.caveats.some((c) => c.startsWith("No main scene")));
  } finally {
    p.cleanup();
  }
});

test("unused: the demo world uses every asset; the procedural demo leaves the scenes it builds in code", () => {
  const d = demo();
  try {
    const r = call("optimizer_unused", { project: d.dir });
    assert.equal(r.unused.files, 0, JSON.stringify(r.folders));
    assert.ok(r.checked >= 19);
    const u = findUnused(new Project(d.dir));
    assert.equal(u.unused.length, 0);
    const a = call("optimizer_audit", { project: d.dir });
    assert.ok(!a.findings.some((f) => f.id.startsWith("load/") || f.id === "assets/unused"), a.findings.map((f) => f.id).join(" "));
  } finally {
    d.cleanup();
  }
  const pd = demo({ procedural: true });
  try {
    const files = call("optimizer_unused", { project: pd.dir }).folders.flatMap((g) => g.list.map((x) => x.file));
    for (const f of ["world/house.tscn", "world/lamp.tscn", "world/day_cycle.gd", "materials/brick.tres", "textures/brick.png"]) assert.ok(files.includes(f), f);
    for (const f of ["world/world.tscn", "world/world_builder.gd", "materials/bark.tres", "textures/leaves.png", "materials/ground.tres"]) assert.ok(!files.includes(f), f);
  } finally {
    pd.cleanup();
  }
});

test("unused: the CLI command prints the list and its JSON", async () => {
  const p = project(FIXTURE);
  const out = [];
  const write = process.stdout.write;
  try {
    process.stdout.write = (s) => (out.push(String(s)), true);
    const code = await cliMain(["unused", p.dir, "--exclude-filter"]);
    const codeJson = await cliMain(["unused", p.dir, "--json", "--limit", "2"]);
    process.stdout.write = write;
    assert.equal(code, 0);
    assert.equal(codeJson, 0);
    const text = out[0];
    assert.match(text, /^6 unused files, /);
    assert.match(text, /old\/ {2}4 files, .* \(whole folder\)/);
    assert.match(text, /Kept, paths built at run time: (levels|enemies)\//);
    assert.match(text, /exclude_filter: old\/\*, unused\.png/);
    const json = JSON.parse(out[1]);
    assert.equal(json.unused.files, 6);
    assert.equal(json.folders.reduce((a, g) => a + g.list.length, 0), 2, "limit caps the listed files");
    assert.ok(json.folders.some((g) => g.more > 0));
  } finally {
    process.stdout.write = write;
    p.cleanup();
  }
});

test("explain: load-time and unused-assets topics", () => {
  assert.match(call("optimizer_explain", { topic: "load/heavy-startup" }).title, /Load time/);
  assert.match(call("optimizer_explain", { topic: "load/autoload-preloads-heavy" }).title, /Load time/);
  assert.match(call("optimizer_explain", { topic: "assets/unused" }).title, /nothing refers to/);
  assert.match(call("optimizer_explain", { topic: "unused-assets" }).text, /optimizer_unused/);
});
