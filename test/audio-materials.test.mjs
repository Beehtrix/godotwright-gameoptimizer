import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { demo, call } from "./helpers.mjs";
import { audit } from "../src/audit.mjs";
import { Project } from "../src/project.mjs";
import { Transaction, undo } from "../src/journal.mjs";
import { wavInfo, wavMemory, defaultCompressMode, compressedMode, EXPLAIN as AUDIO } from "../src/analyze/audio.mjs";
import { EXPLAIN as MATERIALS } from "../src/analyze/materials.mjs";
import { fixAudio } from "../src/fix/audio.mjs";

// ---- fixtures -------------------------------------------------------------------------------------------------

function project(files, { version = "4.3" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-am-"));
  const features = version ? `config/features=PackedStringArray("${version}", "Forward Plus")\n` : "";
  const all = { "project.godot": `config_version=5\n\n[application]\n\nconfig/name="Test"\n${features}`, ...files };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const chunk = (id, body) => {
  const h = Buffer.alloc(8);
  h.write(id, 0, "latin1");
  h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body, Buffer.alloc(body.length & 1)]);
};

/** A WAV file: fmt (plain or WAVE_FORMAT_EXTENSIBLE), optional extra chunks before data, silence as samples. */
function wav({ rate = 8000, channels = 1, bits = 16, seconds = 1, tag = 1, sub = 1, before = [], smpl = null, dataFirst = false } = {}) {
  const fmt = Buffer.alloc(tag === 0xfffe ? 40 : 16);
  fmt.writeUInt16LE(tag, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE((rate * channels * bits) / 8, 8);
  fmt.writeUInt16LE((channels * bits) / 8, 12);
  fmt.writeUInt16LE(bits, 14);
  if (tag === 0xfffe) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(bits, 18);
    fmt.writeUInt32LE(channels === 2 ? 3 : 4, 20);
    fmt.writeUInt16LE(sub, 24); // SubFormat GUID xxxx0000-0000-0010-8000-00aa00389b71
    Buffer.from("0000000010008000" + "00aa00389b71", "hex").copy(fmt, 26);
  }
  const data = chunk("data", Buffer.alloc(Math.round(rate * seconds) * channels * (bits / 8)));
  const parts = [];
  if (smpl !== null) {
    const s = Buffer.alloc(60);
    s.writeUInt32LE(1, 28); // one loop
    s.writeUInt32LE(smpl, 40); // its type
    s.writeUInt32LE(0, 44);
    s.writeUInt32LE(100, 48);
    parts.push(chunk("smpl", s));
  }
  const body = dataFirst ? [data, chunk("fmt ", fmt), ...before, ...parts] : [chunk("fmt ", fmt), ...before, ...parts, data];
  const all = Buffer.concat(body);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(all.length + 4, 4);
  head.write("WAVE", 8, "latin1");
  return Buffer.concat([head, all]);
}

const HASH = "0123456789abcdef0123456789abcdef";
/** The .import file Godot 4 writes for a WAV (compress/mode left out when mode is null). */
function wavImport(file, { mode = 0, loop = 0, importer = "wav" } = {}) {
  const base = file.split("/").pop();
  return `[remap]\n\nimporter="${importer}"\ntype="AudioStreamWAV"\nuid="uid://b${base.length}x"\npath="res://.godot/imported/${base}-${HASH}.sample"\n\n[deps]\n\nsource_file="res://${file}"\ndest_files=["res://.godot/imported/${base}-${HASH}.sample"]\n\n[params]\n\nforce/8_bit=false\nforce/mono=false\nforce/max_rate=false\nforce/max_rate_hz=44100\nedit/trim=false\nedit/normalize=false\nedit/loop_mode=${loop}\nedit/loop_begin=0\nedit/loop_end=-1\n${mode === null ? "" : `compress/mode=${mode}\n`}`;
}
const md5Of = (file) => `.godot/imported/${file.split("/").pop()}-${HASH}.md5`;

