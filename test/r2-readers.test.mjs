// The file readers (glTF, image headers, GDScript, Variant text) and the texture rules: each fix is tested both ways,
// on the file that tripped the reader and on the one it already read right.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { Project } from "../src/project.mjs";
import { readModel, imageUriPath } from "../src/godot/glb.mjs";
import { imageInfoFromBuffer, vramBytes } from "../src/godot/image.mjs";
import { scanScript, loopBound } from "../src/godot/gdscript.mjs";
import { parseVariant, writeVariant, num } from "../src/godot/variant.mjs";
import { analyzeTextures, textureInventory } from "../src/analyze/textures.mjs";
import { analyzeScripts } from "../src/analyze/scripts.mjs";
import { encodePng } from "../src/png.mjs";
import { findGodot } from "../src/bench.mjs";
import { spawnSync } from "node:child_process";
import { call, read, snapshot } from "./helpers.mjs";

let godot = null;
if (process.env.GO_TEST_GODOT) {
  try {
    godot = findGodot();
  } catch {
    godot = null;
  }
}
const skipGodot = godot ? false : "set GO_TEST_GODOT=1 and GODOT to run";

// ---- fixtures ---------------------------------------------------------------------------------------------------

/** A project in a temp dir: `files` maps paths to text or bytes; `settings` are extra project.godot lines. */
function project(files = {}, { renderer = "Forward Plus", settings = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-r2-"));
  const rendering = renderer === "Compatibility" ? ['renderer/rendering_method="gl_compatibility"'] : [];
  const rest = [...rendering, ...settings];
  writeFileSync(join(dir, "project.godot"), `config_version=5\n\n[application]\n\nconfig/name="T"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.7", "${renderer}")\n${rest.length ? `\n[rendering]\n\n${rest.join("\n")}\n` : ""}`);
  for (const [f, body] of Object.entries(files)) put(dir, f, body);
  return { dir, project: () => new Project(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const put = (dir, f, body) => {
  mkdirSync(dirname(join(dir, f)), { recursive: true });
  writeFileSync(join(dir, f), body);
};

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** A PNG of any color type: header chunks, then one IDAT (its pixels are never read by the header reader). */
function pngOf(width, height, colorType, { before = [], pixels = true } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const idat = pixels ? deflateSync(Buffer.alloc((width * bpp + 1) * height)) : deflateSync(Buffer.alloc(0));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), ...before.map(([t, d]) => chunk(t, d)), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}
const rgb = (w, h) => encodePng(w, h, Buffer.alloc(w * h * 4, 120), { alpha: false });

/** A DDS header (and DX10 extension) as texture_loader_dds.cpp reads it. */
function dds({ width, height, pf, fourcc = "", bits = 0, masks = [0, 0, 0, 0], caps2 = 0, mips = 0, depth = 0, dxgi, dimension = 3, array = 1 }) {
  const b = Buffer.alloc(dxgi === undefined ? 128 : 148);
  b.write("DDS ", 0, "latin1");
  b.writeUInt32LE(124, 4);
  b.writeUInt32LE(0x1007 | (mips > 1 ? 0x20000 : 0), 8);
  b.writeUInt32LE(height, 12);
  b.writeUInt32LE(width, 16);
  b.writeUInt32LE(depth, 24);
  b.writeUInt32LE(mips, 28);
  b.writeUInt32LE(32, 76);
  b.writeUInt32LE(pf, 80);
  if (fourcc) b.write(fourcc, 84, "latin1");
  b.writeUInt32LE(bits, 88);
  masks.forEach((m, i) => b.writeUInt32LE(m >>> 0, 92 + i * 4));
  b.writeUInt32LE(0x1000, 108);
  b.writeUInt32LE(caps2, 112);
  if (dxgi !== undefined) {
    b.writeUInt32LE(dxgi, 128);
    b.writeUInt32LE(dimension, 132);
    b.writeUInt32LE(array, 140);
  }
  return b;
}
const RGBA8_DDS = { pf: 0x41, bits: 32, masks: [0xff, 0xff00, 0xff0000, 0xff000000] };

const textureImport = ({ mode = 0, mipmaps = false, limit = 0, highQuality = false } = {}) => `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\ncompress/mode=${mode}\ncompress/high_quality=${highQuality}\nmipmaps/generate=${mipmaps}\nprocess/size_limit=${limit}\ndetect_3d/compress_to=1\n`;
const material3d = (...tex) => `[gd_resource type="StandardMaterial3D" format=3]\n\n${tex.map((t, i) => `[ext_resource type="Texture2D" path="res://${t}" id="${i + 1}"]\n`).join("")}\n[resource]\n${tex.map((_, i) => `${i ? "normal" : "albedo"}_texture = ExtResource("${i + 1}")\n`).join("")}`;
const scene3d = '[gd_scene format=3]\n\n[sub_resource type="BoxMesh" id="m"]\n\n[node name="Main" type="Node3D"]\n\n[node name="Box" type="MeshInstance3D" parent="."]\nmesh = SubResource("m")\n';
const gltf = (images, extra = {}) => JSON.stringify({ asset: { version: "2.0" }, images, ...extra });
const ids = (findings) => findings.map((f) => f.id);
const find = (findings, id) => findings.find((f) => f.id === id);
const audit = (dir) => call("optimizer_audit", { project: dir, detail: "full" });
const inv = (p) => new Map(textureInventory(p.project()).map((t) => [t.path, t]));

// ---- glTF images: the uri, never the name (#0, #1) ------------------------------------------------------------------

test("gltf: an image whose name has a % does not crash the audit; its uri makes the texture count as 3D", () => {
  const p = project({ "main.tscn": scene3d, "models/tree.gltf": gltf([{ mimeType: "image/png", name: "Bark 100%", uri: "bark.png" }]), "models/bark.png": rgb(256, 256), "models/bark.png.import": textureImport() });
  try {
    let r;
    assert.doesNotThrow(() => (r = analyzeTextures(p.project())));
    assert.equal(inv(p).get("models/bark.png").in3d, true);
    assert.ok(ids(r.findings).includes("textures/uncompressed-3d"));
    assert.ok(audit(p.dir).findings.some((f) => f.id === "textures/uncompressed-3d"), "the audit finishes");
  } finally {
    p.cleanup();
  }
});

test("gltf: Blender's image names, ../ uris and percent-encoding resolve to the file Godot loads; nameless ones still do", () => {
  const p = project({
    "main.tscn": scene3d,
    "models/a.gltf": gltf([{ name: "bark", uri: "bark.png" }]),
    "models/b.gltf": gltf([{ uri: "../textures/rock.png" }]),
    "models/c.gltf": gltf([{ uri: "moss%20100%25.png" }, { uri: "lone 50%.png" }]),
    "models/d.gltf": gltf([{ uri: "leaf.png" }]),
    "models/e.gltf": gltf([{ uri: "../../outside.png" }, { uri: "data:image/png;base64,AAAA" }]),
    "models/bark.png": rgb(256, 256),
    "textures/rock.png": rgb(256, 256),
    "models/moss 100%.png": rgb(256, 256),
    "models/lone 50%.png": rgb(256, 256),
    "models/leaf.png": rgb(256, 256),
    "models/unused.png": rgb(256, 256),
  });
  try {
    const t = inv(p);
    for (const f of ["models/bark.png", "textures/rock.png", "models/moss 100%.png", "models/lone 50%.png", "models/leaf.png"]) assert.equal(t.get(f).in3d, true, f);
    assert.equal(t.get("models/unused.png").in3d, false, "an image no model points at");
    // String::uri_file_decode: upper-case hex only, a lone % kept, a % with one hex digit dropped.
    assert.equal(imageUriPath("models", "a%2Fb.png"), "models/a/b.png");
    assert.equal(imageUriPath("models", "a%2fb.png"), "models/a2fb.png");
    assert.equal(imageUriPath("", "100%.png"), "100%.png");
    assert.equal(imageUriPath("m", "../x.png"), "x.png");
    assert.equal(imageUriPath("m", "../../x.png"), null);
    assert.equal(imageUriPath("m", "https://example.com/x.png"), null);
    assert.equal(imageUriPath("m", "data:image/png;base64,AAAA"), null);
    // readModel gives the uri apart from the name, and reads the size of the file the uri names.
    const m = readModel(join(p.dir, "models/a.gltf"));
    assert.equal(m.images[0].name, "bark");
    assert.equal(m.images[0].uri, "bark.png");
    assert.equal(m.images[0].width, 256);
    assert.equal(readModel(join(p.dir, "models/c.gltf")).images[0].width, 256, "a percent-encoded uri is decoded");
  } finally {
    p.cleanup();
  }
});

// ---- readModel follows edits in a long-running server (#2) ---------------------------------------------------------

test("readModel: a model or image edited after the first read is read again", () => {
  const model = (count) => gltf([{ uri: "bark.png" }], { scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ count, type: "VEC3", componentType: 5126, min: [0, 0, 0], max: [1, 1, 1] }] });
  const p = project({ "main.tscn": scene3d, "models/tree.gltf": model(3), "models/bark.png": rgb(64, 64) });
  const file = join(p.dir, "models/tree.gltf");
  try {
    assert.equal(readModel(file).triangles, 1);
    assert.equal(readModel(file), readModel(file), "unchanged: the cached result");
    // Same length, so only the time stamp tells.
    writeFileSync(file, model(6));
    utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    assert.equal(readModel(file).triangles, 2);
    writeFileSync(file, model(30000));
    assert.equal(readModel(file).triangles, 10000);
    // An image next to the model changes without the model changing.
    assert.equal(readModel(file).images[0].width, 64);
    writeFileSync(join(p.dir, "models/bark.png"), rgb(128, 128));
    assert.equal(readModel(file).images[0].width, 128);
    // Through the tool, twice in one process: the image left the model.
    const used = () => call("optimizer_textures", { project: p.dir, limit: 10 }).largest.find((t) => t.file === "models/bark.png").used_in_3d;
    assert.equal(used(), true);
    writeFileSync(file, gltf([]));
    utimesSync(file, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
    assert.equal(used(), false);
  } finally {
    p.cleanup();
  }
});

// ---- image headers ---------------------------------------------------------------------------------------------------

test("png: color type and tRNS give alpha and channels as Godot loads them (#3)", () => {
  const opaque = imageInfoFromBuffer(rgb(1024, 1024));
  assert.equal(opaque.alpha, false);
  assert.equal(opaque.channels, 3);
  // BC1, 4 bits per pixel, with mipmaps.
  assert.equal(vramBytes(opaque, { compressed: true, mipmaps: true }), 699051);
  assert.equal(vramBytes(opaque, { compressed: true, mipmaps: true, highQuality: true }), 1398101, "BPTC is 8 bits");
  assert.equal(imageInfoFromBuffer(encodePng(4, 4, Buffer.alloc(64))).alpha, true, "RGBA stays alpha");
  const gray = imageInfoFromBuffer(pngOf(300, 200, 0));
  assert.deepEqual([gray.alpha, gray.channels], [false, 1]);
  assert.equal(vramBytes(gray, { compressed: false, mipmaps: false }), 240000, "lossless WebP loads gray as RGB8");
  assert.equal(vramBytes(gray, { compressed: false, mipmaps: false, keepFormat: true }), 60000, "L8 kept: 1 byte per pixel");
  assert.equal(vramBytes(imageInfoFromBuffer(pngOf(300, 200, 4)), { compressed: false, mipmaps: false, keepFormat: true }), 120000, "LA8");
  const trns = [["tRNS", Buffer.from([0, 0, 0, 0, 0, 0])]];
  assert.deepEqual(((i) => [i.alpha, i.channels])(imageInfoFromBuffer(pngOf(8, 8, 2, { before: trns }))), [true, 4]);
  assert.deepEqual(((i) => [i.alpha, i.channels])(imageInfoFromBuffer(pngOf(8, 8, 0, { before: [["tRNS", Buffer.from([0, 0])]] }))), [true, 2]);
  const plte = ["PLTE", Buffer.alloc(9)];
  assert.deepEqual(((i) => [i.alpha, i.channels])(imageInfoFromBuffer(pngOf(8, 8, 3, { before: [plte] }))), [false, 3]);
  assert.deepEqual(((i) => [i.alpha, i.channels])(imageInfoFromBuffer(pngOf(8, 8, 3, { before: [plte, ["tRNS", Buffer.from([0])]] }))), [true, 4]);
  // A header cut before IDAT (a large iCCP chunk past the bytes read): alpha unknown, counted at 8 bits compressed.
  const cut = pngOf(512, 512, 2, { before: [["iCCP", Buffer.alloc(9000)]] }).subarray(0, 4096);
  const unknown = imageInfoFromBuffer(cut);
  assert.equal(unknown.width, 512);
  assert.equal(unknown.alpha, undefined);
  assert.equal(vramBytes(unknown, { compressed: true, mipmaps: false }), 512 * 512);
  // From a file, the reader reads on until IDAT.
  const p = project({ "profiled.png": pngOf(512, 512, 2, { before: [["iCCP", Buffer.alloc(9000)]] }) });
  try {
    const t = textureInventory(p.project()).find((x) => x.path === "profiled.png");
    assert.equal(t.alpha, false);
  } finally {
    p.cleanup();
  }
});

test("textures: opaque PNGs count as BC1 after the fix; gray ones keep 1 byte where the import keeps L8 (#3)", () => {
  const files = { "main.tscn": scene3d, "rock.tres": material3d("rgb.png", "gray.png"), "rgb.png": rgb(1024, 1024), "rgb.png.import": textureImport(), "gray.png": pngOf(1024, 1024, 0), "gray.png.import": textureImport(), "vram.png": pngOf(1024, 1024, 0), "vram.png.import": textureImport({ mode: 3 }), "hq.png": rgb(1024, 1024), "hq.png.import": textureImport({ mode: 2, highQuality: true, mipmaps: true }) };
  const webp = project(files);
  const png = project(files, { settings: ["textures/lossless_compression/force_png=true"] });
  try {
    const t = inv(webp);
    assert.equal(t.get("rgb.png").vram, 1024 * 1024 * 4);
    assert.equal(t.get("rgb.png").vramIfFixed, 699051, "BC1 with mipmaps");
    assert.equal(t.get("gray.png").vram, 1024 * 1024, "lossless keeps L8 (Godot 4.7.2 loads it as L8)");
    assert.equal(t.get("vram.png").vram, 1024 * 1024, "VRAM Uncompressed keeps L8");
    assert.equal(t.get("hq.png").vram, 1398101, "compress/high_quality is BPTC: 8 bits");
    assert.equal(inv(png).get("gray.png").vram, 1024 * 1024, "force_png keeps L8");
    const f = find(analyzeTextures(webp.project()).findings, "textures/uncompressed-3d");
    assert.equal(f.evidence.find((e) => e.file === "rgb.png").after_mb, 0.7);
  } finally {
    webp.cleanup();
    png.cleanup();
  }
});

test("dds: the pixel format decides compressed or not, bits per pixel, mipmaps and layers (#9)", () => {
  const plain = imageInfoFromBuffer(dds({ width: 300, height: 200, ...RGBA8_DDS }));
  assert.equal(plain.compressed, false);
  assert.equal(plain.alpha, true);
  assert.equal(vramBytes(plain, { compressed: plain.compressed, mipmaps: false }), 240000);
  const dxt1 = imageInfoFromBuffer(dds({ width: 300, height: 200, pf: 0x4, fourcc: "DXT1" }));
  assert.equal(dxt1.compressed, true);
  assert.equal(vramBytes(dxt1, { compressed: true, mipmaps: false }), 30000);
  assert.equal(vramBytes(imageInfoFromBuffer(dds({ width: 300, height: 200, pf: 0x4, fourcc: "DXT5" })), { compressed: true, mipmaps: false }), 60000);
  const bc7 = imageInfoFromBuffer(dds({ width: 300, height: 200, pf: 0x4, fourcc: "DX10", dxgi: 98 }));
  assert.equal(bc7.compressed, true);
  assert.equal(vramBytes(bc7, { compressed: true, mipmaps: false }), 60000);
  const rgba8dx10 = imageInfoFromBuffer(dds({ width: 300, height: 200, pf: 0x4, fourcc: "DX10", dxgi: 28 }));
  assert.equal(rgba8dx10.compressed, false);
  assert.equal(vramBytes(rgba8dx10, { compressed: false, mipmaps: false }), 240000);
  // 24-bit RGB is widened to RGBA8 on upload; 16-bit 565 stays 2 bytes; luminance is 1.
  assert.equal(vramBytes(imageInfoFromBuffer(dds({ width: 100, height: 100, pf: 0x40, bits: 24, masks: [0xff0000, 0xff00, 0xff, 0] })), { mipmaps: false }), 40000);
  assert.equal(vramBytes(imageInfoFromBuffer(dds({ width: 100, height: 100, pf: 0x40, bits: 16, masks: [0xf800, 0x7e0, 0x1f, 0] })), { mipmaps: false }), 20000);
  assert.equal(vramBytes(imageInfoFromBuffer(dds({ width: 100, height: 100, pf: 0x20000, bits: 8, masks: [0xff, 0, 0, 0] })), { mipmaps: false }), 10000);
  const cube = imageInfoFromBuffer(dds({ width: 64, height: 64, pf: 0x4, fourcc: "DXT1", caps2: 0xfe00, mips: 7 }));
  assert.equal(cube.layers, 6);
  assert.equal(cube.mipmaps, true);
  assert.equal(vramBytes(cube, { compressed: true, mipmaps: false }), 64 * 64 * 6 / 2);
});

test("textures: an uncompressed DDS on a 3D material is reported, with advice and no textures fix; a BC one is quiet (#9)", () => {
  const p = project({ "main.tscn": scene3d, "rock.tres": material3d("rock.dds"), "rock.dds": dds({ width: 512, height: 512, ...RGBA8_DDS }), "moss.tres": material3d("moss.dds"), "moss.dds": dds({ width: 512, height: 512, pf: 0x4, fourcc: "DXT1", mips: 10 }) });
  try {
    const t = inv(p);
    assert.equal(t.get("rock.dds").vram, 512 * 512 * 4);
    assert.equal(t.get("moss.dds").compressed, true);
    assert.equal(t.get("moss.dds").mipmaps, true, "a DDS brings its own mipmaps");
    const r = analyzeTextures(p.project());
    const f = find(r.findings, "textures/uncompressed-3d");
    assert.deepEqual(f.evidence.map((e) => e.file), ["rock.dds"]);
    assert.equal(f.fix, null, "the textures fix edits .import files: a DDS has none");
    assert.match(f.detail, /DDS/);
    assert.ok(!ids(r.findings).includes("textures/not-imported"), "a DDS is never imported: not a project waiting for its import");
    assert.ok(!ids(r.findings).includes("textures/no-mipmaps-3d"));
  } finally {
    p.cleanup();
  }
});

test("jpeg: 0xFF fill bytes before a marker; a gray JPEG has one channel (#10)", () => {
  const sof = (comps) => Buffer.from([0xff, 0xc0, 0x00, 8 + comps * 3, 8, 0x00, 200, 0x01, 0x2c, comps, ...Array(comps * 3).fill(1), 0, 0, 0, 0]);
  const plain = Buffer.concat([Buffer.from([0xff, 0xd8]), sof(3)]);
  const filled = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff]), sof(3)]);
  assert.deepEqual(imageInfoFromBuffer(plain), { format: "jpg", width: 300, height: 200, alpha: false, channels: 3 });
  assert.deepEqual(imageInfoFromBuffer(filled), { format: "jpg", width: 300, height: 200, alpha: false, channels: 3 });
  assert.equal(imageInfoFromBuffer(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), sof(1)])).channels, 1);
});

