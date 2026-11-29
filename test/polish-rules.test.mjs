import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { demo, call } from "./helpers.mjs";
import { audit } from "../src/audit.mjs";
import { Project } from "../src/project.mjs";
import { wavRefusal, wavInfo, unimportableWavs } from "../src/analyze/audio.mjs";
import { analyze as analyzeRuntime, kitUse, withoutComments, EXPLAIN as RUNTIME } from "../src/analyze/runtime.mjs";
import { buildDeps, presetContents, missingFromExport, reach } from "../src/deps.mjs";

// ---- fixtures -------------------------------------------------------------------------------------------------

function project(files, { version = "4.3", settings = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-polish-"));
  const features = version ? `config/features=PackedStringArray("${version}", "Forward Plus")\n` : "";
  const all = { "project.godot": `config_version=5\n\n[application]\n\nconfig/name="Test"\n${features}${settings}`, ...files };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const ids = (findings) => findings.map((f) => f.id);
const find = (findings, id) => findings.find((f) => f.id === id);

const chunk = (id, body) => {
  const h = Buffer.alloc(8);
  h.write(id, 0, "latin1");
  h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body, Buffer.alloc(body.length & 1)]);
};

/** A WAV file: a 16- or 40-byte fmt chunk (WAVE_FORMAT_EXTENSIBLE), silence as samples, optional order and cuts. */
function wav({ rate = 8000, channels = 1, bits = 16, frames = 800, tag = 1, sub = 1, dataFirst = false, noData = false, noFmt = false, cut = 0 } = {}) {
  const fmt = Buffer.alloc(tag === 0xfffe ? 40 : 16);
  fmt.writeUInt16LE(tag, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(Math.floor((rate * channels * bits) / 8), 8);
  fmt.writeUInt16LE(Math.floor((channels * bits) / 8), 12);
  fmt.writeUInt16LE(bits, 14);
  if (tag === 0xfffe) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(bits, 18);
    fmt.writeUInt16LE(sub, 24);
    Buffer.from("0000000010008000" + "00aa00389b71", "hex").copy(fmt, 26);
  }
  const data = chunk("data", Buffer.alloc(frames * channels * Math.max(1, Math.floor(bits / 8))));
  const parts = noFmt ? [data] : noData ? [chunk("fmt ", fmt)] : dataFirst ? [data, chunk("fmt ", fmt)] : [chunk("fmt ", fmt), data];
  const all = Buffer.concat(parts);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(all.length + 4, 4);
  head.write("WAVE", 8, "latin1");
  const full = Buffer.concat([head, all]);
  return cut ? full.subarray(0, full.length - cut) : full;
}

const HASH = "0123456789abcdef0123456789abcdef";
function wavImport(file, { importer = "wav", valid = true } = {}) {
  const base = file.split("/").pop();
  const where = valid ? `type="AudioStreamWAV"\nuid="uid://b${base.length}x"\npath="res://.godot/imported/${base}-${HASH}.sample"\n` : `uid="uid://b${base.length}x"\nvalid=false\n`;
  return `[remap]\n\nimporter="${importer}"\n${importer === "wav" ? where : ""}\n[deps]\n\nsource_file="res://${file}"\n\n[params]\n\ncompress/mode=0\n`;
}

// ---- audio/wav-not-importable ----------------------------------------------------------------------------------