/** Every file under dir except the journal, as base64: .godot is included, the fix deletes .md5 stamps there. */
function snap(dir) {
  const out = new Map();
  const walk = (abs, rel) => {
    for (const n of readdirSync(abs)) {
      if (n === ".gameoptimizer") continue;
      const p = join(abs, n);
      if (statSync(p).isDirectory()) walk(p, rel + n + "/");
      else out.set(rel + n, readFileSync(p).toString("base64"));
    }
  };
  walk(dir, "");
  return out;
}

const ids = (r) => r.findings.map((f) => f.id);
const find = (r, id) => r.findings.find((f) => f.id === id);

// ---- WAV headers ------------------------------------------------------------------------------------------------

test("wav header: PCM, float, 8-bit and the memory Godot keeps", () => {
  const pcm = wavInfo(wav({ rate: 44100, channels: 2, bits: 16, seconds: 2 }));
  assert.deepEqual({ ...pcm }, { format: "pcm", extensible: false, channels: 2, rate: 44100, bits: 16, frames: 88200, seconds: 2, dataBytes: 352800, loop: null, importable: true });
  assert.equal(wavMemory(pcm), 352800);
  assert.equal(wavMemory(pcm, { mode: 1 }), 2 * (44100 + 4)); // IMA-ADPCM: 4 bits a sample plus a 4-byte header per channel
  assert.equal(wavMemory(pcm, { mode: 2 }), 8 + 18 * (16 * 2 + 8) + 4410 * 16); // QOA frames and slices
  assert.equal(wavMemory(pcm, { mono: true }), 176400);
  assert.equal(wavMemory(pcm, { maxRate: 22050 }), 176400);
  const float = wavInfo(wav({ bits: 32, tag: 3, seconds: 1 }));
  assert.equal(float.format, "float");
  assert.equal(float.importable, true);
  assert.equal(wavMemory(float), 8000 * 2, "float and 24-bit samples are stored as 16-bit PCM");
  const eight = wavInfo(wav({ bits: 8, seconds: 1 }));
  assert.equal(wavMemory(eight), 8000);
});

test("wav header: WAVE_FORMAT_EXTENSIBLE, odd chunks, loops, and files that are cut short", () => {
  const ext = wavInfo(wav({ tag: 0xfffe, sub: 1, channels: 2, bits: 24, seconds: 1 }));
  assert.equal(ext.format, "pcm");
  assert.equal(ext.extensible, true);
  assert.equal(ext.frames, 8000);
  assert.equal(ext.importable, false, "Godot's importer only takes format tags 1 and 3");
  assert.equal(wavInfo(wav({ tag: 0xfffe, sub: 3, bits: 32 })).format, "float");
  // An odd-sized chunk before data is padded to an even size.
  const odd = wavInfo(wav({ seconds: 1, before: [chunk("LIST", Buffer.from("INFOx"))] }));
  assert.equal(odd.frames, 8000);
  assert.equal(wavInfo(wav({ smpl: 1 })).loop, "pingpong");
  assert.equal(wavInfo(wav({ smpl: 0 })).loop, "forward");
  assert.equal(wavInfo(wav({ smpl: 2 })).loop, "backward");
  assert.equal(wavInfo(wav({ smpl: 7 })).loop, null);
  assert.equal(wavInfo(wav({ dataFirst: true })).importable, false);
  assert.equal(wavInfo(wav({ channels: 6 })).importable, false);
  // Not a WAV, or cut short.
  const full = wav({ seconds: 1 });
  assert.equal(wavInfo(full.subarray(0, 8)), null);
  assert.equal(wavInfo(full.subarray(0, 30)), null, "fmt chunk cut short");
  assert.equal(wavInfo(full.subarray(0, full.length - 10)), null, "data chunk cut short");
  assert.equal(wavInfo(full.subarray(0, 36)), null, "no data chunk");
  assert.equal(wavInfo(Buffer.concat([Buffer.from("RIFX"), full.subarray(4)])), null);
  assert.equal(wavInfo(Buffer.from("not a wav file at all")), null);
  // A path reads the same as the buffer, with positional reads.
  const p = project({ "a.wav": full });
  try {
    assert.deepEqual(wavInfo(join(p.dir, "a.wav")), wavInfo(full));
    assert.equal(wavInfo(join(p.dir, "missing.wav")), null);
  } finally {
    p.cleanup();
  }
});