// ---- Variant text ----------------------------------------------------------------------------------------------------

test("variant: inf_neg reads as -INF and -INF is written as inf_neg, which every Godot 4 parses (#11)", () => {
  assert.equal(parseVariant("inf_neg"), -Infinity);
  assert.equal(parseVariant("Vector3(1, inf_neg, 0)").args[1], -Infinity);
  assert.equal(parseVariant("-inf"), -Infinity, "4.5 and later write -inf in format 4");
  assert.equal(parseVariant("inf"), Infinity);
  assert.equal(num(-Infinity), "inf_neg");
  assert.equal(num(Infinity), "inf");
  assert.equal(writeVariant([-Infinity, 1.5]), "[inf_neg, 1.5]");
});

// ---- GDScript structure ----------------------------------------------------------------------------------------------

/** Script findings by id for these scripts (path → source). */
function scripts(files) {
  const p = project(files);
  try {
    return new Map(analyzeScripts(p.project()).findings.map((f) => [f.id, f]));
  } finally {
    p.cleanup();
  }
}
const gd = (...lines) => lines.join("\n") + "\n";
const lines = (f) => f.evidence.map((e) => `${e.file}:${e.line}`).sort();

test("gdscript: a signature over several lines, a backslash and a multi-line string do not end the function (#4)", () => {
  const sig = gd("extends Node", "", "func _physics_process(", "\tdelta: float,", ") -> void:", '\tvar target = get_node("Target")', '\tvar tex = load("res://icon.png")');
  const scan = scanScript(sig);
  assert.deepEqual(scan.funcs.map((f) => f.name), ["_physics_process"]);
  assert.deepEqual(scan.funcs[0].lines.map((l) => l.n), [6, 7], "the signature is not the body");
  const r = scripts({
    "sig.gd": sig,
    "cont.gd": gd("extends Node", "", "func _process(delta):", "\tvar total = delta + \\", "1.0", '\tvar x = get_node("A")'),
    "text.gd": gd("extends Node", "", "func _process(delta):", '\tvar s = """', "text", '""".strip_edges()', '\tvar n = get_node("B")'),
    "call.gd": gd("extends Node3D", "", "func _ready():", "\tfor i in 500:", "\t\tvar m = make(", "\t1)", "\t\tadd_child(MeshInstance3D.new())", "", "func make(n):", "\treturn n"),
  });
  assert.deepEqual(lines(r.get("script/lookup-every-frame")), ["cont.gd:6", "sig.gd:6", "text.gd:7"]);
  assert.deepEqual(lines(r.get("script/load-in-frame")), ["sig.gd:7"]);
  assert.deepEqual(lines(r.get("script/mesh-node-per-object")), ["call.gd:7"], "a closing bracket back at the loop's column stays in the loop");
  // The same code on one line was already read right, and still is.
  const one = scripts({ "one.gd": gd("extends Node", "", "func _physics_process(delta: float) -> void:", '\tvar target = get_node("Target")') });
  assert.deepEqual(lines(one.get("script/lookup-every-frame")), ["one.gd:4"]);
});

