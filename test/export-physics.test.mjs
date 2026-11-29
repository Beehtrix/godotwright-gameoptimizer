// Export presets (shader baker, binary scripts) and physics feel (interpolation, the step cap, cameras that follow
// bodies): each rule speaks on a project that has the problem and stays quiet on one that does it right; each fix
// is exact, idempotent and undone byte for byte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Project } from "../src/project.mjs";
import { audit } from "../src/audit.mjs";
import { Transaction } from "../src/journal.mjs";
import { parseSections } from "../src/godot/tscn.mjs";
import { analyze as analyzeExport, presetIssues, EXPLAIN as EXPORT_EXPLAIN } from "../src/analyze/export.mjs";
import { recommendedMaxSteps, interpolationSupport, FEEL_EXPLAIN, EXPLAIN as PHYS_EXPLAIN, MANY } from "../src/analyze/physics.mjs";
import { fixExport } from "../src/fix/export.mjs";
import { fixPhysics } from "../src/fix/physics.mjs";
import { EXPLAIN, resolveExplain } from "../src/explain.mjs";
import { call, snapshot, read, demo } from "./helpers.mjs";
import { spawnSync } from "node:child_process";
import { findGodot } from "../src/bench.mjs";

// ---- fixtures -------------------------------------------------------------------------------------------------------