test("wav importer: what Godot refuses, in the order its importer checks, and what it reads fine", () => {
  // Imports: PCM 8/16/24/32 bits, float 32/64, mono or stereo (Godot keeps 16 bits).
  for (const w of [{ bits: 8 }, { bits: 16, channels: 2 }, { bits: 24 }, { bits: 32 }, { tag: 3, bits: 32 }, { tag: 3, bits: 64, channels: 2 }, { rate: 96000, bits: 24, channels: 2 }]) {
    assert.equal(wavRefusal(wav(w), "4.3"), null, JSON.stringify(w));
  }
  const reason = (w, v = "4.3") => wavRefusal(w, v)?.reason ?? null;
  const ext = wavRefusal(wav({ tag: 0xfffe, sub: 1, channels: 2, bits: 24 }), "4.7");
  assert.equal(ext.reason, "extensible");
  assert.equal(ext.header, "8000 Hz stereo 24-bit PCM in WAVE_FORMAT_EXTENSIBLE");
  assert.match(ext.problem, /tags 1 and 3/);
  assert.equal(ext.command, "ffmpeg -i in.wav -c:a pcm_s16le out.wav");
  assert.equal(reason(wav({ tag: 0xfffe, sub: 3, bits: 32 })), "extensible", "float inside the extensible header too");
  assert.equal(reason(wav({ tag: 2, bits: 4 })), "compressed", "Microsoft ADPCM");
  assert.equal(reason(wav({ tag: 0x11, bits: 4 })), "compressed", "IMA ADPCM");
  assert.equal(reason(wav({ tag: 7, bits: 8 })), "compressed", "mu-law");
  assert.match(wavRefusal(wav({ tag: 0x55, bits: 0 }), "4.3").reexport, /\.mp3/);
  // The format tag is checked first, then channels, then bits (as the importer does).
  assert.equal(reason(wav({ tag: 2, channels: 6, bits: 12 })), "compressed");
  const six = wavRefusal(wav({ channels: 6, bits: 24, rate: 96000 }), "4.3");
  assert.equal(six.reason, "channels");
  assert.equal(six.command, "ffmpeg -i in.wav -ac 2 -ar 48000 -c:a pcm_s16le out.wav");
  assert.equal(reason(wav({ channels: 0 })), "channels");
  assert.equal(reason(wav({ bits: 12 })), "bits");
  assert.equal(reason(wav({ tag: 3, bits: 16 })), "float-bits");
  assert.equal(reason(wav({ bits: 48 })), "pcm-bits");
  assert.equal(reason(wav({ dataFirst: true })), "data-before-fmt", "Godot breaks off at the data chunk");
  assert.equal(reason(wav({ dataFirst: true, tag: 0xfffe })), "data-before-fmt", "before it ever sees the fmt chunk");
  assert.equal(reason(wav({ noData: true })), "no-data");
  assert.equal(reason(wav({ noFmt: true })), "data-before-fmt");
  // Cut short: a refusal up to 4.3; 4.4 and later keep what is there; an unknown version proves nothing.
  const cut = wav({ cut: 10 });
  assert.equal(reason(cut, "4.3"), "truncated");
  assert.equal(reason(cut, "4.2"), "truncated");
  assert.equal(reason(cut, "4.4"), null);
  assert.equal(reason(cut, "4.7"), null);
  assert.equal(reason(cut, null), null);
  // Not a RIFF/WAVE file at all.
  assert.equal(reason(Buffer.alloc(0)), "empty");
  assert.equal(reason(Buffer.from("version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n")), "git-lfs-pointer");
  assert.equal(reason(Buffer.concat([Buffer.from("ID3"), Buffer.alloc(20)])), "mp3-named-wav");
  assert.equal(reason(Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0, 0, 0, 0, 0])), "mp3-named-wav");
  assert.equal(reason(Buffer.concat([Buffer.from("OggS"), Buffer.alloc(20)])), "ogg-named-wav");
  assert.equal(reason(Buffer.concat([Buffer.from("RF64"), wav().subarray(4)])), "rf64");
  assert.equal(reason(Buffer.concat([Buffer.from("RIFF\0\0\0\0AVI "), Buffer.alloc(8)])), "not-wave");
  assert.equal(reason(Buffer.from("plain text, not audio")), "not-riff");
  assert.equal(wavRefusal(Buffer.from("plain text, not audio"), "4.3").command, undefined, "nothing to convert");
  assert.equal(wavRefusal("/nonexistent/x.wav", "4.3"), null, "an unreadable file is not judged");
  // wavInfo keeps its contract: null for cut-short files, importable false for refused headers.
  assert.equal(wavInfo(cut), null);
  assert.equal(wavInfo(wav({ tag: 0xfffe, bits: 24 })).importable, false);
  assert.equal(wavInfo(wav({ bits: 24 })).importable, true);
});