test("gdscript: `for i in 4:` and range(2, 6) are small loops like range(4); 500 is not (#5)", () => {
  assert.equal(loopBound("for i in 4:"), 4);
  assert.equal(loopBound("for i: int in range(2, 6):"), 4);
  assert.equal(loopBound("for i in range(0, 10, 2):"), 5);
  assert.equal(loopBound("for e in enemies:"), Infinity);
  const body = (header) => gd("extends Node3D", "", "func _ready():", `\t${header}`, "\t\tvar wheel := MeshInstance3D.new()", "\t\tadd_child(wheel)");
  const r = scripts({ "int4.gd": body("for i in 4:"), "range4.gd": body("for i in range(4):"), "range26.gd": body("for i in range(2, 6):"), "many.gd": body("for i in 500:") });
  assert.deepEqual(lines(r.get("script/mesh-node-per-object")), ["many.gd:5"]);
});

test("gdscript: a body on the header's line belongs to the function or the loop, once (#6)", () => {
  const r = scripts({
    "oneliner.gd": gd("extends Node3D", "", 'func _process(delta): get_node("Target").rotate_y(delta)'),
    "oneloop.gd": gd("extends Node3D", "", "func _ready():", "\tfor i in 500: add_child(MeshInstance3D.new())"),
    "normal.gd": gd("extends Node3D", "", "func _process(delta):", '\tget_node("Target").rotate_y(delta)'),
    "blockloop.gd": gd("extends Node3D", "", "func _ready():", "\tfor i in 500:", "\t\tadd_child(MeshInstance3D.new())"),
    "small.gd": gd("extends Node3D", "", "func _ready():", "\tfor i in 4: add_child(MeshInstance3D.new())"),
  });
  assert.deepEqual(lines(r.get("script/lookup-every-frame")), ["normal.gd:4", "oneliner.gd:3"]);
  assert.deepEqual(lines(r.get("script/mesh-node-per-object")), ["blockloop.gd:5", "oneloop.gd:4"]);
  const scan = scanScript(gd("func _ready():", "\tfor i in 500: add_child(MeshInstance3D.new())", "\tprint(1)"));
  const fn = scan.funcs[0];
  assert.deepEqual(fn.lines.map((l) => [l.n, l.loopDepth, l.code.trim()]), [[2, 0, "for i in 500:"], [2, 1, "add_child(MeshInstance3D.new())"], [3, 0, "print(1)"]]);
  assert.match(scan.lines[1].code, /MeshInstance3D/, "the file's own lines keep their whole code");
});