test("wav importer defaults and modes by engine version", () => {
  assert.equal(defaultCompressMode("4.2"), 0);
  assert.equal(defaultCompressMode("4.3"), 0);
  assert.equal(defaultCompressMode("4.4"), 2);
  assert.equal(defaultCompressMode("4.7"), 2);
  assert.equal(defaultCompressMode(null), null);
  assert.equal(compressedMode("4.2"), 1);
  assert.equal(compressedMode("4.3"), 2);
  assert.equal(compressedMode(null), 1);
});

// ---- audio/long-uncompressed-wav ---------------------------------------------------------------------------------

test("audio/long-uncompressed-wav: long PCM imports are found, short sounds and compressed files are not", () => {
  const p = project({
    "music/theme.wav": wav({ rate: 22050, channels: 2, seconds: 12 }),
    "music/theme.wav.import": wavImport("music/theme.wav", { mode: 0 }),
    "sfx/jump.wav": wav({ seconds: 2 }),
    "sfx/jump.wav.import": wavImport("sfx/jump.wav", { mode: 0 }),
    "music/ambience.wav": wav({ seconds: 30 }),
    "music/ambience.wav.import": wavImport("music/ambience.wav", { mode: 2 }),
    "music/other.ogg": Buffer.from("OggS"),
  });
  try {
    const f = find(audit(p.dir), "audio/long-uncompressed-wav");
    assert.ok(f);
    assert.deepEqual(f.evidence, [{ file: "music/theme.wav", seconds: 12, mb: 1, format: "22050 Hz stereo 16-bit", import: "pcm" }]);
    assert.deepEqual(f.fix, { fix: "audio" });
    assert.equal(f.metric.files, 1);
    assert.ok(f.metric.after_mb < f.metric.mb / 4);
    assert.equal(f.severity, "low");
  } finally {
    p.cleanup();
  }
});

test("audio/long-uncompressed-wav: quiet when the project does it right", () => {
  const right = project(
    {
      "music/theme.wav": wav({ seconds: 20 }),
      "music/theme.wav.import": wavImport("music/theme.wav", { mode: 2 }),
      "music/menu.wav": wav({ seconds: 20 }),
      "music/menu.wav.import": wavImport("music/menu.wav", { mode: 1 }),
      "music/kept.wav": wav({ seconds: 20 }),
      "music/kept.wav.import": wavImport("music/kept.wav", { importer: "keep" }),
      "music/broken.wav": wav({ seconds: 20, tag: 0xfffe }), // Godot cannot import it at all
      "music/broken.wav.import": wavImport("music/broken.wav", { mode: 0 }),
      "sfx/hit.wav": wav({ seconds: 9.5 }),
      "sfx/hit.wav.import": wavImport("sfx/hit.wav", { mode: 0 }),
    },
    { version: "4.3" },
  );
  try {
    assert.ok(!ids(audit(right.dir)).includes("audio/long-uncompressed-wav"));
  } finally {
    right.cleanup();
  }
  // Without compress/mode (or without an .import file) the importer default decides: QOA from 4.4, PCM before.
  const files = { "a.wav": wav({ seconds: 15 }), "a.wav.import": wavImport("a.wav", { mode: null }), "b.wav": wav({ seconds: 15 }) };
  const new44 = project(files, { version: "4.4" });
  const old42 = project(files, { version: "4.2" });
  const unknown = project(files, { version: null });
  try {
    assert.ok(!ids(audit(new44.dir)).includes("audio/long-uncompressed-wav"));
    assert.ok(!ids(audit(unknown.dir)).includes("audio/long-uncompressed-wav"), "an unknown version proves nothing");
    const f = find(audit(old42.dir), "audio/long-uncompressed-wav");
    assert.deepEqual(f.evidence.map((e) => [e.file, e.import]).sort(), [["a.wav", "pcm"], ["b.wav", "missing"]]);
    assert.deepEqual(f.fix, { fix: "audio" });
  } finally {
    new44.cleanup();
    old42.cleanup();
    unknown.cleanup();
  }
  // Only files without an .import file: nothing for the fix to edit yet.
  const raw = project({ "b.wav": wav({ seconds: 15 }) }, { version: "4.2" });
  try {
    assert.equal(find(audit(raw.dir), "audio/long-uncompressed-wav").fix, null);
  } finally {
    raw.cleanup();
  }
});

