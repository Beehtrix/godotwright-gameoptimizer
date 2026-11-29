// The probe's frame timing in a real Godot. Off by default: GO_TEST_GODOT=1 npm test (needs GODOT or godot on PATH).
// A scene whose _process takes 6 ms and whose _physics_process takes 3 ms: the probe must find those times in the
// right parts, and say "unknown (headless)" headless and "unknown (software renderer)" on llvmpipe or lavapipe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bench, compare, findGodot } from "../src/bench.mjs";
import { OptimizerError, Project } from "../src/project.mjs";

let godot = null;
if (process.env.GO_TEST_GODOT) {
  try {
    godot = findGodot();
  } catch {
    godot = null;
  }
}
const skip = godot ? false : "set GO_TEST_GODOT=1 and GODOT to run";

const SCRIPT_MS = 6;
const PHYSICS_MS = 3;
const SOFTWARE = /llvmpipe|lavapipe|softpipe|swiftshader/i;

/** A project with a busy script, a box, a shadowed sun and a SubViewport that draws every frame. */
function busyProject() {
  const dir = mkdtempSync(join(tmpdir(), "go-bound-godot-"));
  writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="Bound probe test"\nrun/main_scene="res://main.tscn"\n');
  const wait = (ms) => `\tvar start := Time.get_ticks_usec()\n\twhile Time.get_ticks_usec() - start < ${ms * 1000}:\n\t\tpass\n`;
  writeFileSync(join(dir, "busy.gd"), `extends Node3D\n\n\nfunc _process(_delta: float) -> void:\n${wait(SCRIPT_MS)}\n\nfunc _physics_process(_delta: float) -> void:\n${wait(PHYSICS_MS)}`);
  writeFileSync(
    join(dir, "main.tscn"),
    `[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://busy.gd" id="1"]

[sub_resource type="BoxMesh" id="BoxMesh_1"]

[node name="Main" type="Node3D"]
script = ExtResource("1")

[node name="Camera" type="Camera3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 5)

[node name="Sun" type="DirectionalLight3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 0.707107, 0.707107, 0, -0.707107, 0.707107, 0, 5, 0)
shadow_enabled = true

[node name="Box" type="MeshInstance3D" parent="."]
mesh = SubResource("BoxMesh_1")

[node name="Mirror" type="SubViewport" parent="."]
size = Vector2i(128, 128)
render_target_update_mode = 4

[node name="MirrorCamera" type="Camera3D" parent="Mirror"]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 5)
`,
  );
  writeFileSync(join(dir, "route.json"), JSON.stringify({ mode: "stations", stations: [{ pos: [0, 1, 5], look_at: [0, 0, 0] }, { pos: [3, 2, 4], look_at: [0, 0, 0] }] }));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const within = (value, lo, hi, what) => assert.ok(typeof value === "number" && value >= lo && value <= hi, `${what}: ${value} not in [${lo}, ${hi}]`);

test("the probe splits the frame into its parts in Godot (headless), and the verdict is unknown (headless)", { skip, timeout: 300_000 }, async () => {
  const p = busyProject();
  try {
    const r = await bench(p.dir, { godot, headless: true, route: "route.json", frames: 60, warmup: 10, label: "headless", timeoutMs: 240_000 });
    assert.deepEqual(r.errors, []);
    const rep = r.report;
    assert.equal(rep.version, 2);
    assert.equal(rep.display.headless, true);
    assert.equal(rep.display.fixed_fps, 60, "bench runs with --fixed-fps 60");
    for (const key of ["script_ms", "physics_ms", "render_cpu_ms", "gpu_ms", "draw_ms", "probe_ms"]) assert.equal(typeof rep.timing[key]?.p50, "number", key);
    // The busy loops land in their own parts, not in each other's.
    within(rep.timing.script_ms.p50, SCRIPT_MS - 0.5, SCRIPT_MS + 14, "script_ms");
    within(rep.timing.physics_ms.p50, PHYSICS_MS - 0.3, PHYSICS_MS + 12, "physics_ms");
    assert.ok(rep.frame_ms.p50 >= SCRIPT_MS + PHYSICS_MS - 0.5, `frame ${rep.frame_ms.p50} ms`);
    // Headless draws nothing: no render time, no GPU time, no draws in any pass.
    assert.equal(rep.timing.gpu_ms.p50, 0);
    assert.equal(rep.timing.viewports_measured, 0);
    // JSON.stringify sorts the keys (sort_keys is true by default).
    assert.deepEqual(Object.keys(rep.passes).sort(), ["canvas", "shadow", "visible"]);
    assert.equal(rep.stations.length, 2);
    for (const s of rep.stations) {
      within(s.timing.script_ms, SCRIPT_MS - 0.5, SCRIPT_MS + 14, `station ${s.index} script_ms`);
      assert.deepEqual(Object.keys(s.passes.visible).sort(), ["draw_calls", "objects", "primitives"]);
    }
    assert.equal(rep.bound.label, "unknown (headless)");
    assert.deepEqual(rep.bound.stations.map((s) => s.label), ["unknown (headless)", "unknown (headless)"]);
    assert.match(rep.bound.text, /^Bound unknown \(headless\) at 2 of 2 stations/);

    // A second run: compare follows the parts, and says the bound is unknown.
    await bench(p.dir, { godot, headless: true, route: "route.json", frames: 60, warmup: 10, label: "again", timeoutMs: 240_000 });
    const c = compare(new Project(p.dir), "headless", "again", { noise: 50 });
    assert.deepEqual(c.frame.parts.map((x) => x.part), ["gpu", "render_cpu", "script", "physics"]);
    assert.match(c.frame.text, /The bound is unknown \(headless\) in at least one run: treat the milliseconds as relative\./);
    assert.ok(c.metrics.some((m) => m.metric === "script ms (p50)"));
  } finally {
    p.cleanup();
  }
});

test("with a display (or xvfb-run): viewports are measured, passes count draws, a software renderer is unknown", { skip, timeout: 300_000 }, async (t) => {
  const p = busyProject();
  try {
    let r;
    try {
      r = await bench(p.dir, { godot, route: "route.json", frames: 40, warmup: 20, label: "window", timeoutMs: 240_000 });
    } catch (e) {
      // A machine where Godot cannot open a window or a renderer at all (no xvfb, no Vulkan or GL driver).
      if (e instanceof OptimizerError && /wrote no report/.test(e.message) && /vulkan|opengl|display|x11|xcb|wayland|driver|DisplayServer/i.test(e.hint ?? "")) {
        t.diagnostic(`no window here: ${e.message}`);
        return;
      }
      throw e;
    }
    const rep = r.report;
    if (rep.display.headless) {
      t.diagnostic("no display and no xvfb-run: the run fell back to headless");
      return;
    }
    // A software Vulkan or GL driver under xvfb has errors of its own; none may come from the probe or its calls.
    assert.deepEqual(r.errors.filter((l) => /SCRIPT ERROR|go_probe|GOProbe|viewport|timestamp/i.test(l)), []);
    t.diagnostic(`adapter ${rep.adapter} (type ${rep.display.adapter_type}), renderer ${rep.renderer}, bound ${rep.bound.label}`);
    // The root and the SubViewport that updates every frame.
    assert.equal(rep.timing.viewports_measured, 2);
    assert.ok(rep.timing.draw_ms.p50 > 0, `draw_ms ${rep.timing.draw_ms.p50}`);
    assert.ok(rep.timing.render_cpu_ms.p50 > 0, `render_cpu_ms ${rep.timing.render_cpu_ms.p50}`);
    within(rep.timing.script_ms.p50, SCRIPT_MS - 0.5, SCRIPT_MS + 20, "script_ms");
    for (const s of rep.stations) assert.ok(s.passes.visible.draw_calls > 0, `station ${s.index}: ${JSON.stringify(s.passes)}`);
    assert.ok(rep.passes.visible.draw_calls.avg > 0);
    if (SOFTWARE.test(rep.adapter) || rep.display.adapter_type === 4) {
      assert.equal(rep.bound.label, "unknown (software renderer)");
      assert.ok(rep.bound.stations.every((s) => s.label === "unknown (software renderer)"));
    } else {
      // A real GPU: 6 ms of script against a box is script-bound (or pinned, where the driver forces vsync).
      assert.ok(["script", "vsync"].includes(rep.bound.run.bound), rep.bound.run.rule);
    }
  } finally {
    p.cleanup();
  }
});