test("gdscript: a named lambda inside a call is not a function; class methods still are (#7)", () => {
  const src = gd("extends Node", "", "func _process(delta):", "\tvar t = create_tween()", "\tt.tween_callback(", "\t\tfunc done():", "\t\t\tpass", "\t)", '\tfor e in get_tree().get_nodes_in_group("enemies"):', '\t\tvar m = load("res://x.tres")', "", "class Inner:", "\tfunc helper():", "\t\tpass");
  const scan = scanScript(src);
  assert.deepEqual(scan.funcs.map((f) => f.name), ["_process", "helper"]);
  const r = scripts({ "lambda.gd": src });
  assert.deepEqual(lines(r.get("script/lookup-every-frame")), ["lambda.gd:9"]);
  assert.deepEqual(lines(r.get("script/load-in-frame")), ["lambda.gd:10"]);
  // A lambda body spread over lines inside the call still counts its loop.
  const inner = scripts({ "inner.gd": gd("extends Node3D", "", "func _ready():", "\tget_tree().create_timer(1).timeout.connect(func():", "\t\tfor i in 500:", "\t\t\tadd_child(MeshInstance3D.new())", "\t)") });
  assert.deepEqual(lines(inner.get("script/mesh-node-per-object")), ["inner.gd:6"]);
});