// ---- the audio fix -------------------------------------------------------------------------------------------

test("fix audio: dry run writes nothing, apply sets QOA, a second run changes nothing, undo restores every byte", () => {
  const p = project(
    {
      "music/theme.wav": wav({ rate: 22050, channels: 2, seconds: 12 }),
      "music/theme.wav.import": wavImport("music/theme.wav", { mode: 0 }),
      [md5Of("music/theme.wav")]: 'source_md5="x"\ndest_md5="y"\n',
      "music/night.wav": wav({ seconds: 40 }),
      "music/night.wav.import": wavImport("music/night.wav", { mode: 0, loop: 3 }),
      "sfx/jump.wav": wav({ seconds: 2 }),
      "sfx/jump.wav.import": wavImport("sfx/jump.wav", { mode: 0 }),
    },
    { version: "4.3" },
  );
  try {
    const before = snap(p.dir);
    const dry = call("optimizer_fix", { project: p.dir, fix: "audio", dry_run: true });
    assert.equal(dry.dry_run, true);
    assert.equal(dry.result.imports_changed, 2);
    assert.deepEqual([...dry.files_changed].sort(), ["music/night.wav.import", "music/theme.wav.import"]);
    assert.deepEqual(snap(p.dir), before, "a dry run writes nothing");

    const out = call("optimizer_fix", { project: p.dir, fix: "audio" });
    const r = out.result;
    assert.equal(r.imports_changed, 2);
    assert.equal(r.mode, 2);
    assert.equal(r.reimport, true);
    assert.ok(r.note.includes("compress/mode = 2"));
    assert.ok(r.mb_after < r.mb_before);
    assert.deepEqual(out.files_deleted, [md5Of("music/theme.wav")]);
    assert.ok(out.journal);
    // Only the one line changed; every other byte of the .import file is the same.
    const text = readFileSync(join(p.dir, "music/theme.wav.import"), "utf8");
    assert.equal(text, wavImport("music/theme.wav", { mode: 0 }).replace("compress/mode=0", "compress/mode=2"));
    assert.equal(readFileSync(join(p.dir, "sfx/jump.wav.import"), "utf8"), wavImport("sfx/jump.wav", { mode: 0 }));
    assert.ok(!existsSync(join(p.dir, md5Of("music/theme.wav"))));
    assert.ok(!ids(audit(p.dir)).includes("audio/long-uncompressed-wav"));

    const again = call("optimizer_fix", { project: p.dir, fix: "audio" });
    assert.equal(again.result.imports_changed, 0);
    assert.equal(again.result.reimport, false);
    assert.deepEqual(again.files_changed, []);
    assert.equal(again.journal, undefined, "nothing to journal");

    call("optimizer_undo", { project: p.dir });
    assert.deepEqual(snap(p.dir), before, "undo restores every byte, the .md5 stamp included");
  } finally {
    p.cleanup();
  }
});