test("audio/wav-not-importable: refused files are found with the reason and what to re-export them as", () => {
  const p = project({
    "sfx/door.wav": wav({ tag: 0xfffe, sub: 1, channels: 2, bits: 24 }),
    "sfx/door.wav.import": wavImport("sfx/door.wav", { valid: false }),
    "sfx/surround.wav": wav({ channels: 6 }),
    "music/lfs.wav": Buffer.from("version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n"),
    "sfx/ok.wav": wav({ bits: 24 }),
    "sfx/ok.wav.import": wavImport("sfx/ok.wav"),
  });
  try {
    const f = find(audit(p.dir).findings, "audio/wav-not-importable");
    assert.ok(f);
    assert.equal(f.severity, "high");
    assert.equal(f.fix, null);
    assert.deepEqual(f.evidence.map((e) => [e.file, e.reason]), [["music/lfs.wav", "git-lfs-pointer"], ["sfx/door.wav", "extensible"], ["sfx/surround.wav", "channels"]]);
    const door = f.evidence.find((e) => e.file === "sfx/door.wav");
    assert.equal(door.import, "failed (valid=false)");
    assert.match(door.reexport, /16-bit PCM WAV/);
    assert.match(door.reexport, /Ogg Vorbis/);
    assert.equal(door.command, "ffmpeg -i in.wav -c:a pcm_s16le out.wav");
    assert.match(f.evidence.find((e) => e.file === "music/lfs.wav").reexport, /git lfs pull/);
    assert.equal(f.evidence.find((e) => e.file === "music/lfs.wav").command, undefined);
    assert.equal(f.metric.files, 3);
    assert.equal(f.metric.failed, 1);
    assert.match(f.detail, /already failed to import/);
  } finally {
    p.cleanup();
  }
});

test("audio/wav-not-importable: quiet for importable files, kept or skipped files, and cut files on 4.4+", () => {
  const files = {
    "a.wav": wav({ bits: 24, channels: 2 }),
    "a.wav.import": wavImport("a.wav"),
    "b.wav": wav({ tag: 3, bits: 32 }),
    "kept.wav": wav({ tag: 0xfffe, bits: 24 }),
    "kept.wav.import": wavImport("kept.wav", { importer: "keep" }),
    "skipped.wav": wav({ channels: 8 }),
    "skipped.wav.import": wavImport("skipped.wav", { importer: "skip" }),
    "cut.wav": wav({ cut: 20 }),
  };
  for (const version of ["4.4", "4.7", null]) {
    const p = project(files, { version });
    try {
      assert.ok(!ids(audit(p.dir).findings).includes("audio/wav-not-importable"), String(version));
      assert.deepEqual(unimportableWavs(new Project(p.dir)), []);
    } finally {
      p.cleanup();
    }
  }
  const old = project(files, { version: "4.3" });
  try {
    assert.deepEqual(unimportableWavs(new Project(old.dir)).map((w) => [w.file, w.reason]), [["cut.wav", "truncated"]]);
  } finally {
    old.cleanup();
  }
});

// ---- runtime/kit-not-applied ----------------------------------------------------------------------------------

/** A small 3D game with the kit installed through the install fix, plus the given files. */
function kitGame(files = {}, { settings = "" } = {}) {
  const p = project(
    {
      "main.tscn": `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node3D"]\nscript = ExtResource("1")\n\n[node name="Box" type="MeshInstance3D" parent="."]\n`,
      "main.gd": "extends Node3D\n\nfunc _ready():\n\tpass\n",
      ...files,
    },
    { version: "4.7", settings: `run/main_scene="res://main.tscn"\n${settings}` },
  );
  call("optimizer_fix", { project: p.dir, fix: "install" });
  return p;
}

test("runtime/kit-not-applied: the kit is installed and nothing applies a tier", () => {
  const p = kitGame({}, { settings: `\n[display]\n\nwindow/size/viewport_width=2560\nwindow/size/viewport_height=1440\n` });
  try {
    const r = audit(p.dir);
    const f = find(r.findings, "runtime/kit-not-applied");
    assert.ok(f, ids(r.findings).join(" "));
    assert.equal(f.severity, "medium");
    assert.equal(f.fix, null);
    assert.deepEqual(f.evidence[0], { file: "addons/gameoptimizer/go_quality.gd", autoload: "GOQuality", apply_on_ready: false, at: f.evidence[0].at });
    assert.match(f.evidence[0].at, /^addons\/gameoptimizer\/go_quality\.gd:\d+$/);
    // A finding the kit keeps quiet is named, and stays out of the audit itself.
    assert.deepEqual(f.metric.masked, ["settings/native-high-resolution"]);
    assert.ok(!ids(r.findings).includes("settings/native-high-resolution"));
    assert.ok(f.evidence.some((e) => e.quiet_while_kit_installed === "settings/native-high-resolution"));
    // GOGovernor.start never called: a note in the same finding, not a finding of its own.
    const gov = f.evidence.find((e) => e.governor);
    assert.equal(gov.severity, "info");
    assert.equal(f.metric.governor_started, false);
    assert.equal(r.findings.filter((x) => x.id.startsWith("runtime/")).length, 1);
  } finally {
    p.cleanup();
  }
});

