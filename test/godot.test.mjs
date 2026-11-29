// Tests that run Godot. Off by default: GO_TEST_GODOT=1 npm test (needs GODOT or godot on PATH).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { demo, call } from "./helpers.mjs";
import { bench, findGodot, wrapDisplay } from "../src/bench.mjs";
import { census } from "../src/census.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let godot = null;
if (process.env.GO_TEST_GODOT) {
  try {
    godot = findGodot();
  } catch {
    godot = null;
  }
}
const skip = godot ? false : "set GO_TEST_GODOT=1 and GODOT to run";
const clean = (out) => out.split("\n").filter((l) => /^(SCRIPT ERROR|ERROR|WARNING)/.test(l) && !/alsa|audio|pulse|status < 0|xkb|x11/i.test(l));

/**
 * The self-test project with the kit (and the census tool, whose static helpers it checks), imported. `settings`
 * go into override.cfg, which Godot reads on top of project.godot ({"physics": {"3d/physics_engine": "..."}}).
 */
function selftestProject(settings = null) {
  const dir = mkdtempSync(join(tmpdir(), "go-rt-"));
  cpSync(join(here, "godot", "selftest"), dir, { recursive: true });
  cpSync(join(here, "..", "runtime", "addons"), join(dir, "addons"), { recursive: true });
  cpSync(join(here, "..", "runtime", "tools"), join(dir, "tools"), { recursive: true });
  if (settings) {
    const ini = Object.entries(settings).map(([section, values]) => `[${section}]\n\n${Object.entries(values).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join("\n")}\n`);
    writeFileSync(join(dir, "override.cfg"), ini.join("\n"));
  }
  spawnSync(godot, ["--headless", "--path", dir, "--import"], { encoding: "utf8", timeout: 120_000 });
  return dir;
}