test("fix audio: IMA-ADPCM before 4.3, ping-pong loops skipped there, min_seconds honoured", () => {
  const p = project(
    {
      "a.wav": wav({ seconds: 12 }),
      "a.wav.import": wavImport("a.wav", { mode: 0 }),
      "loop.wav": wav({ seconds: 12, smpl: 1 }),
      "loop.wav.import": wavImport("loop.wav", { mode: 0, loop: 0 }),
      "short.wav": wav({ seconds: 6 }),
      "short.wav.import": wavImport("short.wav", { mode: 0 }),
      "new.wav": wav({ seconds: 12 }),
    },
    { version: "4.2" },
  );
  try {
    const project1 = new Project(p.dir);
    const tx = new Transaction(project1, "audio", { dryRun: true });
    const r = fixAudio(project1, tx, { minSeconds: 5 });
    assert.equal(r.mode, 1);
    assert.equal(r.imports_changed, 2);
    assert.deepEqual(r.files.map((f) => f.file).sort(), ["a.wav", "short.wav"]);
    assert.deepEqual(r.skipped, [{ file: "loop.wav", why: "pingpong loop: IMA-ADPCM loops forward only" }]);
    assert.ok(r.note.includes("cannot seek"));
    assert.ok(r.note.includes("new.wav"), "files without an .import file are named");
    assert.ok(tx.writes.get("a.wav.import").includes("compress/mode=1\n"));
    const r10 = fixAudio(new Project(p.dir), new Transaction(new Project(p.dir), "audio", { dryRun: true }));
    assert.deepEqual(r10.files.map((f) => f.file), ["a.wav"], "the default is 10 seconds");
    assert.equal(fixAudio(project1, new Transaction(project1, "audio"), { minSeconds: 60 }).reimport, false);
  } finally {
    p.cleanup();
  }
});

// ---- audio/players-without-max-distance ----------------------------------------------------------------------

const torch = (extra = "") => `[gd_scene format=3]\n\n[node name="Torch" type="Node3D"]\n\n[node name="Sound" type="AudioStreamPlayer3D" parent="."]\nautoplay = true\n${extra}`;
const placed = (n, child = "") => {
  let s = `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://torch.tscn" id="1_t"]\n\n[node name="Main" type="Node3D"]\n`;
  for (let i = 0; i < n; i++) s += `\n[node name="Torch${i}" parent="." instance=ExtResource("1_t")]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${i * 10}, 0, 0)\n`;
  if (child) for (let i = 0; i < n; i++) s += `\n[node name="Sound" parent="Torch${i}"]\n${child}`;
  return s;
};
const mainSetting = `[application]\n\nconfig/name="Test"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n`;

test("audio/players-without-max-distance: many unbounded 3D players, grouped where they are defined", () => {
  const p = project({ "torch.tscn": torch(), "main.tscn": placed(14) });
  try {
    writeFileSync(join(p.dir, "project.godot"), `config_version=5\n\n${mainSetting}`);
    const f = find(audit(p.dir), "audio/players-without-max-distance");
    assert.ok(f);
    assert.equal(f.scene, "main.tscn");
    assert.equal(f.metric.players, 14);
    assert.equal(f.metric.autoplay, 14);
    assert.deepEqual(f.evidence, [{ file: "torch.tscn", node: "Sound", copies: 14, autoplay: true }]);
  } finally {
    p.cleanup();
  }
});

test("audio/players-without-max-distance: quiet with max_distance (in the scene or as an override), and when few", () => {
  const cases = [
    { "torch.tscn": torch("max_distance = 30.0\n"), "main.tscn": placed(14) },
    { "torch.tscn": torch(), "main.tscn": placed(14, "max_distance = 25.0\n") },
    { "torch.tscn": torch(), "main.tscn": placed(6) },
  ];
  for (const files of cases) {
    const p = project(files);
    try {
      writeFileSync(join(p.dir, "project.godot"), `config_version=5\n\n${mainSetting}`);
      assert.ok(!ids(audit(p.dir)).includes("audio/players-without-max-distance"));
    } finally {
      p.cleanup();
    }
  }
});

// ---- materials --------------------------------------------------------------------------------------------------