test("runtime/kit-not-applied: load_saved alone, auto_detect alone, a commented call or another apply_tier do not apply a tier", () => {
  const cases = {
    "only load_saved": "extends Node\n\nfunc _ready():\n\tGOQuality.load_saved()\n",
    "only auto_detect": "extends Node\n\nfunc _ready():\n\tprint(GOQuality.auto_detect())\n",
    commented: 'extends Node\n\nfunc _ready():\n\t# GOQuality.apply_tier("high")\n\tpass\n',
    "own method": 'extends Node\n\nfunc apply_tier(t):\n\tpass\n\nfunc _ready():\n\tapply_tier("x")\n',
  };
  for (const [name, code] of Object.entries(cases)) {
    const p = kitGame({ "main.gd": code });
    try {
      const f = find(analyzeRuntime(new Project(p.dir), { is3d: true }), "runtime/kit-not-applied");
      assert.ok(f, name);
      if (name === "only load_saved") assert.ok(f.evidence.some((e) => e.at === "main.gd:4" && /load_saved/.test(e.note)));
      if (name === "only auto_detect") assert.ok(f.evidence.some((e) => e.at === "main.gd:4" && /applies nothing/.test(e.note)));
    } finally {
      p.cleanup();
    }
  }
});

test("runtime/kit-not-applied: apply_on_ready in the tiers file is not read by GOQuality, and says so", () => {
  const p = kitGame();
  try {
    const json = join(p.dir, "addons/gameoptimizer/quality_tiers.json");
    writeFileSync(json, readFileSync(json, "utf8").replace('"version": 1,', '"version": 1,\n\t"apply_on_ready": true,'));
    const f = find(analyzeRuntime(new Project(p.dir), {}), "runtime/kit-not-applied");
    assert.ok(f, "the kit reads only default and tiers from the file");
    assert.ok(f.evidence.some((e) => e.file === "addons/gameoptimizer/quality_tiers.json" && /does nothing/.test(e.note)));
  } finally {
    p.cleanup();
  }
});

test("runtime/kit-not-applied: quiet when a script applies a tier, apply_on_ready is on, or the kit is not installed", () => {
  const right = {
    "apply_tier in GDScript": { "main.gd": "extends Node3D\n\nfunc _ready():\n\tif not GOQuality.load_saved():\n\t\tGOQuality.apply_tier(GOQuality.auto_detect())\n" },
    "through the node path": { "main.gd": 'extends Node3D\n\nfunc _ready():\n\tget_node("/root/GOQuality").call("apply_tier", "medium")\n' },
    "from C#": { "Game.cs": 'using Godot;\npublic partial class Game : Node { public override void _Ready() { GetNode("/root/GOQuality").Call("apply_tier", "high"); } }\n' },
    "apply_on_ready set by a script": { "main.gd": "extends Node3D\n\nfunc _enter_tree():\n\tGOQuality.apply_on_ready = true\n" },
    "a scene with apply_on_ready": { "quality.tscn": `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://addons/gameoptimizer/go_quality.gd" id="1"]\n\n[node name="GOQuality" type="Node"]\nscript = ExtResource("1")\napply_on_ready = true\n` },
  };
  for (const [name, files] of Object.entries(right)) {
    const p = kitGame(files);
    try {
      assert.deepEqual(ids(analyzeRuntime(new Project(p.dir), {})), [], name);
    } finally {
      p.cleanup();
    }
  }
  // The project's copy of go_quality.gd with apply_on_ready on by default.
  const edited = kitGame();
  try {
    const gd = join(edited.dir, "addons/gameoptimizer/go_quality.gd");
    writeFileSync(gd, readFileSync(gd, "utf8").replace("@export var apply_on_ready: bool = false", "@export var apply_on_ready: bool = true"));
    assert.deepEqual(ids(audit(edited.dir).findings).filter((i) => i.startsWith("runtime/")), []);
  } finally {
    edited.cleanup();
  }
  // No kit: nothing to apply (runtime/no-quality-tiers covers that).
  const none = project({ "main.gd": "extends Node\n" });
  try {
    assert.deepEqual(analyzeRuntime(new Project(none.dir), {}), []);
  } finally {
    none.cleanup();
  }
});