function project(files, { version = "4.5", renderer = "Forward Plus", settings = "", features = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-exphys-"));
  const feat = features ? `config/features=PackedStringArray("${version}", "${renderer}")\n` : "";
  const all = { "project.godot": `config_version=5\n\n[application]\n\nconfig/name="T"\nrun/main_scene="res://main.tscn"\n${feat}\n${settings}`, ...files };
  for (const [p, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const withProject = (files, opts, fn) => {
  const d = project(files, opts);
  try {
    return fn(d.dir);
  } finally {
    d.cleanup();
  }
};

const ids = (findings) => findings.map((f) => f.id);
const auditIds = (dir) => ids(audit(dir).findings);
const find = (dir, id) => audit(dir).findings.filter((f) => f.id === id);

/** One [preset.N] with its options, as the 4.5 editor writes them (keys in the editor's order). */
function preset(i, { name, platform, mode = 2, baker = false, dedicated = false, options = true, extra = [] } = {}) {
  const head = [`[preset.${i}]`, "", `name="${name}"`, `platform="${platform}"`, "runnable=true", "advanced_options=false", `dedicated_server=${dedicated}`, 'custom_features=""', 'export_filter="all_resources"', 'include_filter=""', 'exclude_filter=""', 'export_path=""', "patches=PackedStringArray()", 'encryption_include_filters=""', 'encryption_exclude_filters=""', "seed=0", "encrypt_pck=false", "encrypt_directory=false", ...(mode === null ? [] : [`script_export_mode=${mode}`]), ""];
  if (!options) return head.join("\n");
  const opts = [`[preset.${i}.options]`, "", 'custom_template/debug=""', 'custom_template/release=""', "debug/export_console_wrapper=1", "binary_format/embed_pck=false", "texture_format/s3tc_bptc=true", "texture_format/etc2_astc=false", ...(baker === null ? [] : [`shader_baker/enabled=${baker}`]), ...extra, ""];
  return [...head, ...opts].join("\n");
}
const presets = (...list) => list.map((p, i) => preset(i, p)).join("\n");
const WIN = { name: "Windows Desktop", platform: "Windows Desktop" };
const LINUX = { name: "Linux", platform: "Linux" };
const ANDROID = { name: "Android", platform: "Android" };
const WEB = { name: "Web", platform: "Web" };

// ---- export/shader-baker-off --------------------------------------------------------------------------------------

test("export/shader-baker-off: one finding per preset that runs Forward+ or Mobile on 4.5+, naming the preset and the line", () => {
  withProject({ "export_presets.cfg": presets(WIN, ANDROID, WEB, { ...LINUX, baker: true }) }, {}, (dir) => {
    const list = find(dir, "export/shader-baker-off");
    assert.deepEqual(list.map((f) => f.preset), ["Windows Desktop", "Android"]); // Web has no baker; Linux has it on
    const [win, android] = list;
    assert.equal(win.severity, "medium");
    assert.match(win.title, /"Windows Desktop"/);
    assert.match(win.detail, /Forward\+/);
    assert.match(android.detail, /Mobile/); // Android runs rendering_method.mobile, default mobile
    assert.deepEqual(win.fix, { fix: "export" });
    const text = read(dir, "export_presets.cfg");
    assert.equal(text.split("\n")[win.evidence[0].line - 1], "shader_baker/enabled=false");
    assert.deepEqual({ ...win.evidence[0], line: 0 }, { file: "export_presets.cfg", preset: "Windows Desktop", platform: "Windows Desktop", line: 0, setting: "shader_baker/enabled", now: false, set: true });
  });
});

test("export/shader-baker-off: quiet without presets, before 4.5, on Compatibility, for a dedicated server and when on", () => {
  withProject({}, {}, (dir) => assert.ok(!auditIds(dir).some((id) => id.startsWith("export/"))));
  withProject({ "export_presets.cfg": presets(WIN) }, { version: "4.4" }, (dir) => assert.ok(!auditIds(dir).includes("export/shader-baker-off")));
  withProject({ "export_presets.cfg": presets(WIN, ANDROID) }, { renderer: "GL Compatibility", settings: '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\nrenderer/rendering_method.mobile="gl_compatibility"\n' }, (dir) =>
    assert.ok(!auditIds(dir).includes("export/shader-baker-off")),
  );
  // Desktop on Compatibility, Android on Mobile: only Android.
  withProject({ "export_presets.cfg": presets(WIN, ANDROID) }, { settings: '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n' }, (dir) => assert.deepEqual(find(dir, "export/shader-baker-off").map((f) => f.preset), ["Android"]));
  withProject({ "export_presets.cfg": presets({ ...LINUX, dedicated: true }) }, {}, (dir) => assert.ok(!auditIds(dir).includes("export/shader-baker-off")));
  withProject({ "export_presets.cfg": presets({ ...WIN, baker: true }, { ...ANDROID, baker: true }) }, {}, (dir) => assert.ok(!auditIds(dir).some((id) => id.startsWith("export/"))));
});

test("export/shader-baker-off: a project without a version counts as 4.5+ only when its presets carry the key", () => {
  withProject({ "export_presets.cfg": presets(WIN) }, { features: false }, (dir) => assert.equal(find(dir, "export/shader-baker-off").length, 1));
  withProject({ "export_presets.cfg": presets({ ...WIN, baker: null }) }, { features: false }, (dir) => assert.equal(find(dir, "export/shader-baker-off").length, 0));
  // With a version, a missing key is the default (off).
  withProject({ "export_presets.cfg": presets({ ...WIN, baker: null }) }, { version: "4.7" }, (dir) => assert.equal(find(dir, "export/shader-baker-off")[0].evidence[0].now, false));
});

// ---- export/scripts-as-text ----------------------------------------------------------------------------------------

test("export/scripts-as-text: script_export_mode=0 on 4.3+ is a low finding; binary tokens, the default and 4.2 are quiet", () => {
  withProject({ "export_presets.cfg": presets({ ...WIN, mode: 0, baker: true }, { ...WEB, mode: 0 }) }, { version: "4.3" }, (dir) => {
    const list = find(dir, "export/scripts-as-text");
    assert.deepEqual(list.map((f) => f.preset), ["Windows Desktop", "Web"]);
    assert.equal(list[0].severity, "low");
    assert.equal(read(dir, "export_presets.cfg").split("\n")[list[0].evidence[0].line - 1], "script_export_mode=0");
    assert.ok(!auditIds(dir).includes("export/shader-baker-off"), "4.3 has no shader baker");
  });
  for (const mode of [1, 2, null]) withProject({ "export_presets.cfg": presets({ ...WEB, mode }) }, { version: "4.3" }, (dir) => assert.ok(!auditIds(dir).includes("export/scripts-as-text"), String(mode)));
  withProject({ "export_presets.cfg": presets({ ...WEB, mode: 0 }) }, { version: "4.2" }, (dir) => assert.ok(!auditIds(dir).includes("export/scripts-as-text")));
});

// ---- the export fix ------------------------------------------------------------------------------------------------

test("export fix: dry run, apply (only its keys, other sections byte for byte), second run, undo byte for byte", () => {
  const multiline = ['ssh_remote_deploy/run_script="#!/usr/bin/env bash', "export DISPLAY=:0", "[not a section]", '\\"{temp_dir}/{exe_name}\\" {cmd_args}"'];
  const text = presets({ ...WIN, mode: 0, extra: multiline }, { ...WEB, mode: 1 }, { ...ANDROID, baker: true });
  withProject({ "export_presets.cfg": text }, {}, (dir) => {
    const before = snapshot(dir);
    const dry = call("optimizer_fix", { project: dir, fix: "export", dry_run: true });
    assert.deepEqual(dry.files_changed, ["export_presets.cfg"]);
    assert.deepEqual(dry.result.presets, [{ preset: "Windows Desktop", platform: "Windows Desktop", from: { script_export_mode: 0, "shader_baker/enabled": false }, set: { script_export_mode: 2, "shader_baker/enabled": true } }]);
    assert.deepEqual(snapshot(dir), before, "a dry run writes nothing");

    const r = call("optimizer_fix", { project: dir, fix: "export" });
    assert.ok(r.journal);
    const after = read(dir, "export_presets.cfg");
    const a = text.split("\n");
    const b = after.split("\n");
    assert.equal(a.length, b.length);
    const diff = a.map((l, i) => (l === b[i] ? null : [l, b[i]])).filter(Boolean);
    assert.deepEqual(diff, [["script_export_mode=0", "script_export_mode=2"], ["shader_baker/enabled=false", "shader_baker/enabled=true"]]);
    // Sections the fix did not touch are their original bytes.
    const raw = (t) => parseSections(t, { ini: true }).map((s) => s.raw);
    const [ra, rb] = [raw(text), raw(after)];
    for (let i = 0; i < ra.length; i++) if (!/^\[preset\.0(\.options)?\]/.test(ra[i])) assert.equal(rb[i], ra[i]);
    assert.ok(!auditIds(dir).some((id) => id.startsWith("export/")));

    const again = snapshot(dir);
    const second = call("optimizer_fix", { project: dir, fix: "export" });
    assert.deepEqual(second.files_changed, []);
    assert.deepEqual(second.result.presets, []);
    assert.deepEqual(snapshot(dir), again, "second run changes nothing");

    const u = call("optimizer_undo", { project: dir, id: r.journal });
    assert.equal(u.undone, r.journal);
    assert.deepEqual(snapshot(dir), before);
  });
});

test("export fix: preset picks one preset; an unknown preset or a missing file is an error that writes nothing", () => {
  withProject({ "export_presets.cfg": presets({ ...WIN, mode: 0 }, LINUX) }, {}, (dir) => {
    const r = call("optimizer_fix", { project: dir, fix: "export", preset: "Linux" });
    assert.deepEqual(r.result.presets.map((p) => [p.preset, Object.keys(p.set)]), [["Linux", ["shader_baker/enabled"]]]);
    const issues = presetIssues(new Project(dir));
    assert.deepEqual(issues.presets.map((p) => [p.name, p.baker, p.scripts]), [["Windows Desktop", true, true], ["Linux", false, false]]);
    const before = snapshot(dir);
    assert.throws(() => call("optimizer_fix", { project: dir, fix: "export", preset: "Switch" }), /No export preset named "Switch".*"Windows Desktop", "Linux"/);
    assert.deepEqual(snapshot(dir), before);
  });
  withProject({}, {}, (dir) => assert.throws(() => call("optimizer_fix", { project: dir, fix: "export" }), /No export_presets\.cfg/));
});

test("export fix: a CRLF file stays CRLF, and a preset without an options section gets one", () => {
  const text = presets({ ...WIN, mode: 0 }).replace(/\n/g, "\r\n");
  withProject({ "export_presets.cfg": text }, {}, (dir) => {
    call("optimizer_fix", { project: dir, fix: "export" });
    const after = read(dir, "export_presets.cfg");
    assert.ok(!/[^\r]\n/.test(after), "only CRLF line endings");
    assert.equal(after.replace("script_export_mode=2", "script_export_mode=0").replace("shader_baker/enabled=true", "shader_baker/enabled=false"), text);
  });
  withProject({ "export_presets.cfg": preset(0, { ...WIN, options: false }) + "\n" + preset(1, LINUX) }, {}, (dir) => {
    const before = snapshot(dir);
    const r = call("optimizer_fix", { project: dir, fix: "export" });
    assert.deepEqual(r.result.presets.map((p) => p.preset), ["Windows Desktop", "Linux"]);
    const sections = parseSections(read(dir, "export_presets.cfg"), { ini: true }).map((s) => s.tag);
    assert.deepEqual(sections, ["preset.0", "preset.0.options", "preset.1", "preset.1.options"]);
    assert.ok(!auditIds(dir).includes("export/shader-baker-off"));
    call("optimizer_undo", { project: dir });
    assert.deepEqual(snapshot(dir), before);
  });
});

test("export fix: through a transaction it writes nothing else, and only what the rules flag", () => {
  withProject({ "export_presets.cfg": presets(WEB, { ...WIN, baker: true }) }, {}, (dir) => {
    const p = new Project(dir);
    const tx = new Transaction(p, "export", { dryRun: true });
    assert.deepEqual(fixExport(p, tx), { presets: [] });
    assert.equal(tx.size, 0);
    assert.deepEqual(analyzeExport(p), []);
  });
});

// ---- settings/physics-interpolation-off ----------------------------------------------------------------------------

const gd = (...lines) => lines.join("\n") + "\n";
const player3d = gd("extends CharacterBody3D", "", "func _physics_process(delta: float) -> void:", "\tvelocity.x = Input.get_axis(\"ui_left\", \"ui_right\") * 5.0", "\tmove_and_slide()");
const player2d = gd("extends CharacterBody2D", "", "func _physics_process(delta: float) -> void:", "\t_step(delta)", "", "func _step(delta: float) -> void:", "\tposition.x += 100.0 * delta");
const INTERP_ID = "settings/physics-interpolation-off";

test("settings/physics-interpolation-off: bodies moved in _physics_process (or a helper it calls) at 60 ticks", () => {
  withProject({ "player.gd": player3d, "hero.gd": player2d }, {}, (dir) => {
    const [f] = find(dir, INTERP_ID);
    assert.equal(f.severity, "medium");
    assert.equal(f.risk, "gameplay");
    assert.deepEqual(f.fix, { fix: "physics" });
    assert.deepEqual(f.evidence.map((e) => [e.file, e.line, e.func]).sort(), [["hero.gd", 7, "_step"], ["player.gd", 5, "_physics_process"]]);
    assert.match(f.detail, /reset_physics_interpolation\(\)/);
    assert.match(f.title, /2 scripts move/);
    const plan = audit(dir).plan.steps.find((s) => s.args.fix === "physics");
    assert.deepEqual(plan.settles, [INTERP_ID]);
    assert.equal(plan.risk, "gameplay");
    assert.ok(!plan.cli.includes("--max-steps") && !plan.cli.includes("--no-interpolation"));
  });
  // A move in a declaration still moves.
  const collide = gd("extends CharacterBody2D", "", "func _physics_process(delta: float) -> void:", "\tvar hit := move_and_collide(velocity * delta)");
  withProject({ "ball.gd": collide }, {}, (dir) => assert.deepEqual(find(dir, INTERP_ID)[0].evidence.map((e) => e.line), [4]));
});

test("settings/physics-interpolation-off: quiet when on (in settings or code), at 120 ticks, before 4.3, and for 3D on 4.3", () => {
  const on = (s) => ({ settings: `[physics]\n\n${s}\n` });
  withProject({ "player.gd": player3d }, on("common/physics_interpolation=true"), (dir) => assert.ok(!auditIds(dir).includes(INTERP_ID)));
  withProject({ "player.gd": player3d }, on("common/physics_ticks_per_second=120"), (dir) => assert.ok(!auditIds(dir).includes(INTERP_ID)));
  withProject({ "player.gd": player3d, "boot.gd": gd("extends Node", "", "func _ready() -> void:", "\tget_tree().physics_interpolation = true") }, {}, (dir) => assert.ok(!auditIds(dir).includes(INTERP_ID)));
  withProject({ "player.gd": player3d, "hero.gd": player2d }, { version: "4.2" }, (dir) => assert.ok(!auditIds(dir).includes(INTERP_ID)));
  withProject({ "player.gd": player3d }, { version: "4.3" }, (dir) => assert.ok(!auditIds(dir).includes(INTERP_ID), "4.3 has no 3D interpolation"));
  withProject({ "player.gd": player3d, "hero.gd": player2d }, { version: "4.3" }, (dir) => {
    const [f] = find(dir, INTERP_ID);
    assert.deepEqual(f.evidence.map((e) => e.file), ["hero.gd"]);
    assert.match(f.detail, /interpolates 2D only/);
  });
  // Moving in _process, a local named position, comparisons, comments and strings are not physics moves.
  const idle = gd(
    "extends Node3D",
    "",
    "func _process(delta: float) -> void:",
    "\tposition.x += delta",
    "",
    "func _physics_process(_delta: float) -> void:",
    "\tvar position := Vector3.ZERO",
    "\tif global_position == position:",
    "\t\tprint(\"move_and_slide()\") # move_and_slide()",
  );
  withProject({ "idle.gd": idle }, {}, (dir) => assert.ok(!auditIds(dir).includes(INTERP_ID)));
  assert.deepEqual(interpolationSupport({ engineVersion: "4.3", settingsSections: [] }), { d2: true, d3: false });
  assert.deepEqual(interpolationSupport({ engineVersion: "4.4", settingsSections: [] }), { d2: true, d3: true });
  assert.deepEqual(interpolationSupport({ engineVersion: "4.2", settingsSections: [] }), { d2: false, d3: false });
});

// ---- physics/step-spiral -------------------------------------------------------------------------------------------

/** A main scene with `count` instances of crate.tscn (a body of the given type with the extra lines). */
function crates(count, { type = "RigidBody3D", props = [], over = [] } = {}) {
  const nodes = ['[gd_scene load_steps=2 format=3]', "", '[ext_resource type="PackedScene" path="res://crate.tscn" id="1"]', "", '[node name="Main" type="Node3D"]', ""];
  for (let i = 0; i < count; i++) nodes.push(`[node name="C${i}" parent="." instance=ExtResource("1")]`, ...over, "");
  return { "main.tscn": nodes.join("\n"), "crate.tscn": ['[gd_scene format=3]', "", `[node name="Crate" type="${type}"]`, ...props, ""].join("\n") };
}
const SPIRAL = "physics/step-spiral";

test("physics/step-spiral: many moving bodies with the default cap of 8; the cap the fix writes keeps 20 fps real", () => {
  assert.deepEqual([30, 60, 90, 120, 144, 240].map(recommendedMaxSteps), [2, 3, 5, 6, 8, 12]);
  withProject(crates(MANY.moving), {}, (dir) => {
    const [f] = find(dir, SPIRAL);
    assert.equal(f.severity, "low");
    assert.equal(f.risk, "gameplay");
    assert.deepEqual(f.metric, { bodies: MANY.moving, ticks: 60, max_steps: 8, recommended: 3 });
    assert.deepEqual(f.evidence[0], { file: "crate.tscn", type: "RigidBody3D", count: MANY.moving, example: "C0" });
    assert.deepEqual(f.fix, { fix: "physics", interpolation: false, max_steps: 3 }); // nothing asks for interpolation
    const step = audit(dir).plan.steps.find((s) => s.args.fix === "physics");
    assert.match(step.cli, /--no-interpolation --max-steps 3$/);
  });
  withProject(crates(MANY.moving, { type: "CharacterBody2D" }), { settings: "[physics]\n\ncommon/physics_ticks_per_second=90\n" }, (dir) => assert.equal(find(dir, SPIRAL)[0].metric.recommended, 5));
});

test("physics/step-spiral: quiet with fewer bodies, frozen ones, a cap already set, or a tick rate the default suits", () => {
  withProject(crates(MANY.moving - 1), {}, (dir) => assert.ok(!auditIds(dir).includes(SPIRAL)));
  withProject(crates(MANY.moving, { props: ["freeze = true"] }), {}, (dir) => assert.ok(!auditIds(dir).includes(SPIRAL)));
  withProject(crates(MANY.moving, { over: ["freeze = true"] }), {}, (dir) => assert.ok(!auditIds(dir).includes(SPIRAL)), "frozen by the placing scene");
  withProject(crates(MANY.moving, { type: "StaticBody3D" }), {}, (dir) => assert.ok(!auditIds(dir).includes(SPIRAL)));
  withProject(crates(MANY.moving), { settings: "[physics]\n\ncommon/max_physics_steps_per_frame=4\n" }, (dir) => assert.ok(!auditIds(dir).includes(SPIRAL)));
  withProject(crates(MANY.moving), { settings: "[physics]\n\ncommon/physics_ticks_per_second=144\n" }, (dir) => assert.ok(!auditIds(dir).includes(SPIRAL)));
});

test("physics fix arguments: one set for every physics-feel finding, and an ignored finding drops its part", () => {
  const both = { ...crates(MANY.moving), "player.gd": player3d };
  withProject(both, {}, (dir) => {
    const a = audit(dir);
    for (const id of [INTERP_ID, SPIRAL]) assert.deepEqual(a.findings.find((f) => f.id === id).fix, { fix: "physics", max_steps: 3 });
    const step = a.plan.steps.find((s) => s.args.fix === "physics");
    assert.deepEqual(step.settles.sort(), [INTERP_ID, SPIRAL].sort());
    assert.match(step.cli, /fix physics \S+ --max-steps 3$/);
  });
  withProject({ ...both, "gameoptimizer.json": JSON.stringify({ ignore: [{ id: SPIRAL, reason: "networked physics" }] }) }, {}, (dir) => {
    const a = audit(dir);
    assert.ok(!ids(a.findings).includes(SPIRAL));
    assert.deepEqual(a.findings.find((f) => f.id === INTERP_ID).fix, { fix: "physics" });
  });
  withProject({ ...both, "gameoptimizer.json": JSON.stringify({ ignore: [{ id: INTERP_ID }] }) }, {}, (dir) => {
    assert.deepEqual(audit(dir).findings.find((f) => f.id === SPIRAL).fix, { fix: "physics", interpolation: false, max_steps: 3 });
  });
});

// ---- script/camera-follows-physics ---------------------------------------------------------------------------------

const CAMERA = "script/camera-follows-physics";
/** A main scene with a Player body (player.gd) and a Cam camera (cam.gd), with extra lines on the camera. */
function rig({ body = "CharacterBody3D", camera = "Camera3D", camProps = [], target = "CharacterBody3D", cam, player = player3d } = {}) {
  const scene = [
    "[gd_scene load_steps=3 format=3]",
    "",
    '[ext_resource type="Script" path="res://player.gd" id="1"]',
    '[ext_resource type="Script" path="res://cam.gd" id="2"]',
    "",
    `[node name="Main" type="${camera.endsWith("2D") ? "Node2D" : "Node3D"}"]`,
    "",
    `[node name="Player" type="${body}" parent="."]`,
    'script = ExtResource("1")',
    "",
    `[node name="Marker" type="${camera.endsWith("2D") ? "Node2D" : "Node3D"}" parent="."]`,
    "",
    `[node name="Cam" type="${camera}" parent="${target === "parent" ? "Player" : "."}"]`,
    'script = ExtResource("2")',
    ...camProps,
    "",
  ].join("\n");
  return { "main.tscn": scene, "player.gd": player, "cam.gd": cam };
}
const follow3d = (decl, expr = "target.global_position") => gd("extends Camera3D", "", decl, "", "func _process(_delta: float) -> void:", `\tglobal_position = ${expr} + Vector3(0, 2, 6)`);

test("script/camera-follows-physics: a Camera3D that copies a body's position in _process, by type, exported path, $path or get_parent()", () => {
  const cases = [
    ["typed", rig({ cam: follow3d("var target: CharacterBody3D") })],
    ["cast", rig({ cam: follow3d('@onready var target := $"../Player" as CharacterBody3D') })],
    ["exported", rig({ cam: follow3d("@export var target: Node3D"), camProps: ['target = NodePath("../Player")'] })],
    ["exported path", rig({ cam: follow3d("@export var target_path: NodePath\n@onready var target: Node3D = get_node(target_path)"), camProps: ['target_path = NodePath("../Player")'] })],
    ["$path", rig({ cam: follow3d('@onready var target = $"../Player"') })],
    ["parent", rig({ cam: follow3d("", "get_parent().global_position"), target: "parent" })],
    ["lerp", rig({ cam: gd("extends Camera3D", "@export var target: Node3D", "func _process(delta: float) -> void:", "\tglobal_position = global_position.lerp(target.global_position, delta * 4.0)"), camProps: ['target = NodePath("../Player")'] })],
  ];
  for (const [name, files] of cases) {
    withProject(files, {}, (dir) => {
      const [f] = find(dir, CAMERA);
      assert.ok(f, name);
      assert.equal(f.severity, "medium");
      assert.deepEqual([f.evidence[0].file, f.evidence[0].camera, f.evidence[0].body], ["cam.gd", "Camera3D", "CharacterBody3D"], name);
      assert.equal(f.fix, null, "3D needs a code change");
      assert.match(f.detail, /get_global_transform_interpolated\(\)/);
    });
  }
  // The body's own script moves a camera it holds.
  const holder = gd("extends CharacterBody3D", "@onready var cam: Camera3D = $Cam", "", "func _physics_process(_delta: float) -> void:", "\tmove_and_slide()", "", "func _process(_delta: float) -> void:", "\tcam.global_position = global_position + Vector3.UP * 2.0");
  withProject({ "player.gd": holder }, {}, (dir) => assert.deepEqual(find(dir, CAMERA)[0].evidence.map((e) => [e.file, e.line]), [["player.gd", 8]]));
});

test("script/camera-follows-physics: quiet with the interpolated transform, a target that is no body, in _physics_process, on 4.3 in 3D", () => {
  withProject(rig({ cam: follow3d("var target: CharacterBody3D", "target.get_global_transform_interpolated().origin") }), {}, (dir) => assert.ok(!auditIds(dir).includes(CAMERA)));
  withProject(rig({ cam: follow3d("@export var target: Node3D"), camProps: ['target = NodePath("../Marker")'] }), {}, (dir) => assert.ok(!auditIds(dir).includes(CAMERA)));
  withProject(rig({ cam: follow3d("@export var target: Node3D") }), {}, (dir) => assert.ok(!auditIds(dir).includes(CAMERA)), "no path set: unknown");
  withProject(rig({ cam: gd("extends Camera3D", "var target: CharacterBody3D", "func _physics_process(_delta: float) -> void:", "\tglobal_position = target.global_position") }), {}, (dir) => assert.ok(!auditIds(dir).includes(CAMERA)));
  withProject(rig({ cam: gd("extends Node3D", "var target: CharacterBody3D", "func _process(_delta: float) -> void:", "\tglobal_position = target.global_position") }), {}, (dir) => assert.ok(!auditIds(dir).includes(CAMERA)), "not a camera");
  withProject(rig({ cam: follow3d("var target: CharacterBody3D") }), { version: "4.3" }, (dir) => assert.ok(!auditIds(dir).includes(CAMERA)));
});

test("script/camera-follows-physics: a Camera2D speaks only while interpolation is off, and the physics fix settles it", () => {
  const cam2d = gd("extends Camera2D", "class_name FollowCam", "@export var target: Node2D", "", "func _process(_delta: float) -> void:", "\tglobal_position = target.global_position");
  const files = rig({ body: "CharacterBody2D", camera: "Camera2D", cam: cam2d, camProps: ['target = NodePath("../Player")'], player: player2d });
  withProject(files, {}, (dir) => {
    const [f] = find(dir, CAMERA);
    assert.deepEqual([f.evidence[0].camera, f.evidence[0].body], ["Camera2D", "CharacterBody2D"]);
    assert.deepEqual(f.fix, { fix: "physics" });
    const before = snapshot(dir);
    const r = call("optimizer_fix", { project: dir, fix: "physics" });
    assert.deepEqual(r.result.settings.map((s) => [s.setting, s.to]), [["physics/common/physics_interpolation", true]]);
    assert.ok(!auditIds(dir).includes(CAMERA) && !auditIds(dir).includes(INTERP_ID));
    call("optimizer_undo", { project: dir, id: r.journal });
    assert.deepEqual(snapshot(dir), before);
  });
  // A camera script that extends a class_name camera.
  const sub = { ...files, "cam.gd": gd("extends FollowCam"), "follow_cam.gd": cam2d };
  withProject(sub, { settings: "[physics]\n\ncommon/physics_interpolation=true\n" }, (dir) => assert.ok(!auditIds(dir).includes(CAMERA)));
});

// ---- the physics fix -----------------------------------------------------------------------------------------------

test("physics fix: dry run, apply (only its two lines), second run, undo byte for byte; a CRLF project.godot stays CRLF", () => {
  for (const crlf of [false, true]) {
    const files = { ...crates(MANY.moving), "player.gd": player3d };
    withProject(files, { settings: "[physics]\n\ncommon/physics_ticks_per_second=60\n\n[rendering]\n\nanti_aliasing/quality/msaa_3d=2\n" }, (dir) => {
      if (crlf) writeFileSync(join(dir, "project.godot"), read(dir, "project.godot").replace(/\n/g, "\r\n"));
      const original = read(dir, "project.godot");
      const before = snapshot(dir);
      const args = audit(dir).plan.steps.find((s) => s.args.fix === "physics").args;
      const dry = call("optimizer_fix", { ...args, dry_run: true });
      assert.deepEqual(dry.result.settings.map((s) => [s.setting, s.from, s.to]), [["physics/common/physics_interpolation", null, true], ["physics/common/max_physics_steps_per_frame", null, 3]]);
      assert.deepEqual(snapshot(dir), before);
      const r = call("optimizer_fix", args);
      assert.equal(r.result.risk, "gameplay");
      const after = read(dir, "project.godot");
      const eol = crlf ? "\r\n" : "\n";
      assert.equal(after, original.replace(`common/physics_ticks_per_second=60${eol}`, `common/physics_ticks_per_second=60${eol}common/physics_interpolation=true${eol}common/max_physics_steps_per_frame=3${eol}`));
      if (crlf) assert.ok(!/[^\r]\n/.test(after));
      assert.ok(!auditIds(dir).some((id) => id === INTERP_ID || id === SPIRAL));
      const again = snapshot(dir);
      assert.deepEqual(call("optimizer_fix", args).files_changed, []);
      assert.deepEqual(snapshot(dir), again);
      call("optimizer_undo", { project: dir, id: r.journal });
      assert.deepEqual(snapshot(dir), before);
    });
  }
});

test("physics fix: interpolation false leaves it, max_steps 8 removes the line, a bad max_steps or 4.2 interpolation writes nothing", () => {
  withProject({}, { settings: "[physics]\n\ncommon/max_physics_steps_per_frame=3\n" }, (dir) => {
    const p = new Project(dir);
    const tx = new Transaction(p, "physics", { dryRun: true });
    const r = fixPhysics(p, tx, { interpolation: false, maxSteps: 8 });
    assert.deepEqual(r.settings.map((s) => [s.setting, s.from, s.to]), [["physics/common/max_physics_steps_per_frame", 3, 8]]);
    assert.ok(!tx.writes.get("project.godot").includes("max_physics_steps_per_frame"));
    assert.ok(!tx.writes.get("project.godot").includes("physics_interpolation"));
    const same = new Transaction(p, "physics", { dryRun: true });
    assert.deepEqual(fixPhysics(p, same, { interpolation: false, maxSteps: 3 }).settings, []);
    assert.equal(same.size, 0);
    for (const bad of [0, 101, 2.5]) assert.match(fixPhysics(p, new Transaction(p, "physics", { dryRun: true }), { maxSteps: bad }).error, /whole number from 1 to 100/);
    const before = snapshot(dir);
    assert.throws(() => call("optimizer_fix", { project: dir, fix: "physics", max_steps: 0 }), /max_steps must be a whole number/);
    assert.deepEqual(snapshot(dir), before);
  });
  withProject({}, { version: "4.2" }, (dir) => {
    const p = new Project(dir);
    const tx = new Transaction(p, "physics", { dryRun: true });
    const r = fixPhysics(p, tx, {});
    assert.deepEqual(r.settings, []);
    assert.match(r.notes[0], /no physics interpolation/);
    assert.equal(tx.size, 0);
  });
  withProject({}, { version: "4.3" }, (dir) => assert.match(call("optimizer_fix", { project: dir, fix: "physics" }).result.notes[0], /2D only/));
});

// ---- explain -------------------------------------------------------------------------------------------------------

test("explain: export and physics-feel are topics; their finding ids resolve to them, physics-at-scale keeps its prefix", () => {
  assert.deepEqual(Object.keys(EXPORT_EXPLAIN), ["export", "physics-feel"]);
  assert.deepEqual(Object.keys(PHYS_EXPLAIN), ["physics-at-scale"]);
  assert.equal(EXPLAIN.export, EXPORT_EXPLAIN.export);
  assert.equal(EXPLAIN["physics-feel"], FEEL_EXPLAIN["physics-feel"]);
  for (const id of ["export/shader-baker-off", "export/scripts-as-text"]) assert.equal(resolveExplain(id), "export");
  for (const id of [INTERP_ID, SPIRAL, CAMERA]) assert.equal(resolveExplain(id), "physics-feel");
  assert.equal(resolveExplain("physics/continuous-cd-on-many"), "physics-at-scale");
  assert.equal(call("optimizer_explain", { topic: SPIRAL }).title, FEEL_EXPLAIN["physics-feel"].title);
  assert.equal(call("optimizer_explain", { topic: "export/shader-baker-off" }).title, EXPORT_EXPLAIN.export.title);
  for (const t of [EXPORT_EXPLAIN.export, FEEL_EXPLAIN["physics-feel"]]) assert.ok(t.text && t.check && t.findings.length);
});

test("the demo world has no export or physics-feel findings", () => {
  const d = demo({ trees: 20, rocks: 10, houses: 4, lamps: 4, fences: 10, extent: 200 });
  try {
    const found = auditIds(d.dir).filter((id) => id.startsWith("export/") || [INTERP_ID, SPIRAL, CAMERA].includes(id));
    assert.deepEqual(found, []);
  } finally {
    d.cleanup();
  }
});

// ---- in Godot (GO_TEST_GODOT=1; CI runs it with Godot 4.7.2) -----------------------------------------------------

let godot = null;
if (process.env.GO_TEST_GODOT) {
  try {
    godot = findGodot();
  } catch {
    godot = null;
  }
}

test("in Godot: the values the physics and export fixes write are read back as Godot reads them", { skip: godot ? false : "set GO_TEST_GODOT=1 and GODOT to run", timeout: 120_000 }, () => {
  const files = { ...crates(MANY.moving), "player.gd": player3d, "export_presets.cfg": presets({ ...WIN, mode: 0 }, ANDROID) };
  withProject(files, { version: "4.7" }, (dir) => {
    call("optimizer_fix", { ...audit(dir).plan.steps.find((s) => s.args.fix === "physics").args });
    call("optimizer_fix", { project: dir, fix: "export" });
    const check = [
      "extends SceneTree",
      "func _init() -> void:",
      '\tprint("INTERP ", physics_interpolation, " ", ProjectSettings.get_setting("physics/common/physics_interpolation"))',
      '\tprint("STEPS ", Engine.max_physics_steps_per_frame)',
      "\tvar cfg := ConfigFile.new()",
      '\tprint("LOAD ", cfg.load("res://export_presets.cfg"))',
      "\tfor i in 2:",
      '\t\tvar baker = cfg.get_value("preset.%d.options" % i, "shader_baker/enabled", null)',
      '\t\tvar mode = cfg.get_value("preset.%d" % i, "script_export_mode", null)',
      '\t\tprint("PRESET ", i, " ", type_string(typeof(baker)), " ", baker, " ", type_string(typeof(mode)), " ", mode)',
      "\tquit()",
    ].join("\n");
    writeFileSync(join(dir, "check.gd"), check + "\n");
    const r = spawnSync(godot, ["--headless", "--path", dir, "-s", "res://check.gd"], { encoding: "utf8", timeout: 100_000 });
    const out = r.stdout + r.stderr;
    assert.match(out, /^INTERP true true$/m, out.slice(-2000));
    assert.match(out, /^STEPS 3$/m, out.slice(-2000));
    assert.match(out, /^LOAD 0$/m, out.slice(-2000));
    assert.match(out, /^PRESET 0 bool true int 2$/m, out.slice(-2000));
    assert.match(out, /^PRESET 1 bool true int 2$/m, out.slice(-2000));
  });
});