const header = (n) => `[gd_scene load_steps=${n} format=3]\n\n`;
/** A main scene of `count` MeshInstance3D nodes with one mesh (type, props) and one material (props). */
function meshScene(count, { mesh = "QuadMesh", meshProps = "", material = "transparency = 1\n", override = false } = {}) {
  let s = header(3) + `[sub_resource type="StandardMaterial3D" id="mat"]\n${material}\n[sub_resource type="${mesh}" id="mesh"]\n${override ? "" : 'material = SubResource("mat")\n'}${meshProps}\n[node name="Main" type="Node3D"]\n`;
  for (let i = 0; i < count; i++) s += `\n[node name="M${i}" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${i * 3}, 0, 0)\nmesh = SubResource("mesh")\n${override ? 'surface_material_override/0 = SubResource("mat")\n' : ""}`;
  return s;
}
const fence = `${header(3)}[sub_resource type="StandardMaterial3D" id="glass"]\ntransparency = 1\nalbedo_color = Color(1, 1, 1, 0.5)\n\n[sub_resource type="QuadMesh" id="quad"]\nmaterial = SubResource("glass")\n\n[node name="Fence" type="MeshInstance3D"]\nmesh = SubResource("quad")\n`;
function fences(n, override = "") {
  let s = header(3) + `[ext_resource type="PackedScene" path="res://fence.tscn" id="1_f"]\n[ext_resource type="Material" path="res://solid.tres" id="2_s"]\n\n[node name="Main" type="Node3D"]\n`;
  for (let i = 0; i < n; i++) s += `\n[node name="Fence${i}" parent="." instance=ExtResource("1_f")]\n${override}`;
  return s;
}

test("materials/alpha-blend-on-many: counts nodes, instanced scenes and MultiMesh instances", () => {
  const grass = `${header(4)}[sub_resource type="StandardMaterial3D" id="grassmat"]\ndistance_fade_mode = 1\nalbedo_texture = ExtResource("x")\n\n[sub_resource type="QuadMesh" id="blade"]\nmaterial = SubResource("grassmat")\n\n[sub_resource type="MultiMesh" id="mm"]\ntransform_format = 1\ninstance_count = 400\nmesh = SubResource("blade")\n\n[node name="Grass" type="MultiMeshInstance3D"]\nmultimesh = SubResource("mm")\n`;
  const p = project({ "main.tscn": meshScene(60), "fence.tscn": fence, "fences.tscn": fences(30), "solid.tres": `[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\n`, "grass.tscn": grass });
  try {
    const f = find(audit(p.dir), "materials/alpha-blend-on-many");
    assert.ok(f);
    assert.equal(f.metric.instances, 60 + 30 + 400);
    assert.equal(f.metric.materials, 3);
    assert.equal(f.severity, "medium");
    const by = Object.fromEntries(f.evidence.map((e) => [e.material, e]));
    assert.equal(by["grass.tscn::grassmat"].instances, 400);
    assert.equal(by["grass.tscn::grassmat"].why, "distance_fade_mode = DISTANCE_FADE_PIXEL_ALPHA");
    assert.equal(by["main.tscn::mat"].instances, 60);
    assert.equal(by["main.tscn::mat"].why, "transparency = TRANSPARENCY_ALPHA");
    assert.equal(by["fence.tscn::glass"].instances, 30);
    assert.equal(by["fence.tscn::glass"].file, "fence.tscn");
    assert.match(f.detail, /TRANSPARENCY_ALPHA_SCISSOR/);
  } finally {
    p.cleanup();
  }
});