test("runtime/kit-not-applied: GOGovernor.start counts as started; the tier is still the finding", () => {
  const p = kitGame({ "main.gd": "extends Node3D\n\nfunc _ready():\n\tGOGovernor.start(60)\n" });
  try {
    const f = find(analyzeRuntime(new Project(p.dir), {}), "runtime/kit-not-applied");
    assert.ok(f);
    assert.ok(!f.evidence.some((e) => e.governor));
    assert.equal(f.metric.governor_started, true);
    const use = kitUse(new Project(p.dir));
    assert.deepEqual(use.governor, ["main.gd:4"]);
  } finally {
    p.cleanup();
  }
  assert.equal(withoutComments('a = 1 # GOQuality.apply_tier("x")\nb = "# not a comment"\n'), 'a = 1 \nb = "# not a comment"\n');
  assert.equal(withoutComments("int a; /* x\ny */ // z\nvar s = \"//keep\";", true), 'int a; \n \nvar s = "//keep";');
  assert.equal(RUNTIME["runtime-kit"].findings[0], "runtime/kit-not-applied");
});

// ---- load/missing-from-export ----------------------------------------------------------------------------------

const scene = (ext = [], body = "") => `[gd_scene format=3]\n\n${ext.join("\n")}\n\n[node name="Root" type="Node3D"]\n${body}`;
const res = (type, ext = []) => `[gd_resource type="${type}" format=3]\n\n${ext.join("\n")}\n\n[resource]\n`;
const presets = (filter, { files = [], include = "", exclude = "", name = "Windows" } = {}) =>
  `[preset.0]\n\nname="${name}"\nplatform="Windows Desktop"\nrunnable=true\nexport_filter="${filter}"\n${files.length ? `export_files=PackedStringArray(${files.map((f) => `"res://${f}"`).join(", ")})\n` : ""}include_filter="${include}"\nexclude_filter="${exclude}"\nexport_path=""\n\n[preset.0.options]\n\n`;

/** A game that reaches files in every way an export can miss, with the given export_presets.cfg. */
function exportGame(presetText, extra = {}) {
  return project(
    {
      "main.tscn": scene([`[ext_resource type="Script" path="res://main.gd" id="1"]`, `[ext_resource type="Texture2D" path="res://art/ground.png" id="2"]`], `script = ExtResource("1")\n`),
      "main.gd": [
        "extends Node3D",
        "",
        'const HUD = preload("res://ui/hud.tscn")',
        "# var old = load(\"res://old/gone.tscn\")",
        "",
        "func _ready():",
        '\tvar items = FileAccess.open("res://data/items.cfg", FileAccess.READ)',
        '\tvar enemy = load("res://enemies/%s.tscn" % "orc")',
        "\tUtil.hello()",
        "",
        "func next():",
        '\tget_tree().change_scene_to_file("res://levels/two.tscn")',
        "",
      ].join("\n"),
      "art/ground.png": "png",
      "ui/hud.tscn": scene(),
      "ui/theme.tres": res("Theme"),
      "data/items.cfg": "[items]\nsword=1\n",
      "enemies/orc.tscn": scene(),
      "levels/two.tscn": scene([`[ext_resource type="Texture2D" path="res://levels/two.png" id="1"]`]),
      "levels/two.png": "png",
      "scripts/util.gd": "class_name Util\nextends RefCounted\n\nstatic func hello():\n\tpass\n",
      "game.gd": 'extends Node\n\nvar sfx = preload("res://audio/click.ogg")\n',
      "audio/click.ogg": "OggS",
      "addons/tool/plugin.cfg": '[plugin]\n\nname="Tool"\nscript="plugin.gd"\n',
      "addons/tool/plugin.gd": '@tool\nextends EditorPlugin\n\nfunc _enter_tree():\n\tvar notes = FileAccess.open("res://addons/tool/notes.txt", FileAccess.READ)\n',
      "addons/tool/notes.txt": "editor only\n",
      "icon.svg": "<svg/>",
      ...(presetText === null ? {} : { "export_presets.cfg": presetText }),
      ...extra,
    },
    { version: "4.7", settings: `run/main_scene="res://main.tscn"\nconfig/icon="res://icon.svg"\n\n[autoload]\n\nGame="*res://game.gd"\n\n[gui]\n\ntheme/custom="res://ui/theme.tres"\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/tool/plugin.cfg")\n` },
  );
}