// ---- which textures are 3D (#13) -------------------------------------------------------------------------------------

const header2d = (ext, sub = "") => `[gd_scene format=3]\n\n${ext}${sub}[node name="Main" type="Node2D"]\n\n`;
const sprite = (name, tex, extra = "") => `[node name="${name}" type="Sprite2D" parent="."]\ntexture = ExtResource("${tex}")\n${extra}\n`;
const art2d = { "art/player.png": rgb(256, 256), "art/player.png.import": textureImport(), "art/background.png": rgb(512, 512), "art/background.png.import": textureImport() };

test("textures: a 2D game's sprites are not 3D textures, whatever shader, material or node name they have", () => {
  const ext = '[ext_resource type="Texture2D" path="res://art/player.png" id="1"]\n[ext_resource type="Texture2D" path="res://art/background.png" id="2"]\n';
  const cases = {
    external_shader: { "main.tscn": header2d(ext + '[ext_resource type="Shader" path="res://art/flash.gdshader" id="3"]\n\n', '[sub_resource type="ShaderMaterial" id="flash"]\nshader = ExtResource("3")\nshader_parameter/tint = ExtResource("1")\n\n') + sprite("Player", "1", 'material = SubResource("flash")') + sprite("Back", "2"), "art/flash.gdshader": "// a hit flash\nshader_type canvas_item;\nuniform sampler2D tint;\nvoid fragment() {}\n" },
    embedded_shader: { "main.tscn": header2d(ext + "\n", '[sub_resource type="Shader" id="code"]\ncode = "shader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR.r = 1.0;\n}\n"\n\n[sub_resource type="ShaderMaterial" id="flash"]\nshader = SubResource("code")\n\n') + sprite("Player", "1", 'material = SubResource("flash")') + sprite("Back", "2") },
    visual_shader: { "main.tscn": header2d(ext + '[ext_resource type="VisualShader" path="res://art/flash.tres" id="3"]\n\n', '[sub_resource type="ShaderMaterial" id="flash"]\nshader = ExtResource("3")\n\n') + sprite("Player", "1", 'material = SubResource("flash")') + sprite("Back", "2"), "art/flash.tres": '[gd_resource type="VisualShader" format=3]\n\n[resource]\nmode = 1\nflags/light_only = false\n' },
    terrain_name: { "main.tscn": header2d(ext + "\n") + sprite("Terrain", "2") + sprite("Player", "1") },
    canvas_material: { "main.tscn": header2d(ext + "\n", '[sub_resource type="CanvasItemMaterial" id="add"]\nblend_mode = 1\n\n') + sprite("Player", "1", 'material = SubResource("add")') + sprite("Back", "2") },
  };
  for (const [name, files] of Object.entries(cases)) {
    const p = project({ ...art2d, ...files }, { renderer: "Compatibility" });
    try {
      const r = analyzeTextures(p.project());
      assert.ok(!ids(r.findings).some((id) => id === "textures/uncompressed-3d" || id === "textures/no-mipmaps-3d"), `${name}: ${ids(r.findings)}`);
      assert.ok(r.inventory.every((t) => !t.in3d), name);
      const before = snapshot(p.dir);
      const fx = call("optimizer_fix", { project: p.dir, fix: "textures", dry_run: true });
      assert.equal(fx.result.textures, 0, `${name}: the textures fix leaves 2D art alone`);
      assert.deepEqual(snapshot(p.dir), before);
    } finally {
      p.cleanup();
    }
  }
});

