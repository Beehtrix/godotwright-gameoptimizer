// Environment, physics, navigation and animation rules: each one speaks on a project that has the problem and
// stays quiet on one that does it right.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Project } from "../src/project.mjs";
import { World, summarize } from "../src/world.mjs";
import { worldScenes } from "../src/audit.mjs";
import { analyzeWorld } from "../src/analyze/world.mjs";
import { buildCostMap } from "../src/costmap.mjs";
import { analyze as analyzeEnvironment, EXPLAIN as ENV_EXPLAIN, voxelGrid, voxelBytes, environmentsInUse } from "../src/analyze/environment.mjs";
import { analyze as analyzePhysics, EXPLAIN as PHYS_EXPLAIN, eachNode, MANY } from "../src/analyze/physics.mjs";
import { EXPLAIN } from "../src/explain.mjs";
import { call } from "./helpers.mjs";

// ---- fixtures -------------------------------------------------------------------------------------------------------

function project(files, { settings = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-envphys-"));
  const all = {
    "project.godot": `config_version=5\n\n[application]\n\nconfig/name="T"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n\n${settings}`,
    ...files,
  };
  for (const [p, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A .tscn: ext is [[id, type, path]], sub is [[id, type, [props]]], nodes are section texts. */
function tscn({ ext = [], sub = [], nodes = [] }) {
  const out = [`[gd_scene load_steps=${ext.length + sub.length + 1} format=3]`, ""];
  for (const [id, type, path] of ext) out.push(`[ext_resource type="${type}" path="res://${path}" id="${id}"]`, "");
  for (const [id, type, props] of sub) out.push(`[sub_resource type="${type}" id="${id}"]`, ...props, "");
  for (const n of nodes) out.push(n, "");
  return out.join("\n");
}

/** A main scene that places `count` copies of child.tscn, each with the extra property lines. */
function placed(count, extra = []) {
  const nodes = ['[node name="Main" type="Node3D"]'];
  for (let i = 0; i < count; i++) nodes.push([`[node name="C${i}" parent="." instance=ExtResource("1_c")]`, `transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, ${i * 3}, 0, 0)`, ...extra].join("\n"));
  return tscn({ ext: [["1_c", "PackedScene", "child.tscn"]], nodes });
}

function run(dir, { target = "desktop" } = {}) {
  const p = new Project(dir);
  const world = new World(p);
  const scenes = worldScenes(p, world).map((s) => {
    const flat = world.flatten(s);
    return { scene: s, flat, summary: summarize(flat) };
  });
  const ctx = { is3d: true, openWorld: false, manyBodies: false, hasQualityKit: p.exists("addons/gameoptimizer/go_quality.gd"), target, config: {}, world, scenes };
  return { findings: [...analyzeEnvironment(p, ctx), ...analyzePhysics(p, ctx)], project: p, world, scenes };
}

const ids = (r) => r.findings.map((f) => f.id);
const find = (r, id) => r.findings.find((f) => f.id === id);
const withProject = (files, opts, fn) => {
  const d = project(files, opts);
  try {
    fn(d.dir);
  } finally {
    d.cleanup();
  }
};

const envScene = (props, { camera = null } = {}) =>
  tscn({
    ext: camera ? [["1_e", "Environment", camera]] : [],
    sub: [["env", "Environment", props]],
    nodes: ['[node name="Main" type="Node3D"]', '[node name="Env" type="WorldEnvironment" parent="."]\nenvironment = SubResource("env")', ...(camera ? ['[node name="Cam" type="Camera3D" parent="."]\nenvironment = ExtResource("1_e")'] : [])],
  });

// ---- environment ----------------------------------------------------------------------------------------------------

test("environment/expensive-effects: several costly effects and no tiers, through WorldEnvironment and Camera3D", () => {
  const files = {
    "main.tscn": envScene(["ssr_enabled = true", "ssil_enabled = true", "volumetric_fog_enabled = true", "glow_enabled = true"], { camera: "cam_env.tres" }),
    "cam_env.tres": '[gd_resource type="Environment" format=3]\n\n[resource]\nssr_enabled = true\nsdfgi_enabled = true\n',
  };
  withProject(files, {}, (dir) => {
    const r = run(dir);
    const f = find(r, "environment/expensive-effects");
    assert.ok(f, ids(r).join());
    assert.equal(f.severity, "medium");
    assert.deepEqual(f.fix, { fix: "install" });
    assert.equal(f.metric.environments, 2);
    const sub = f.evidence.find((e) => e.resource === "main.tscn::env");
    assert.deepEqual(sub.effects, ["ssr", "ssil", "volumetric_fog"]);
    assert.deepEqual(f.evidence.find((e) => e.file === "cam_env.tres").effects, ["ssr", "sdfgi"]);
    assert.ok(sub.used_by[0].startsWith("main.tscn:Env"));
  });
  // The kit's tiers control them: quiet.
  withProject({ ...files, "addons/gameoptimizer/go_quality.gd": "extends Node\n" }, {}, (dir) => assert.ok(!ids(run(dir)).includes("environment/expensive-effects")));
});

test("environment/expensive-effects: quiet with one costly effect, on Mobile and on the web", () => {
  withProject({ "main.tscn": envScene(["ssr_enabled = true", "ssao_enabled = true", "glow_enabled = true"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  const heavy = { "main.tscn": envScene(["ssr_enabled = true", "ssil_enabled = true", "volumetric_fog_enabled = true"]) };
  withProject(heavy, { settings: '[rendering]\n\nrenderer/rendering_method="mobile"\n' }, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject(heavy, {}, (dir) => {
    assert.deepEqual(ids(run(dir, { target: "web" })), []); // the web runs Compatibility unless rendering_method.web says otherwise
    assert.ok(ids(run(dir, { target: "steamdeck" })).includes("environment/expensive-effects"));
  });
});

test("environment/expensive-effects: SDFGI already reported by world/sdfgi-open-world is not counted again", () => {
  const scene = tscn({
    sub: [["env", "Environment", ["sdfgi_enabled = true", "ssr_enabled = true"]], ["box", "BoxMesh", []]],
    nodes: [
      '[node name="Main" type="Node3D"]',
      '[node name="Env" type="WorldEnvironment" parent="."]\nenvironment = SubResource("env")',
      '[node name="A" type="MeshInstance3D" parent="."]\nmesh = SubResource("box")',
      '[node name="B" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 400, 0, 0)\nmesh = SubResource("box")',
    ],
  });
  withProject({ "main.tscn": scene }, {}, (dir) => {
    const r = run(dir);
    const s = r.scenes[0];
    assert.ok(analyzeWorld(s.flat, s.summary, buildCostMap(s.flat.objects), r.project).some((f) => f.id === "world/sdfgi-open-world"));
    assert.ok(!ids(r).includes("environment/expensive-effects"));
  });
  // A small level: the world rule is quiet, so SDFGI counts here.
  withProject({ "main.tscn": scene.replace(", 400, 0, 0)", ", 4, 0, 0)") }, {}, (dir) => assert.ok(ids(run(dir)).includes("environment/expensive-effects")));
});

test("environment: the fallback default_environment counts as an environment in use", () => {
  const files = { "main.tscn": tscn({ nodes: ['[node name="Main" type="Node3D"]'] }), "default_env.tres": '[gd_resource type="Environment" format=3]\n\n[resource]\nssr_enabled = true\nvolumetric_fog_enabled = true\n' };
  withProject(files, { settings: '[rendering]\n\nenvironment/defaults/default_environment="res://default_env.tres"\n' }, (dir) => {
    const r = run(dir);
    const envs = environmentsInUse(r.project, r.world);
    assert.equal(envs.length, 1);
    assert.equal(envs[0].users[0].setting, "rendering/environment/defaults/default_environment");
    assert.ok(ids(r).includes("environment/expensive-effects"));
  });
});

test("environment/volumetric-fog-resolution: a raised froxel buffer with volumetric fog on", () => {
  const fog = { "main.tscn": envScene(["volumetric_fog_enabled = true"]) };
  const raised = "[rendering]\n\nenvironment/volumetric_fog/volume_size=128\nenvironment/volumetric_fog/volume_depth=128\n";
  withProject(fog, { settings: raised }, (dir) => {
    const f = find(run(dir), "environment/volumetric-fog-resolution");
    assert.ok(f);
    assert.equal(f.severity, "medium");
    assert.equal(f.metric.froxels, 128 * 128 * 128);
    assert.equal(f.metric.times_default, 8);
    assert.equal(f.evidence[0].setting, "rendering/environment/volumetric_fog/volume_size");
  });
  // Defaults, a small raise, fog off, or the tiers installed: quiet.
  withProject(fog, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject(fog, { settings: "[rendering]\n\nenvironment/volumetric_fog/volume_size=72\n" }, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": envScene(["fog_enabled = true"]) }, { settings: raised }, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ ...fog, "addons/gameoptimizer/go_quality.gd": "extends Node\n" }, { settings: raised }, (dir) => assert.deepEqual(ids(run(dir)), []));
});

test("environment/ssr-max-steps: long SSR marches, quiet at the default or with SSR off", () => {
  withProject({ "main.tscn": envScene(["ssr_enabled = true", "ssr_max_steps = 256"]) }, {}, (dir) => {
    const f = find(run(dir), "environment/ssr-max-steps");
    assert.ok(f);
    assert.equal(f.metric.max_steps, 256);
    assert.equal(f.fix, null);
  });
  withProject({ "main.tscn": envScene(["ssr_enabled = true", "ssr_max_steps = 128"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": envScene(["ssr_max_steps = 256"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
});

test("voxelGrid and voxelBytes follow VoxelGI::get_estimated_cell_size and the RD 3D textures", () => {
  assert.deepEqual(voxelGrid([20, 20, 20], 1), [128, 128, 128]);
  assert.deepEqual(voxelGrid([40, 10, 40], 3), [512, 128, 512]);
  assert.deepEqual(voxelGrid([100, 30, 10], 2), [256, 128, 32]);
  // 64³ cells: one byte of distance field plus RGBA8 over 7 mip levels.
  let mips = 0;
  for (let l = 0; l <= 6; l++) mips += (64 >> l) ** 3 * 4;
  assert.equal(voxelBytes([64, 64, 64], 0), 64 ** 3 + mips);
  assert.ok(voxelBytes([512, 512, 512], 3) > 700 * 1048576);
});

test("environment/voxelgi-subdiv-512: also when the parent scene overrides subdiv on an instanced VoxelGI", () => {
  const gi = (props) => tscn({ nodes: ['[node name="Room" type="Node3D"]', ['[node name="GI" type="VoxelGI" parent="."]', ...props].join("\n")] });
  const main = (extra = []) => tscn({ ext: [["1_c", "PackedScene", "room.tscn"]], nodes: ['[node name="Main" type="Node3D"]', '[node name="Room" parent="." instance=ExtResource("1_c")]', ...extra] });
  withProject({ "main.tscn": main(), "room.tscn": gi(["subdiv = 3", "size = Vector3(40, 10, 40)"]) }, {}, (dir) => {
    const f = find(run(dir), "environment/voxelgi-subdiv-512");
    assert.ok(f);
    assert.equal(f.evidence[0].cells, "512x128x512");
    assert.equal(f.evidence[0].node, "Room/GI");
    assert.equal(f.evidence[0].file, "room.tscn");
    assert.equal(f.evidence[0].baked, false);
  });
  withProject({ "main.tscn": main(['[node name="GI" parent="Room"]\nsubdiv = 3']), "room.tscn": gi([]) }, {}, (dir) => assert.ok(ids(run(dir)).includes("environment/voxelgi-subdiv-512")));
  withProject({ "main.tscn": main(['[node name="GI" parent="Room"]\nsubdiv = 1']), "room.tscn": gi(["subdiv = 3"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": main(), "room.tscn": gi(["subdiv = 2"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": main(), "room.tscn": gi([]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
});

// ---- physics --------------------------------------------------------------------------------------------------------

const body = (type, props = []) => tscn({ nodes: [[`[node name="Body" type="${type}"]`, ...props].join("\n")] });

test("physics/continuous-cd-on-many: many CCD rigid bodies, quiet when few or when the instances turn it off", () => {
  withProject({ "main.tscn": placed(40), "child.tscn": body("RigidBody3D", ["continuous_cd = true"]) }, {}, (dir) => {
    const f = find(run(dir), "physics/continuous-cd-on-many");
    assert.ok(f);
    assert.equal(f.metric.bodies, 40);
    assert.deepEqual(f.evidence[0], { file: "child.tscn", type: "RigidBody3D", count: 40, example: "C0" });
  });
  withProject({ "main.tscn": placed(MANY.ccd - 1), "child.tscn": body("RigidBody3D", ["continuous_cd = true"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": placed(40, ["continuous_cd = false"]), "child.tscn": body("RigidBody3D", ["continuous_cd = true"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": placed(40), "child.tscn": body("RigidBody3D") }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  // 2D: continuous_cd is a CCDMode.
  withProject({ "main.tscn": placed(40), "child.tscn": body("RigidBody2D", ["continuous_cd = 2"]) }, {}, (dir) => assert.equal(find(run(dir), "physics/continuous-cd-on-many").evidence[0].mode, "cast_shape"));
  withProject({ "main.tscn": placed(40), "child.tscn": body("RigidBody2D", ["continuous_cd = 0"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
});

test("physics/areas-monitor-and-monitorable: only a large count of default areas", () => {
  withProject({ "main.tscn": placed(MANY.areas), "child.tscn": body("Area3D") }, {}, (dir) => {
    const f = find(run(dir), "physics/areas-monitor-and-monitorable");
    assert.ok(f);
    assert.equal(f.severity, "low");
    assert.match(f.detail, /monitorable = false/);
  });
  withProject({ "main.tscn": placed(MANY.areas - 1), "child.tscn": body("Area2D") }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": placed(MANY.areas), "child.tscn": body("Area3D", ["monitorable = false"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": placed(MANY.areas, ["monitoring = false"]), "child.tscn": body("Area3D") }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
});

test("physics/masks-all-layers: full masks in a scene that uses several layers", () => {
  const withLayer2 = (n) => placed(n).replace('[node name="C0"', '[node name="Wall" type="StaticBody3D" parent="."]\ncollision_layer = 2\n\n[node name="C0"');
  withProject({ "main.tscn": withLayer2(40), "child.tscn": body("CharacterBody3D", ["collision_mask = 4294967295"]) }, {}, (dir) => {
    const f = find(run(dir), "physics/masks-all-layers");
    assert.ok(f);
    assert.equal(f.metric.objects, 40);
    assert.equal(f.metric.layers_used, 2);
  });
  // Everything on layer 1: a full mask pairs with nothing more than mask 1 would.
  withProject({ "main.tscn": placed(40), "child.tscn": body("CharacterBody3D", ["collision_mask = 4294967295"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": withLayer2(40), "child.tscn": body("CharacterBody3D", ["collision_mask = 3"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
});

test("navigation/many-avoidance-agents: many agents with avoidance, quiet without", () => {
  const npc = (props) => tscn({ nodes: ['[node name="Npc" type="CharacterBody3D"]', ['[node name="Agent" type="NavigationAgent3D" parent="."]', ...props].join("\n")] });
  withProject({ "main.tscn": placed(40), "child.tscn": npc(["avoidance_enabled = true"]) }, {}, (dir) => {
    const f = find(run(dir), "navigation/many-avoidance-agents");
    assert.ok(f);
    assert.equal(f.evidence[0].example, "C0/Agent");
  });
  withProject({ "main.tscn": placed(40), "child.tscn": npc([]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  // The level turns avoidance off on each placed copy: quiet.
  const off = tscn({ ext: [["1_c", "PackedScene", "child.tscn"]], nodes: ['[node name="Main" type="Node3D"]', ...Array.from({ length: 40 }, (_, i) => [`[node name="C${i}" parent="." instance=ExtResource("1_c")]`, `[node name="Agent" parent="C${i}"]\navoidance_enabled = false`]).flat()] });
  withProject({ "main.tscn": off, "child.tscn": npc(["avoidance_enabled = true"]) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
});

test("navigation scripts: bakes in per-frame code and on the main thread", () => {
  const files = {
    "main.tscn": tscn({ nodes: ['[node name="Main" type="Node3D"]'] }),
    "level.gd": "extends Node3D\n\nvar dirty := false\n\nfunc _ready() -> void:\n\t$Region.bake_navigation_mesh(false)\n\tNavigationServer3D.bake_from_source_geometry_data(mesh, data)\n\n\nfunc _physics_process(_delta: float) -> void:\n\tif dirty:\n\t\trebake()\n\n\nfunc rebake() -> void:\n\t$Region.bake_navigation_mesh()\n\tdirty = false\n",
    "ok.gd": "extends Node3D\n\nfunc _ready() -> void:\n\t$Region.bake_navigation_mesh()\n\tNavigationServer3D.bake_from_source_geometry_data_async(mesh, data)\n\t# bake_navigation_mesh(false) in a comment\n\tprint(\"bake_navigation_mesh(false)\")\n",
    "addons/tool/tool.gd": "extends Node\n\nfunc _process(_d):\n\t$R.bake_navigation_mesh(false)\n",
  };
  withProject(files, {}, (dir) => {
    const r = run(dir);
    const hot = find(r, "navigation/bake-per-frame");
    assert.ok(hot);
    assert.deepEqual(hot.evidence.map((e) => [e.file, e.func]), [["level.gd", "rebake"]]);
    const main = find(r, "navigation/bake-on-main-thread");
    assert.ok(main);
    assert.deepEqual(main.evidence.map((e) => e.line), [6, 7]);
    assert.ok(main.evidence.every((e) => e.file === "level.gd"));
  });
  withProject({ "main.tscn": files["main.tscn"], "ok.gd": files["ok.gd"] }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
});

// ---- animation ------------------------------------------------------------------------------------------------------

test("animation/off-screen: many live mixers without a screen enabler", () => {
  const npc = (extra = [], tree = ['[node name="Tree" type="AnimationTree" parent="."]']) => tscn({ nodes: ['[node name="Npc" type="Node3D"]', ...tree, ...extra] });
  withProject({ "main.tscn": placed(20), "child.tscn": npc() }, {}, (dir) => {
    const f = find(run(dir), "animation/off-screen");
    assert.ok(f);
    assert.equal(f.metric.mixers, 20);
    assert.equal(f.evidence[0].type, "AnimationTree");
  });
  // A VisibleOnScreenEnabler3D in the character scene switches its parent: quiet.
  withProject({ "main.tscn": placed(20), "child.tscn": npc(['[node name="OnScreen" type="VisibleOnScreenEnabler3D" parent="."]']) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  // An enabler aimed at another node does not cover the tree.
  withProject({ "main.tscn": placed(20), "child.tscn": npc(['[node name="Other" type="Node3D" parent="."]', '[node name="OnScreen" type="VisibleOnScreenEnabler3D" parent="Other"]\nenable_node_path = NodePath(".")']) }, {}, (dir) => assert.ok(ids(run(dir)).includes("animation/off-screen")));
  // Players that do not autoplay, inactive trees and manual mode are not processing on their own.
  withProject({ "main.tscn": placed(20), "child.tscn": npc([], ['[node name="Player" type="AnimationPlayer" parent="."]']) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": placed(20), "child.tscn": npc([], ['[node name="Player" type="AnimationPlayer" parent="."]\nautoplay = &"idle"']) }, {}, (dir) => assert.ok(ids(run(dir)).includes("animation/off-screen")));
  withProject({ "main.tscn": placed(20, ["process_mode = 4"]), "child.tscn": npc() }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": placed(20), "child.tscn": npc([], ['[node name="Tree" type="AnimationTree" parent="."]\ncallback_mode_process = 2']) }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
  withProject({ "main.tscn": placed(MANY.mixers - 1), "child.tscn": npc() }, {}, (dir) => assert.deepEqual(ids(run(dir)), []));
});

// ---- the scene walker -----------------------------------------------------------------------------------------------

test("eachNode: nested instances take the outermost override, inherited scenes their own", () => {
  const files = {
    "main.tscn": tscn({ ext: [["1_m", "PackedScene", "mid.tscn"]], nodes: ['[node name="Main" type="Node3D"]', '[node name="Mid" parent="." instance=ExtResource("1_m")]', '[node name="Leaf" parent="Mid/Inner"]\nmonitoring = false'] }),
    "mid.tscn": tscn({ ext: [["1_l", "PackedScene", "leaf.tscn"]], nodes: ['[node name="Mid" type="Node3D"]', '[node name="Inner" parent="." instance=ExtResource("1_l")]\nmonitorable = false', '[node name="Leaf" parent="Inner"]\nmonitoring = true\ngravity = 3.0'] }),
    "leaf.tscn": tscn({ nodes: ['[node name="Inner" type="Node3D"]', '[node name="Leaf" type="Area3D" parent="."]\ngravity = 1.0'] }),
    "inherited.tscn": tscn({ ext: [["1_b", "PackedScene", "leaf.tscn"]], nodes: ['[node name="Inner" instance=ExtResource("1_b")]', '[node name="Leaf" parent="."]\ngravity = 5.0', '[node name="Extra" type="Area2D" parent="."]'] }),
  };
  withProject(files, {}, (dir) => {
    const world = new World(new Project(dir));
    const seen = [];
    eachNode(world, "main.tscn", (n) => seen.push({ type: n.type, path: n.path, file: n.file, monitoring: n.prop("monitoring"), gravity: n.prop("gravity") }));
    assert.deepEqual(seen, [
      { type: "Node3D", path: ".", file: "main.tscn", monitoring: undefined, gravity: undefined },
      { type: "Node3D", path: "Mid", file: "mid.tscn", monitoring: undefined, gravity: undefined },
      { type: "Node3D", path: "Mid/Inner", file: "leaf.tscn", monitoring: undefined, gravity: undefined },
      { type: "Area3D", path: "Mid/Inner/Leaf", file: "leaf.tscn", monitoring: false, gravity: 3 },
    ]);
    const inh = [];
    eachNode(world, "inherited.tscn", (n) => inh.push([n.type, n.path, n.prop("gravity")]));
    assert.deepEqual(inh, [["Node3D", ".", undefined], ["Area3D", "Leaf", 5], ["Area2D", "Extra", undefined]]);
  });
});

// ---- explain --------------------------------------------------------------------------------------------------------

test("explain: the environment and physics-at-scale topics are merged and new", () => {
  assert.deepEqual(Object.keys(ENV_EXPLAIN), ["environment"]);
  assert.deepEqual(Object.keys(PHYS_EXPLAIN), ["physics-at-scale"]);
  assert.equal(EXPLAIN.environment, ENV_EXPLAIN.environment);
  assert.equal(EXPLAIN["physics-at-scale"], PHYS_EXPLAIN["physics-at-scale"]);
  assert.notEqual(EXPLAIN.physics, PHYS_EXPLAIN["physics-at-scale"]); // the existing topic stays
  assert.equal(call("optimizer_explain", { topic: "environment/volumetric-fog-resolution" }).title, ENV_EXPLAIN.environment.title);
  assert.equal(call("optimizer_explain", { topic: "navigation/bake-per-frame" }).title, PHYS_EXPLAIN["physics-at-scale"].title);
  assert.equal(call("optimizer_explain", { topic: "physics-at-scale" }).title, PHYS_EXPLAIN["physics-at-scale"].title);
});