test("export model: what a selected-resources preset packs, as the exporter decides it", () => {
  const p = exportGame(presets("resources", { files: ["main.tscn"] }));
  try {
    const project_ = new Project(p.dir);
    const graph = buildDeps(project_);
    const { files } = presetContents(project_, graph, graph.presets[0]);
    // The picked scene with its ext_resources, every autoload, the icon. Not what scripts preload or load.
    assert.deepEqual([...files].sort(), ["art/ground.png", "game.gd", "icon.svg", "main.gd", "main.tscn"]);
    // Scenes mode skips picked files that are not scenes.
    const s = exportGame(presets("scenes", { files: ["ui/theme.tres", "main.tscn"] }));
    try {
      const ps = new Project(s.dir);
      const gs = buildDeps(ps);
      assert.ok(!presetContents(ps, gs, gs.presets[0]).files.has("ui/theme.tres"));
      assert.ok(presetContents(ps, gs, gs.presets[0]).files.has("main.tscn"));
    } finally {
      s.cleanup();
    }
    // reach can leave fuzzy file-name matches out.
    assert.ok(reach(graph, ["main.tscn"], { skip: new Set(["name"]) }).has("levels/two.tscn"));
  } finally {
    p.cleanup();
  }
});

test("load/missing-from-export: a selected-resources preset misses what code loads, preloads and builds paths to", () => {
  const p = exportGame(presets("resources", { files: ["main.tscn"] }));
  try {
    const f = find(audit(p.dir).findings, "load/missing-from-export");
    assert.ok(f);
    assert.equal(f.severity, "high");
    assert.equal(f.fix, null);
    const by = new Map(f.evidence.map((e) => [e.file ?? e.folder, e]));
    assert.deepEqual([...by.keys()].sort(), ["audio/click.ogg", "data/items.cfg", "enemies/", "levels/two.tscn", "scripts/util.gd", "ui/hud.tscn", "ui/theme.tres"]);
    assert.deepEqual(by.get("ui/hud.tscn"), { file: "ui/hud.tscn", presets: ["Windows"], from: "main.gd:3", code: 'const HUD = preload("res://ui/hud.tscn")', via: "preload()", why: "not picked, and not an ext_resource dependency of a picked file or an autoload" });
    assert.equal(by.get("levels/two.tscn").from, "main.gd:12");
    assert.equal(by.get("levels/two.tscn").via, "load()");
    assert.equal(by.get("data/items.cfg").via, "path in a string");
    assert.match(by.get("data/items.cfg").why, /text file/);
    assert.deepEqual({ ...by.get("enemies/"), why: undefined }, { folder: "enemies/", files: 1, presets: ["Windows"], from: "main.gd:8", code: 'var enemy = load("res://enemies/%s.tscn" % "orc")', via: "path built at run time", why: undefined });
    assert.equal(by.get("scripts/util.gd").via, "class_name use");
    assert.equal(by.get("scripts/util.gd").from, "main.gd:9");
    assert.equal(by.get("ui/theme.tres").via, "project setting gui/theme/custom");
    assert.equal(by.get("ui/theme.tres").from, "project.godot:" + by.get("ui/theme.tres").from.split(":")[1]);
    assert.equal(by.get("audio/click.ogg").from, "game.gd:3", "an autoload ships, its preloads do not");
    assert.ok(!by.has("old/gone.tscn") && !by.has("addons/tool/notes.txt"), "comments and editor plugins do not count");
    // A project setting comes before code references.
    assert.equal(f.evidence[0].file, "ui/theme.tres");
    // What to change: pick the resources (they bring their dependencies), include the rest.
    const [pr] = f.metric.presets;
    assert.equal(pr.name, "Windows");
    assert.equal(pr.mode, "resources");
    assert.deepEqual(pr.pick.sort(), ["audio/click.ogg", "levels/two.tscn", "scripts/util.gd", "ui/hud.tscn", "ui/theme.tres"]);
    assert.equal(pr.include_filter, "data/items.cfg, enemies/*");
  } finally {
    p.cleanup();
  }
});