test("textures: 3D use through spatial shaders, Sprite3D, Decal, instanced scenes and .tres frames is still seen", () => {
  const tex = (n) => ({ [`t/${n}.png`]: rgb(256, 256), [`t/${n}.png.import`]: textureImport() });
  const files = {
    ...tex("spatial"), ...tex("embedded"), ...tex("visual"), ...tex("sprite"), ...tex("decal"), ...tex("unknown"), ...tex("frames"), ...tex("instanced"), ...tex("ui"), ...tex("atlas2d"), ...tex("sky"), ...tex("splat"), ...tex("crosshair"),
    "t/terrain.tres": '[gd_resource type="Resource" script_class="TextureSet" format=3]\n\n[ext_resource type="Script" path="res://t/texture_set.gd" id="1"]\n[ext_resource type="Texture2D" path="res://t/splat.png" id="2"]\n\n[resource]\nscript = ExtResource("1")\ntextures = [ExtResource("2")]\n',
    "t/water.gdshader": "shader_type spatial;\nuniform sampler2D albedo;\nvoid fragment() {}\n",
    "t/visual.tres": '[gd_resource type="VisualShader" format=3]\n\n[resource]\nflags/unshaded = true\n',
    "t/frames.tres": '[gd_resource type="SpriteFrames" format=3]\n\n[ext_resource type="Texture2D" path="res://t/frames.png" id="1"]\n\n[resource]\nanimations = [{\n"frames": [{\n"duration": 1.0,\n"texture": ExtResource("1")\n}],\n"loop": true,\n"name": &"default",\n"speed": 5.0\n}]\n',
    "t/atlas2d.tres": '[gd_resource type="AtlasTexture" format=3]\n\n[ext_resource type="Texture2D" path="res://t/atlas2d.png" id="1"]\n\n[resource]\natlas = ExtResource("1")\nregion = Rect2(0, 0, 16, 16)\n',
    "pickup.tscn": '[gd_scene format=3]\n\n[node name="Pickup" type="Sprite3D"]\n',
    "hud.tscn": '[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="res://t/ui.png" id="1"]\n[ext_resource type="Texture2D" path="res://t/atlas2d.tres" id="2"]\n\n[node name="Hud" type="Control"]\n\n[node name="Icon" type="TextureRect" parent="."]\ntexture = ExtResource("1")\n\n[node name="Coin" type="Sprite2D" parent="."]\ntexture = ExtResource("2")\n',
    "main.tscn":
      '[gd_scene format=3]\n\n' +
      '[ext_resource type="Texture2D" path="res://t/spatial.png" id="1"]\n[ext_resource type="Shader" path="res://t/water.gdshader" id="2"]\n[ext_resource type="Texture2D" path="res://t/embedded.png" id="3"]\n[ext_resource type="Texture2D" path="res://t/visual.png" id="4"]\n[ext_resource type="VisualShader" path="res://t/visual.tres" id="5"]\n[ext_resource type="Texture2D" path="res://t/sprite.png" id="6"]\n[ext_resource type="Texture2D" path="res://t/decal.png" id="7"]\n[ext_resource type="Texture2D" path="res://t/unknown.png" id="8"]\n[ext_resource type="Shader" path="res://t/missing.gdshader" id="9"]\n[ext_resource type="SpriteFrames" path="res://t/frames.tres" id="10"]\n[ext_resource type="PackedScene" path="res://pickup.tscn" id="11"]\n[ext_resource type="Texture2D" path="res://t/instanced.png" id="12"]\n[ext_resource type="Texture2D" path="res://t/sky.png" id="13"]\n[ext_resource type="Resource" path="res://t/terrain.tres" id="14"]\n[ext_resource type="Texture2D" path="res://t/crosshair.png" id="15"]\n[ext_resource type="Script" path="res://player.gd" id="16"]\n\n' +
      '[sub_resource type="ShaderMaterial" id="water"]\nshader = ExtResource("2")\nshader_parameter/albedo = ExtResource("1")\n\n' +
      '[sub_resource type="Shader" id="code"]\ncode = "// sand\nshader_type spatial;\nuniform sampler2D t;\n"\n\n[sub_resource type="ShaderMaterial" id="sand"]\nshader = SubResource("code")\nshader_parameter/t = ExtResource("3")\n\n' +
      '[sub_resource type="ShaderMaterial" id="vis"]\nshader = ExtResource("5")\nshader_parameter/t = ExtResource("4")\n\n' +
      '[sub_resource type="ShaderMaterial" id="lost"]\nshader = ExtResource("9")\nshader_parameter/t = ExtResource("8")\n\n' +
      '[sub_resource type="BoxMesh" id="box"]\n\n' +
      '[sub_resource type="PanoramaSkyMaterial" id="skymat"]\npanorama = ExtResource("13")\n\n[sub_resource type="Sky" id="sky"]\nsky_material = SubResource("skymat")\n\n[sub_resource type="Environment" id="env"]\nbackground_mode = 2\nsky = SubResource("sky")\n\n' +
      '[node name="Main" type="Node3D"]\nscript = ExtResource("16")\ncrosshair = ExtResource("15")\n\n' +
      '[node name="Env" type="WorldEnvironment" parent="."]\nenvironment = SubResource("env")\n\n' +
      '[node name="Ground" type="Node3D" parent="."]\ntexture_set = ExtResource("14")\n\n' +
      '[node name="Water" type="MeshInstance3D" parent="."]\nmesh = SubResource("box")\nmaterial_override = SubResource("water")\n\n' +
      '[node name="Sand" type="MeshInstance3D" parent="."]\nmesh = SubResource("box")\nsurface_material_override/0 = SubResource("sand")\n\n' +
      '[node name="Vis" type="MeshInstance3D" parent="."]\nmesh = SubResource("box")\nmaterial_override = SubResource("vis")\n\n' +
      '[node name="Lost" type="MeshInstance3D" parent="."]\nmesh = SubResource("box")\nmaterial_override = SubResource("lost")\n\n' +
      '[node name="Sign" type="Sprite3D" parent="."]\ntexture = ExtResource("6")\n\n' +
      '[node name="Crack" type="Decal" parent="."]\ntexture_albedo = ExtResource("7")\n\n' +
      '[node name="Bird" type="AnimatedSprite3D" parent="."]\nsprite_frames = ExtResource("10")\n\n' +
      '[node name="Pickup" parent="." instance=ExtResource("11")]\ntexture = ExtResource("12")\n',
  };
  const p = project(files);
  try {
    const t = inv(p);
    for (const n of ["spatial", "embedded", "visual", "sprite", "decal", "unknown", "frames", "instanced", "sky", "splat"]) assert.equal(t.get(`t/${n}.png`).in3d, true, n);
    for (const n of ["ui", "atlas2d", "crosshair"]) assert.equal(t.get(`t/${n}.png`).in3d, false, `${n} is 2D`);
  } finally {
    p.cleanup();
  }
});

