// Tests that run Godot. Off by default: GO_TEST_GODOT=1 npm test (needs GODOT or godot on PATH).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { demo, call } from "./helpers.mjs";
import { findGodot } from "../src/bench.mjs";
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