test("load/missing-from-export: include_filter adds files without their dependencies; exclude_filter removes them in every mode", () => {
  const all = "ui/*, data/*.cfg, enemies/*, levels/two.tscn, scripts/*, audio/*";
  const p = exportGame(presets("resources", { files: ["main.tscn"], include: all }));
  try {
    const f = find(audit(p.dir).findings, "load/missing-from-export");
    assert.ok(f, "levels/two.tscn is included, its texture is not");
    assert.deepEqual(f.evidence.map((e) => [e.file, e.from, e.via]), [["levels/two.png", "levels/two.tscn:3", "ext_resource"]]);
  } finally {
    p.cleanup();
  }
  const ex = exportGame(presets("all_resources", { include: "data/*.cfg", exclude: "levels/*" }));
  try {
    const f = find(audit(ex.dir).findings, "load/missing-from-export");
    // The excluded scene, and what it needs once it ships again (its texture is excluded too).
    assert.deepEqual(f.evidence.map((e) => [e.file, e.from, e.why]), [["levels/two.tscn", "main.gd:12", "exclude_filter removes it"], ["levels/two.png", "levels/two.tscn:3", "exclude_filter removes it"]]);
    assert.deepEqual(f.metric.presets[0].exclude_filter_drops, ["levels/two.tscn", "levels/two.png"]);
  } finally {
    ex.cleanup();
  }
  // "Export all but selected" and the customized (dedicated server) mode drop files the game still loads.
  const but = exportGame(presets("exclude", { files: ["ui/hud.tscn"], include: "data/*.cfg" }));
  try {
    assert.deepEqual(missingFromExport(new Project(but.dir)).map((m) => [m.file, m.why]), [["ui/hud.tscn", "the preset excludes it"]]);
  } finally {
    but.cleanup();
  }
  const server = exportGame(presets("customized", { include: "data/*.cfg" }).replace('export_path=""', 'export_path=""\ncustomized_files={\n"res://": "strip",\n"res://levels/": "remove"\n}'));
  try {
    assert.deepEqual(missingFromExport(new Project(server.dir)).map((m) => [m.file, m.why]), [["levels/two.tscn", "the preset removes it"], ["levels/two.png", "the preset removes it"]]);
  } finally {
    server.cleanup();
  }
});

test("load/missing-from-export: text files are not packed even with all resources; the main scene must be picked", () => {
  const p = exportGame(presets("all_resources"));
  try {
    const f = find(audit(p.dir).findings, "load/missing-from-export");
    assert.deepEqual(f.evidence.map((e) => [e.file, e.from]), [["data/items.cfg", "main.gd:7"]]);
    assert.equal(f.metric.presets[0].include_filter, "data/items.cfg");
  } finally {
    p.cleanup();
  }
  const scenes = exportGame(presets("scenes", { files: ["levels/two.tscn"], include: "data/*" }));
  try {
    const lost = missingFromExport(new Project(scenes.dir));
    const main = lost.find((m) => m.file === "main.tscn");
    assert.deepEqual({ via: main.via, from: main.from, code: main.code }, { via: "main scene", from: "project.godot", code: 'run/main_scene="res://main.tscn"' });
    // Picking the main scene brings main.gd and the ground texture; what main.gd loads by path is named in the same pass.
    assert.ok(!lost.some((m) => m.file === "main.gd" || m.file === "art/ground.png"));
    assert.deepEqual(lost.filter((m) => m.from === "main.gd").map((m) => m.file ?? m.folder).sort(), ["enemies/", "scripts/util.gd", "ui/hud.tscn"]);
    assert.ok(!lost.some((m) => m.file === "levels/two.tscn" || m.file === "data/items.cfg"), "picked or included");
  } finally {
    scenes.cleanup();
  }
});