test("materials/alpha-blend-on-many: ArrayMesh surface materials and per-surface overrides, one count per instance", () => {
  const surface = (mat) => `{\n"aabb": AABB(0, 0, 0, 1, 1, 0),\n"format": 34359742465,\n"index_count": 6,\n"material": SubResource("${mat}"),\n"primitive": 3,\n"vertex_count": 4\n}`;
  let s = `${header(5)}[sub_resource type="StandardMaterial3D" id="a"]\ntransparency = 1\n\n[sub_resource type="ORMMaterial3D" id="b"]\ntransparency = 1\nalbedo_color = Color(1, 1, 1, 0.3)\n\n[sub_resource type="StandardMaterial3D" id="opaque"]\n\n[sub_resource type="ArrayMesh" id="mesh"]\n_surfaces = [${surface("a")}, ${surface("b")}]\n\n[node name="Main" type="Node3D"]\n`;
  for (let i = 0; i < 70; i++) s += `\n[node name="M${i}" type="MeshInstance3D" parent="."]\nmesh = SubResource("mesh")\n${i < 20 ? 'surface_material_override/0 = SubResource("opaque")\nsurface_material_override/1 = SubResource("opaque")\n' : ""}`;
  const p = project({ "main.tscn": s });
  try {
    const f = find(audit(p.dir), "materials/alpha-blend-on-many");
    assert.equal(f.metric.instances, 50, "20 nodes override both surfaces with an opaque material");
    assert.equal(f.metric.materials, 2);
    assert.deepEqual(f.evidence.map((e) => [e.type, e.instances]).sort(), [["ORMMaterial3D", 50], ["StandardMaterial3D", 50]]);
  } finally {
    p.cleanup();
  }
});

test("materials/alpha-blend-on-many: quiet with alpha scissor or hash, an opaque override, or few instances", () => {
  const solid = `[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\n`;
  const cases = [
    { "main.tscn": meshScene(80, { material: "transparency = 2\nalpha_scissor_threshold = 0.5\n" }) },
    { "main.tscn": meshScene(80, { material: "transparency = 3\n" }) },
    { "main.tscn": meshScene(80, { material: "distance_fade_mode = 2\n" }) },
    { "main.tscn": meshScene(20) },
    // Every placed fence overrides the glass with an opaque material in the parent scene.
    { "fence.tscn": fence, "fences.tscn": fences(80, 'material_override = ExtResource("2_s")\n'), "solid.tres": solid },
  ];
  for (const files of cases) {
    const p = project(files);
    try {
      assert.ok(!ids(audit(p.dir)).includes("materials/alpha-blend-on-many"), Object.keys(files).join());
    } finally {
      p.cleanup();
    }
  }
});

test("materials/duplicate-materials: identical materials saved apart, refs compared by what they point at", () => {
  const files = {};
  for (let i = 0; i < 10; i++) {
    files[`props/p${i}.tscn`] = `${header(4)}[ext_resource type="Texture2D" path="res://tex/red.png" id="${i}_tex"]\n\n[sub_resource type="StandardMaterial3D" id="StandardMaterial3D_${i}"]\nresource_name = "Red ${i}"\nalbedo_color = Color(1, 0, 0, 1)\nalbedo_texture = ExtResource("${i}_tex")\n\n[sub_resource type="BoxMesh" id="box"]\nmaterial = SubResource("StandardMaterial3D_${i}")\n\n[node name="Prop" type="MeshInstance3D"]\nmesh = SubResource("box")\n`;
  }
  // Same colour but another texture: not a copy.
  files["props/blue.tscn"] = files["props/p0.tscn"].replace("tex/red.png", "tex/blue.png");
  const p = project(files);
  try {
    const f = find(audit(p.dir), "materials/duplicate-materials");
    assert.ok(f);
    assert.deepEqual(f.metric, { copies: 10, groups: 1, redundant: 9 });
    assert.equal(f.evidence[0].copies, 10);
    assert.equal(f.evidence[0].type, "StandardMaterial3D");
    assert.equal(f.evidence[0].at.length, 6);
    assert.ok(f.evidence[0].properties.includes("albedo_texture=Ext(tex/red.png)"));
  } finally {
    p.cleanup();
  }
});