// ---- the textures fix and its findings (#12, #14) --------------------------------------------------------------------

test("textures fix: a size cap never raises a lower cap; vram after counts the new cap (#12)", () => {
  const big = pngOf(8192, 8192, 2, { pixels: false }); // only the header is read
  const p = project({ "main.tscn": scene3d, "rock.tres": material3d("big.png", "small.png"), "big.png": big, "big.png.import": textureImport(), "small.png": pngOf(8192, 8192, 2, { pixels: false }), "small.png.import": textureImport({ mode: 2, mipmaps: true, limit: 2048 }) });
  try {
    const before = snapshot(p.dir);
    const dry = call("optimizer_fix", { project: p.dir, fix: "textures", size_limit: 4096, dry_run: true });
    assert.deepEqual(dry.result.files.map((f) => f.file), ["big.png"], "small.png is capped at 2048 already");
    assert.equal(dry.result.files[0].set["process/size_limit"], 4096);
    assert.equal(dry.result.vram_mb_before, 256);
    assert.equal(dry.result.vram_mb_after, 10.7, "4096x4096 BC1 with mipmaps");
    assert.deepEqual(snapshot(p.dir), before);
    const fx = call("optimizer_fix", { project: p.dir, fix: "textures", size_limit: 4096 });
    assert.match(read(p.dir, "small.png.import"), /^process\/size_limit=2048$/m);
    assert.match(read(p.dir, "big.png.import"), /^process\/size_limit=4096$/m);
    assert.equal(call("optimizer_fix", { project: p.dir, fix: "textures", size_limit: 4096, dry_run: true }).result.textures, 0, "a second run changes nothing");
    call("optimizer_undo", { project: p.dir, id: fx.journal });
    assert.deepEqual(snapshot(p.dir), before);
  } finally {
    p.cleanup();
  }
});