test("load/missing-from-export: quiet with all resources and the data included, without presets, and when nothing is loaded by path", () => {
  const right = exportGame(presets("all_resources", { include: "data/*.cfg" }));
  try {
    assert.ok(!ids(audit(right.dir).findings).includes("load/missing-from-export"));
  } finally {
    right.cleanup();
  }
  const picked = exportGame(presets("resources", { files: ["main.tscn", "ui/hud.tscn", "ui/theme.tres", "levels/two.tscn", "scripts/util.gd", "audio/click.ogg", "enemies/orc.tscn"], include: "data/*.cfg" }));
  try {
    assert.deepEqual(missingFromExport(new Project(picked.dir)), [], "every file picked or included, with its dependencies");
  } finally {
    picked.cleanup();
  }
  const none = exportGame(null);
  try {
    assert.ok(!ids(audit(none.dir).findings).includes("load/missing-from-export"));
  } finally {
    none.cleanup();
  }
  // A selected-resources game that reaches everything through ext_resource.
  const plain = project(
    {
      "main.tscn": scene([`[ext_resource type="PackedScene" path="res://level.tscn" id="1"]`]),
      "level.tscn": scene([`[ext_resource type="Texture2D" path="res://tex.png" id="1"]`]),
      "tex.png": "png",
      "export_presets.cfg": presets("scenes", { files: ["main.tscn"] }),
    },
    { settings: `run/main_scene="res://main.tscn"\n` },
  );
  try {
    assert.deepEqual(missingFromExport(new Project(plain.dir)), []);
  } finally {
    plain.cleanup();
  }
});

test("load/missing-from-export: many files of one folder are one line to pick; class names in comments and overridden paths do not count", () => {
  const p = project(
    {
      "main.tscn": scene([`[ext_resource type="Script" path="res://main.gd" id="1"]`, `[ext_resource type="Material" uid="uid://newmat01" path="res://old/mat.tres" id="2"]`], `script = ExtResource("1")\n`),
      "main.gd": 'extends Node\n\n# Helper is mentioned here only\nvar s = "Helper"\n\nfunc _ready():\n\tfor n in ["a", "b", "c"]:\n\t\tpass\n\tload("res://lvl/a.tscn")\n\tload("res://lvl/b.tscn")\n\tload("res://lvl/c.tscn")\n',
      "lvl/a.tscn": scene(),
      "lvl/b.tscn": scene(),
      "lvl/c.tscn": scene(),
      "helper.gd": "class_name Helper\nextends RefCounted\n",
      "mat.tres": `[gd_resource type="StandardMaterial3D" format=3 uid="uid://newmat01"]\n\n[resource]\n`,
      "old/mat.tres": res("StandardMaterial3D"),
      "export_presets.cfg": presets("resources", { files: ["main.tscn"] }),
    },
    { settings: `run/main_scene="res://main.tscn"\n` },
  );
  try {
    const f = find(audit(p.dir).findings, "load/missing-from-export");
    assert.deepEqual(f.evidence.map((e) => e.file), ["lvl/a.tscn", "lvl/b.tscn", "lvl/c.tscn"]);
    assert.deepEqual(f.metric.presets[0].pick, ["lvl/"]);
  } finally {
    p.cleanup();
  }
});

// ---- the demo world and explain -------------------------------------------------------------------------------

test("the new rules are quiet on the demo world; explain covers their finding ids", () => {
  const d = demo();
  try {
    const found = ids(audit(d.dir).findings);
    for (const id of ["audio/wav-not-importable", "runtime/kit-not-applied", "load/missing-from-export"]) assert.ok(!found.includes(id), id);
  } finally {
    d.cleanup();
  }
  assert.match(call("optimizer_explain", { topic: "audio/wav-not-importable" }).text, /WAVE_FORMAT_EXTENSIBLE/);
  assert.match(call("optimizer_explain", { topic: "load/missing-from-export" }).text, /include_filter/);
  assert.match(RUNTIME["runtime-kit"].text, /apply_on_ready/);
});