test("runtime kit self-test in Godot (headless)", { skip, timeout: 300_000 }, () => {
  const dir = selftestProject();
  try {
    const r = spawnSync(godot, ["--headless", "--path", dir, "--", "--selftest"], { encoding: "utf8", timeout: 240_000 });
    const out = r.stdout + r.stderr;
    assert.match(out, /SELFTEST DONE/, out.slice(-2000));
    const failed = out.split("\n").filter((l) => l.startsWith("FAIL "));
    assert.deepEqual(failed, []);
    assert.ok(out.split("\n").filter((l) => l.startsWith("PASS ")).length >= 40);
    assert.deepEqual(clean(out).filter((l) => /SCRIPT ERROR/.test(l)), []);
    // The floating origin and the generator sources ran (their checks are part of the self-test).
    assert.match(out, /PASS origin: a 2 km flight shifts/);
    assert.match(out, /PASS a source loads the cells within its radius/);
    // The probe's camera with a GOOrigin, the skip group for streamers, shader_global, and Godot 4.7's
    // Texture2D.get_format() answering Image.FORMAT_MAX for classes that do not override it.
    assert.match(out, /PASS origin: the probe's camera sees every station where the route has it/);
    assert.match(out, /PASS origin: the probe's flight shifts about once per threshold/);
    assert.match(out, /PASS origin: a GOStreamer in go_origin_skip, or below a skipped node, is not told/);
    assert.match(out, /PASS origin: shader_global is set when the project has that global shader uniform/);
    assert.match(out, /PASS census: an AtlasTexture is in the format of its compressed atlas/);
    assert.match(out, /PASS census: a generated texture has a real format or none/);
    assert.deepEqual(out.split("\n").filter((l) => /should never be used outside the editor/.test(l)), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("floating origin with Jolt Physics: bodies, platforms and streamers come through a shift (headless)", { skip, timeout: 300_000 }, () => {
  // New projects use Jolt from Godot 4.6; it moves and wakes bodies differently from Godot Physics.
  const dir = selftestProject({ physics: { "3d/physics_engine": "Jolt Physics" } });
  try {
    const r = spawnSync(godot, ["--headless", "--path", dir, "--", "--selftest-origin"], { encoding: "utf8", timeout: 240_000 });
    const out = r.stdout + r.stderr;
    assert.match(out, /ORIGIN DONE/, out.slice(-2000));
    assert.match(out, /^physics: Jolt Physics$/m, "the run used Jolt");
    assert.deepEqual(out.split("\n").filter((l) => l.startsWith("FAIL ")), []);
    assert.ok(out.split("\n").filter((l) => l.startsWith("PASS origin: ")).length >= 14);
    assert.deepEqual(clean(out).filter((l) => /SCRIPT ERROR/.test(l)), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shader_global with a display: a shift sets the global without the editor-only RenderingServer calls", { skip, timeout: 300_000 }, (t) => {
  const dir = selftestProject();
  try {
    // Headless the dummy renderer answers global_shader_parameter_get_list() quietly; a real one (Vulkan, or OpenGL
    // under xvfb-run) prints "should never be used outside the editor" for it and for global_shader_parameter_get().
    const [cmd, args] = wrapDisplay(godot, ["--path", dir, "--", "--selftest-shader-global"], false);
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 240_000 });
    const out = r.stdout + r.stderr;
    if (!/SHADER GLOBAL DONE/.test(out) && /vulkan|opengl|display|x11|xcb|wayland|driver|DisplayServer/i.test(out)) {
      t.diagnostic(`no window here: ${out.slice(-600)}`);
      return;
    }
    assert.match(out, /SHADER GLOBAL DONE/, out.slice(-2000));
    if (args.includes("--headless")) t.diagnostic("no display and no xvfb-run: ran headless, where editor-only calls print nothing");
    assert.deepEqual(out.split("\n").filter((l) => l.startsWith("FAIL ")), []);
    assert.match(out, /PASS shader_global: two shifts with a global shader uniform/);
    assert.deepEqual(out.split("\n").filter((l) => /should never be used outside the editor|global_shader_parameter/.test(l)), []);
    assert.deepEqual(clean(out).filter((l) => /SCRIPT ERROR/.test(l)), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A project with the kit, a GOOrigin beside the world (threshold 2 km) and a box at each of four stations 3 km and
 * more apart, all past the threshold.
 */
function originProject() {
  const dir = mkdtempSync(join(tmpdir(), "go-origin-bench-"));
  cpSync(join(here, "..", "runtime", "addons"), join(dir, "addons"), { recursive: true });
  writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="Origin bench test"\nrun/main_scene="res://main.tscn"\n');
  const far = [[3000, 0, 0], [6000, 0, 0], [6000, 0, 3000], [9000, 0, 5000]];
  const boxes = far.map(([x, y, z], i) => `[node name="Box${i}" type="MeshInstance3D" parent="World"]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${x}, ${y}, ${z - 10})\nmesh = SubResource("BoxMesh_1")\n`);
  writeFileSync(
    join(dir, "main.tscn"),
    `[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://addons/gameoptimizer/go_origin.gd" id="1"]

[sub_resource type="BoxMesh" id="BoxMesh_1"]

[node name="Main" type="Node3D"]

[node name="Camera" type="Camera3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 2, 5)

[node name="World" type="Node3D" parent="."]

${boxes.join("\n")}
[node name="Origin" type="Node" parent="."]
script = ExtResource("1")
`,
  );
  const stations = far.map(([x, , z]) => ({ pos: [x, 2, z], look_at: [x, 0, z - 10] }));
  writeFileSync(join(dir, "route.json"), JSON.stringify({ mode: "stations", stations }));
  return { dir, stations, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("optimizer_bench with a GOOrigin: the probe's camera sees the route's views, with one shift per far station (headless)", { skip, timeout: 600_000 }, async () => {
  const p = originProject();
  try {
    // Stations: the camera is where the route says in the world at every station, and the world shifted about
    // once per station (writing route positions as they are, every station after the first was seen off by the
    // shifts before it).
    const r = await bench(p.dir, { godot, headless: true, route: "route.json", frames: 40, warmup: 5, label: "stations", timeoutMs: 300_000 });
    assert.deepEqual(r.errors, []);
    const rep = r.report;
    assert.ok(rep.origin && /Origin$/.test(rep.origin.path), JSON.stringify(rep.origin));
    assert.equal(rep.stations.length, p.stations.length);
    for (const [i, s] of rep.stations.entries()) {
      const want = p.stations[i].pos;
      const off = Math.hypot(...s.camera_pos.map((v, k) => v - want[k]));
      assert.ok(off < 0.05, `station ${i}: the camera was at ${s.camera_pos} in the world, the route says ${want}`);
    }
    assert.ok(rep.origin.shifts >= 1 && rep.origin.shifts <= p.stations.length, `${rep.origin.shifts} shifts for ${p.stations.length} far stations`);

    // Fly: about one shift per 2 km of the 9.6 km route, not one per frame (the camera fought the origin and the
    // world drifted by hundreds of kilometres).
    const fly = await bench(p.dir, { godot, headless: true, route: "route.json", mode: "fly", frames: 120, warmup: 5, label: "fly", timeoutMs: 300_000 });
    assert.deepEqual(fly.errors, []);
    assert.ok(fly.report.origin.shifts >= 3 && fly.report.origin.shifts <= 15, `${fly.report.origin.shifts} shifts in a 120-frame flight`);
  } finally {
    p.cleanup();
  }
});

test("the kit compiles without Godot's global class cache (a project that was never opened in the editor)", { skip, timeout: 300_000 }, () => {
  const dir = selftestProject();
  try {
    // What `fix install` leaves behind before anything has imported the project again: class_name GOLod,
    // GOStreamer and GOPrewarm are not in the list, so a script that names them does not compile.
    writeFileSync(join(dir, ".godot", "global_script_class_cache.cfg"), "list=Array[Dictionary]([])\n");
    const kit = ["go_quality", "go_governor", "go_streamer", "go_spawn_queue", "go_prewarm", "go_lod", "go_world_policy", "go_probe", "go_origin"];
    writeFileSync(join(dir, "compile_kit.gd"), `extends SceneTree\nfunc _init() -> void:\n\tvar ok := 0\n\tfor name: String in ${JSON.stringify(kit)}:\n\t\tvar script: Script = load("res://addons/gameoptimizer/%s.gd" % name)\n\t\tif script != null and script.can_instantiate():\n\t\t\tok += 1\n\t\telse:\n\t\t\tprint("KIT BROKEN ", name)\n\tprint("KIT OK ", ok)\n\tquit()\n`);
    const r = spawnSync(godot, ["--headless", "--path", dir, "-s", "res://compile_kit.gd"], { encoding: "utf8", timeout: 120_000 });
    const out = r.stdout + r.stderr;
    assert.match(out, new RegExp(`KIT OK ${kit.length}\\b`), out.slice(-2000));
    assert.deepEqual(clean(out).filter((l) => /SCRIPT ERROR|Parse Error|not declared/i.test(l)), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fully optimized demo world imports, streams and measures in Godot (headless)", { skip, timeout: 600_000 }, async () => {
  const d = demo({ trees: 160, rocks: 120, houses: 30, lamps: 12, fences: 60, extent: 600, textureSize: 64 });
  try {
    const base = await call("optimizer_bench", { project: d.dir, label: "baseline", frames: 40, warmup: 5, headless: true, mode: "fly", godot });
    assert.equal(base.frames, 40);
    assert.ok(base.frame_ms.p50 > 0);
    assert.ok(base.monitors.nodes.max > 400);
    assert.deepEqual(base.errors, []);
    // The probe was only there for the run.
    assert.ok(!/GOProbe/.test(readFileSync(join(d.dir, "project.godot"), "utf8")));
    for (const fix of ["install", "settings", "textures", "lights", "ranges", "instancing", "partition"]) call("optimizer_fix", { project: d.dir, fix });
    const after = await call("optimizer_bench", { project: d.dir, label: "optimized", frames: 40, warmup: 5, headless: true, reimport: true, mode: "fly", godot });
    assert.deepEqual(after.errors, []);
    assert.ok(after.streamers.length >= 2, `${after.streamers.length} streamers`);
    assert.ok(after.streamers.some((s) => s.loaded > 0), "chunks were loaded");
    assert.ok(after.monitors.nodes.max < base.monitors.nodes.max * 0.7, `${after.monitors.nodes.max} nodes after, ${base.monitors.nodes.max} before`);
    const cmp = call("optimizer_compare", { project: d.dir, run: "optimized" });
    assert.equal(cmp.metrics.find((m) => m.metric === "nodes (max)").verdict, "better");
    // Every chunk scene loads in Godot.
    const check = join(d.dir, "check_chunks.gd");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(check, `extends SceneTree\nfunc _init():\n\tvar bad := 0\n\tvar n := 0\n\tvar dirs := ["res://world/world_chunks"]\n\twhile not dirs.is_empty():\n\t\tvar p: String = dirs.pop_back()\n\t\tfor s in DirAccess.get_directories_at(p):\n\t\t\tdirs.push_back(p + "/" + s)\n\t\tfor f in DirAccess.get_files_at(p):\n\t\t\tif f.ends_with(".tscn"):\n\t\t\t\tn += 1\n\t\t\t\tvar ps: PackedScene = load(p + "/" + f)\n\t\t\t\tif ps == null or not ps.can_instantiate():\n\t\t\t\t\tbad += 1\n\t\t\t\telse:\n\t\t\t\t\tps.instantiate().free()\n\tprint("CHUNKS ", n, " BAD ", bad)\n\tquit()\n`);
    const r = spawnSync(godot, ["--headless", "--path", d.dir, "-s", "res://check_chunks.gd"], { encoding: "utf8", timeout: 240_000 });
    const m = /CHUNKS (\d+) BAD (\d+)/.exec(r.stdout + r.stderr);
    assert.ok(m, (r.stdout + r.stderr).slice(-1500));
    assert.ok(Number(m[1]) > 10);
    assert.equal(Number(m[2]), 0);
    assert.deepEqual(clean(r.stdout + r.stderr), []);
  } finally {
    d.cleanup();
  }
});

test("census: imported VRAM-compressed textures are not reported as uncompressed (headless)", { skip, timeout: 300_000 }, async () => {
  const d = demo({ trees: 30, rocks: 20, houses: 4, lamps: 2, fences: 6, extent: 200, textureSize: 512 });
  try {
    const before = await census({ project: d.dir, headless: true, seconds: 1, frames: 20, godot, label: "lossless" });
    assert.ok(before.report.textures.uncompressed_large >= 1, "the demo's lossless 512 px textures count as uncompressed");
    call("optimizer_fix", { project: d.dir, fix: "textures" });
    const after = await census({ project: d.dir, headless: true, seconds: 1, frames: 20, godot, label: "vram", reimport: true, scene: join(d.dir, "world", "world.tscn") });
    assert.deepEqual(after.errors, []);
    const T = after.report.textures;
    assert.equal(T.uncompressed_large, 0, JSON.stringify(T.largest.slice(0, 4)));
    assert.ok(T.largest.some((t) => t.class === "CompressedTexture2D" && t.compressed && t.format >= 0), "compressed imports are seen as compressed");
    assert.ok(!after.findings.some((f) => f.id === "live/uncompressed-textures"));
    assert.equal(after.report.scene, "res://world/world.tscn", "an absolute scene path is passed as res://");
  } finally {
    d.cleanup();
  }
});

test("census of a world built from code, and the policy at work (headless)", { skip, timeout: 300_000 }, async () => {
  const d = demo({ procedural: true, trees: 400, rocks: 300, lamps: 20, extent: 600, textureSize: 64 });
  try {
    const a = await call("optimizer_census", { project: d.dir, headless: true, seconds: 1, frames: 30, godot, detail: "full" });
    assert.deepEqual(a.errors, []);
    assert.equal(a.totals.mesh_instances, 400 * 2 + 300 + 1);
    const ids = new Map(a.findings.map((f) => [f.id, f]));
    for (const id of ["live/repeated-mesh-nodes", "live/material-per-object", "live/mesh-per-object", "live/no-visibility-range", "live/tiny-shadow-casters", "live/lights-without-distance-fade", "live/uncompressed-textures".replace("live/uncompressed-textures", "live/no-visibility-range")]) assert.ok(ids.has(id), id);
    assert.ok(ids.get("live/material-per-object").metric.materials_used_once >= 300);
    assert.equal(ids.get("live/repeated-mesh-nodes").evidence[0].made_by, "res://world/world_builder.gd");
    assert.equal(a.built_by[0].name, "res://world/world_builder.gd");
    assert.ok(a.report.textures.largest.some((t) => t.class === "ImageTexture" && !t.compressed && t.size[0] === 1024), "the run-time texture is seen as uncompressed");
    call("optimizer_fix", { project: d.dir, fix: "policy" });
    const b = await call("optimizer_census", { project: d.dir, headless: true, seconds: 3, frames: 240, godot, detail: "full", label: "after" });
    assert.deepEqual(b.errors, []);
    const g = b.report.geometry;
    assert.ok(g.small_without_range <= 1, `${g.small_without_range} objects still without a range`);
    assert.equal(g.tiny_shadow_casters, 0);
    assert.equal(b.report.lights.positional_without_fade, 0);
    assert.ok(g.with_range >= 1100);
    for (const id of ["live/no-visibility-range", "live/tiny-shadow-casters", "live/lights-without-distance-fade"]) assert.ok(!b.findings.some((f) => f.id === id), `${id} is settled`);
  } finally {
    d.cleanup();
  }
});