test("textures: a 3D texture without .import is not in the fix's finding; textures/not-imported names it (#14)", () => {
  const p = project({ "main.tscn": scene3d, "rock.tres": material3d("tex/old.png", "tex/new.png"), "tex/old.png": rgb(256, 256), "tex/old.png.import": textureImport(), "tex/new.png": rgb(256, 256), "tex/ui.png": rgb(256, 256), "tex/ui.png.import": textureImport() });
  try {
    const r = audit(p.dir);
    assert.deepEqual(find(r.findings, "textures/uncompressed-3d").evidence.map((e) => e.file), ["tex/old.png"]);
    const ni = find(r.findings, "textures/not-imported");
    assert.deepEqual(ni.evidence.map((e) => e.file), ["tex/new.png"]);
    assert.equal(ni.fix, null);
    const step = r.plan.steps.find((s) => s.args.fix === "textures");
    const fx = call(step.tool, { project: p.dir, ...step.args });
    assert.deepEqual(fx.result.files.map((f) => f.file), ["tex/old.png"]);
    const after = audit(p.dir);
    assert.ok(!after.plan.steps.some((s) => s.args.fix === "textures"), "nothing left for the textures fix to settle");
    assert.ok(!ids(after.findings).includes("textures/uncompressed-3d"));
    assert.deepEqual(find(after.findings, "textures/not-imported").evidence.map((e) => e.file), ["tex/new.png"]);
  } finally {
    p.cleanup();
  }
  // Every texture unimported: the project-wide note, as before; all imported: quiet.
  const fresh = project({ "main.tscn": scene3d, "rock.tres": material3d("a.png"), "a.png": rgb(256, 256) });
  const done = project({ "main.tscn": scene3d, "rock.tres": material3d("a.png"), "a.png": rgb(256, 256), "a.png.import": textureImport({ mode: 2, mipmaps: true }) });
  try {
    assert.equal(find(analyzeTextures(fresh.project()).findings, "textures/not-imported").title, "The project has not been imported yet");
    assert.deepEqual(ids(analyzeTextures(done.project()).findings), []);
  } finally {
    fresh.cleanup();
    done.cleanup();
  }
});

// ---- in Godot: the formats the VRAM estimate assumes --------------------------------------------------------------

test("Godot imports textures in the formats the VRAM estimate assumes (headless)", { skip: skipGodot, timeout: 300_000 }, () => {
  const imp = (mode, { mipmaps = false, highQuality = false } = {}) => `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\ncompress/mode=${mode}\ncompress/high_quality=${highQuality}\nmipmaps/generate=${mipmaps}\ndetect_3d/compress_to=0\n`;
  const check = 'extends SceneTree\n\nconst NAMES := {Image.FORMAT_L8: "L8", Image.FORMAT_LA8: "LA8", Image.FORMAT_RGB8: "RGB8", Image.FORMAT_RGBA8: "RGBA8", Image.FORMAT_DXT1: "DXT1", Image.FORMAT_DXT5: "DXT5", Image.FORMAT_BPTC_RGBA: "BPTC_RGBA"}\n\nfunc _init() -> void:\n\tvar out := {}\n\tfor name: String in ["rgb", "rgba", "hq", "gray", "gray_vram"]:\n\t\tif not FileAccess.file_exists("res://%s.png" % name):\n\t\t\tcontinue\n\t\tvar tex: Texture2D = load("res://%s.png" % name)\n\t\tvar img: Image = tex.get_image() if tex else null\n\t\tout[name] = [NAMES.get(img.get_format(), str(img.get_format())), img.get_data_size()] if img else null\n\tprint("FORMATS " + JSON.stringify(out))\n\tquit()\n';
  const settings = ["textures/vram_compression/import_s3tc_bptc=true"];
  const main = project({ "main.tscn": scene3d, "check.gd": check, "rgb.png": rgb(256, 256), "rgb.png.import": imp(2, { mipmaps: true }), "rgba.png": encodePng(256, 256, Buffer.alloc(256 * 256 * 4, 120)), "rgba.png.import": imp(2, { mipmaps: true }), "hq.png": rgb(256, 256), "hq.png.import": imp(2, { mipmaps: true, highQuality: true }), "gray.png": pngOf(256, 256, 0), "gray.png.import": imp(0), "gray_vram.png": pngOf(256, 256, 0), "gray_vram.png.import": imp(3) }, { settings });
  const png = project({ "main.tscn": scene3d, "check.gd": check, "gray.png": pngOf(256, 256, 0), "gray.png.import": imp(0) }, { settings: [...settings, "textures/lossless_compression/force_png=true"] });
  const formats = (dir) => {
    spawnSync(godot, ["--headless", "--path", dir, "--import"], { encoding: "utf8", timeout: 120_000 });
    const r = spawnSync(godot, ["--headless", "--path", dir, "-s", "res://check.gd"], { encoding: "utf8", timeout: 120_000 });
    const line = (r.stdout + r.stderr).split("\n").find((l) => l.startsWith("FORMATS "));
    assert.ok(line, (r.stdout + r.stderr).slice(-2000));
    return JSON.parse(line.slice(8));
  };
  try {
    const got = formats(main.dir);
    const t = inv(main);
    // VRAM-compressed: BC1 for an image without alpha, BC3 with alpha, BPTC with high_quality; sizes as estimated.
    assert.equal(got.rgb[0], "DXT1");
    assert.equal(got.rgba[0], "DXT5");
    assert.equal(got.hq[0], "BPTC_RGBA");
    for (const n of ["rgb", "rgba", "hq"]) assert.ok(Math.abs(got[n][1] - t.get(`${n}.png`).vram) / got[n][1] < 0.01, `${n}: ${got[n][1]} bytes, estimated ${t.get(`${n}.png`).vram}`);
    // Lossless and VRAM Uncompressed keep L8, 1 byte per pixel (CI with Godot 4.7.2 showed L8 for the default lossless import).
    assert.equal(got.gray[0], "L8");
    assert.equal(got.gray[1], t.get("gray.png").vram);
    assert.equal(got.gray_vram[0], "L8");
    assert.equal(got.gray_vram[1], t.get("gray_vram.png").vram);
    // force_png: lossless keeps L8 too.
    assert.equal(formats(png.dir).gray[0], "L8");
    assert.equal(inv(png).get("gray.png").vram, 256 * 256);
  } finally {
    main.cleanup();
    png.cleanup();
  }
});