test("materials/duplicate-materials: quiet when shared, when different, and for .tres copies nothing loads", () => {
  const shared = { "red.tres": `[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\nalbedo_color = Color(1, 0, 0, 1)\n` };
  const different = {};
  const unused = {};
  const usedTres = { "main.tscn": `${header(1)}[node name="Main" type="Node3D"]\n` };
  let refs = "";
  for (let i = 0; i < 12; i++) {
    shared[`p${i}.tscn`] = `${header(3)}[ext_resource type="Material" path="res://red.tres" id="1_m"]\n\n[sub_resource type="BoxMesh" id="box"]\nmaterial = ExtResource("1_m")\n\n[node name="Prop" type="MeshInstance3D"]\nmesh = SubResource("box")\n`;
    different[`p${i}.tscn`] = `${header(3)}[sub_resource type="StandardMaterial3D" id="m"]\nalbedo_color = Color(${i / 12}, 0, 0, 1)\n\n[node name="Prop" type="Node3D"]\n`;
    unused[`mats/m${i}.tres`] = `[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\nresource_name = "m${i}"\nmetallic = 1.0\n`;
    usedTres[`mats/m${i}.tres`] = unused[`mats/m${i}.tres`];
    refs += `[ext_resource type="Material" path="res://mats/m${i}.tres" id="${i}_m"]\n`;
  }
  usedTres["main.tscn"] = `${header(13)}${refs}\n[node name="Main" type="Node3D"]\n`;
  for (const files of [shared, different, unused]) {
    const p = project(files);
    try {
      assert.ok(!ids(audit(p.dir)).includes("materials/duplicate-materials"));
    } finally {
      p.cleanup();
    }
  }
  const p = project(usedTres);
  try {
    assert.deepEqual(find(audit(p.dir), "materials/duplicate-materials").metric, { copies: 12, groups: 1, redundant: 11 });
  } finally {
    p.cleanup();
  }
});

test("materials/double-sided-many: opaque closed meshes drawn double-sided; quiet for cards, cutouts and culled faces", () => {
  const p = project({ "main.tscn": meshScene(30, { mesh: "BoxMesh", material: "cull_mode = 2\n", override: true }) });
  try {
    const f = find(audit(p.dir), "materials/double-sided-many");
    assert.ok(f);
    assert.equal(f.metric.instances, 30);
    assert.deepEqual(f.evidence[0].meshes, ["BoxMesh"]);
    assert.equal(f.severity, "low");
  } finally {
    p.cleanup();
  }
  const cases = [
    meshScene(30, { mesh: "QuadMesh", material: "cull_mode = 2\n" }),
    meshScene(30, { mesh: "SphereMesh", material: "transparency = 2\ncull_mode = 2\n" }),
    meshScene(30, { mesh: "SphereMesh", meshProps: "is_hemisphere = true\n", material: "cull_mode = 2\n" }),
    meshScene(30, { mesh: "CylinderMesh", meshProps: "cap_top = false\n", material: "cull_mode = 2\n" }),
    meshScene(30, { mesh: "BoxMesh", material: "cull_mode = 0\n" }),
    meshScene(10, { mesh: "BoxMesh", material: "cull_mode = 2\n" }),
  ];
  for (const scene of cases) {
    const q = project({ "main.tscn": scene });
    try {
      assert.ok(!ids(audit(q.dir)).includes("materials/double-sided-many"), scene.slice(0, 200));
    } finally {
      q.cleanup();
    }
  }
});

// ---- the demo world and explain ---------------------------------------------------------------------------------

test("audio and material rules are quiet on the demo world; explain topics cover every finding id", () => {
  const d = demo({ trees: 60, rocks: 40, houses: 8, lamps: 6, fences: 30, extent: 300 });
  try {
    const r = audit(d.dir);
    assert.deepEqual(ids(r).filter((id) => id.startsWith("audio/") || id.startsWith("materials/")), []);
  } finally {
    d.cleanup();
  }
  for (const id of ["audio/long-uncompressed-wav", "audio/players-without-max-distance"]) assert.equal(call("optimizer_explain", { topic: id }).title, AUDIO.audio.title);
  for (const id of ["materials/alpha-blend-on-many", "materials/duplicate-materials", "materials/double-sided-many"]) assert.equal(call("optimizer_explain", { topic: id }).title, MATERIALS.materials.title);
});
