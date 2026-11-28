import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { demo, call } from "./helpers.mjs";
import { main as cliMain } from "../src/cli.mjs";
import { Project, OptimizerError } from "../src/project.mjs";
import { audit, TARGETS as AUDIT_TARGETS } from "../src/audit.mjs";
import { loadConfig, applyIgnores, globToRegExp, TARGETS } from "../src/config.mjs";
import { toSarif, findingKey } from "../src/sarif.mjs";
import { TOOLS } from "../src/tools.mjs";

// A small project with one high finding (load() every frame) and a low one in two scripts (print() every frame).
function tiny(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-check-"));
  const all = {
    "project.godot": 'config_version=5\n\n[application]\n\nconfig/name="Tiny"\n',
    "player.gd": 'extends Node\n\nfunc _process(delta):\n\tprint(delta)\n\tvar r = load("res://thing.tres")\n',
    "debug/overlay.gd": "extends Node\n\nfunc _process(delta):\n\tprint(delta)\n",
    ...files,
  };
  for (const [f, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const writeConfig = (dir, config) => writeFileSync(join(dir, "gameoptimizer.json"), typeof config === "string" ? config : JSON.stringify(config));

async function cli(argv) {
  const out = [];
  const err = [];
  const o = process.stdout.write;
  const e = process.stderr.write;
  process.stdout.write = (s) => (out.push(String(s)), true);
  process.stderr.write = (s) => (err.push(String(s)), true);
  try {
    const code = await cliMain(argv);
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

function writeReport(dir, label, report) {
  mkdirSync(join(dir, ".gameoptimizer", "bench"), { recursive: true });
  const file = join(dir, ".gameoptimizer", "bench", `${label}.json`);
  writeFileSync(file, JSON.stringify({ label, frames: 300, ...report }));
  return file;
}

const REPORT = { adapter: "Test GPU", frame_ms: { p50: 8.5, p95: 11, p99: 14.2, max: 30 }, hitch_count: 2, monitors: { draw_calls: { avg: 900, max: 1200 }, video_mem_mb: { avg: 700, max: 812.5 }, nodes: { avg: 5000, max: 5100 } } };

test("config: absent is {}, read once per project, TARGETS shared with the audit", () => {
  const t = tiny();
  try {
    const p = new Project(t.dir);
    assert.deepEqual(loadConfig(p), {});
    assert.equal(AUDIT_TARGETS, TARGETS);
    writeConfig(t.dir, { target: "mobile", ignore: ["script/*", { id: "world/no-occluders", reason: "outdoor" }], budgets: { high_max: 0 } });
    assert.deepEqual(loadConfig(p), {}, "cached for this Project");
    const p2 = new Project(t.dir);
    const c = loadConfig(p2);
    assert.equal(c.target, "mobile");
    assert.equal(c.budgets.high_max, 0);
    assert.equal(c.ignore.length, 2);
    assert.equal(loadConfig(p2), c);
    assert.equal(audit(p2).project.target, "mobile");
  } finally {
    t.cleanup();
  }
});

test("config: invalid JSON, wrong types and unknown keys are errors that name the problem", () => {
  const t = tiny();
  try {
    const bad = (config, re) => {
      writeConfig(t.dir, config);
      assert.throws(() => loadConfig(new Project(t.dir)), (e) => e instanceof OptimizerError && re.test(e.message), `${JSON.stringify(config)} should fail with ${re}`);
    };
    bad('{"target": "mobile",}', /gameoptimizer\.json is not valid JSON: .+/);
    bad("[1, 2]", /must hold a JSON object/);
    bad({ targets: "mobile" }, /unknown key "targets"/);
    bad({ target: "xbox" }, /"target" must be one of desktop, mobile, web, steamdeck, vr, got "xbox"/);
    bad({ ignore: "script/*" }, /"ignore" must be an array/);
    bad({ ignore: [42] }, /ignore\[0\] must be a finding id/);
    bad({ ignore: [{ id: "script/*", files: "debug/**" }] }, /ignore\[0\]: unknown key "files"/);
    bad({ ignore: [{ file: "debug/**" }] }, /ignore\[0\] needs an "id"/);
    bad({ ignore: ["script/*-frame"] }, /ignore\[0\]\.id: "\*" may only end a pattern/);
    bad({ ignore: [{ id: "script/x", reason: 3 }] }, /ignore\[0\]\.reason must be a non-empty string/);
    bad({ budgets: [] }, /budgets must be an object/);
    bad({ budgets: { high_max: "0" } }, /budgets\.high_max must be a number of 0 or more, got "0"/);
    bad({ budgets: { high_max: -1 } }, /budgets\.high_max must be a number/);
    bad({ budgets: { fps_min: 60 } }, /unknown budget "fps_min"/);
    bad({ budgets: { score_min: 101 } }, /budgets\.score_min must be 100 or less/);
    // The audit and the check fail loudly too, through the CLI with exit code 2.
    writeConfig(t.dir, { budgets: { hight_max: 0 } });
    assert.throws(() => audit(t.dir), /unknown budget "hight_max"/);
  } finally {
    t.cleanup();
  }
});

test("config: a BOM and a $schema key are accepted", () => {
  const t = tiny();
  try {
    writeConfig(t.dir, '﻿{"$schema": "./schema.json", "target": "web"}');
    assert.deepEqual(loadConfig(new Project(t.dir)), { target: "web" });
  } finally {
    t.cleanup();
  }
});

test("ignores: exact ids, prefixes, file globs on evidence, and the input is left alone", () => {
  const findings = [
    { id: "world/no-occluders", severity: "medium", scene: "world/world.tscn", title: "No occluders" },
    { id: "script/print-every-frame", severity: "low", title: "print() every frame (3 places in 2 scripts)", evidence: [{ file: "debug/overlay.gd", line: 4 }, { file: "player.gd", line: 4 }, { file: "debug/deep/hud.gd", line: 9 }] },
    { id: "script/load-in-frame", severity: "high", title: "load()", evidence: [{ file: "debug/overlay.gd", line: 7 }] },
    { id: "scriptish/other", severity: "low", title: "not a script finding" },
    { id: "world/no-visibility-range", severity: "high", scene: "debug/test.tscn", title: "ranges", evidence: [{ node: "A" }, { node: "B" }] },
    { id: "world/repeated-scene-instances", severity: "medium", scene: "world/world.tscn", title: "copies", evidence: [{ scene: "props/tree.tscn", count: 40 }, { scene: "props/rock.tscn", count: 20 }] },
  ];
  const before = JSON.stringify(findings);

  // Nothing to ignore: everything comes back, in a new array.
  const none = applyIgnores(findings, {});
  assert.equal(none.findings.length, findings.length);
  assert.notEqual(none.findings, findings);
  assert.deepEqual(none.ignored, []);

  // Exact: only that id.
  let r = applyIgnores(findings, { ignore: [{ id: "world/no-occluders", reason: "outdoor map" }] });
  assert.deepEqual(r.ignored, [{ id: "world/no-occluders", scene: "world/world.tscn", reason: "outdoor map" }]);
  assert.equal(r.findings.length, findings.length - 1);

  // Prefix: "script/*" takes both script findings but not "scriptish/other"; "script" alone matches nothing.
  r = applyIgnores(findings, { ignore: ["script/*"] });
  assert.deepEqual(r.findings.map((f) => f.id), ["world/no-occluders", "scriptish/other", "world/no-visibility-range", "world/repeated-scene-instances"]);
  assert.equal(applyIgnores(findings, { ignore: ["script"] }).findings.length, findings.length);

  // File glob: evidence under debug/ goes, the rest stays; a finding left without evidence goes.
  r = applyIgnores(findings, { ignore: [{ id: "script/*", file: "debug/**", reason: "debug overlay" }] });
  const print = r.findings.find((f) => f.id === "script/print-every-frame");
  assert.deepEqual(print.evidence, [{ file: "player.gd", line: 4 }]);
  assert.ok(!r.findings.some((f) => f.id === "script/load-in-frame"));
  assert.deepEqual(r.ignored, [
    { id: "script/print-every-frame", reason: "debug overlay", evidence_removed: 2 },
    { id: "script/load-in-frame", reason: "debug overlay" },
  ]);

  // * stays inside a folder: debug/*.gd leaves debug/deep/hud.gd.
  r = applyIgnores(findings, { ignore: [{ id: "script/print-every-frame", file: "debug/*.gd" }] });
  assert.deepEqual(r.findings.find((f) => f.id === "script/print-every-frame").evidence.map((e) => e.file), ["player.gd", "debug/deep/hud.gd"]);

  // A finding in a scene that matches loses all its node evidence; evidence that names a scene matches by it.
  r = applyIgnores(findings, { ignore: [{ id: "world/*", file: "debug/**" }, { id: "world/repeated-scene-instances", file: "props/rock.tscn" }] });
  assert.ok(!r.findings.some((f) => f.id === "world/no-visibility-range"));
  assert.deepEqual(r.findings.find((f) => f.id === "world/repeated-scene-instances").evidence, [{ scene: "props/tree.tscn", count: 40 }]);
  // A finding without evidence goes by its own scene.
  assert.ok(r.findings.some((f) => f.id === "world/no-occluders"));
  assert.ok(!applyIgnores(findings, { ignore: [{ id: "world/no-occluders", file: "world/*.tscn" }] }).findings.some((f) => f.id === "world/no-occluders"));

  assert.equal(JSON.stringify(findings), before, "input findings are not changed");
});

test("ignores: glob rules", () => {
  const m = (glob, path) => globToRegExp(glob).test(path);
  assert.ok(m("debug/**", "debug/a.gd"));
  assert.ok(m("debug/**", "debug/x/y/a.gd"));
  assert.ok(!m("debug/**", "src/debug/a.gd"));
  assert.ok(m("**/debug/*.gd", "debug/a.gd"));
  assert.ok(m("**/debug/*.gd", "a/b/debug/a.gd"));
  assert.ok(!m("**/debug/*.gd", "a/debug/x/a.gd"));
  assert.ok(m("res://levels/", "levels/one.tscn"));
  assert.ok(m("*.tscn", "main.tscn"));
  assert.ok(!m("*.tscn", "levels/main.tscn"));
  assert.ok(!m("a.b", "axb"), "dots are literal");
});

test("audit: gameoptimizer.json ignores leave the findings out and list them", () => {
  const t = tiny();
  try {
    const base = audit(t.dir);
    assert.ok(base.findings.some((f) => f.id === "script/load-in-frame"));
    assert.equal(base.ignored, undefined);
    writeConfig(t.dir, { ignore: [{ id: "script/load-in-frame", reason: "loads once" }, { id: "script/print-every-frame", file: "debug/**" }] });
    const r = audit(t.dir);
    assert.ok(!r.findings.some((f) => f.id === "script/load-in-frame"));
    assert.deepEqual(r.findings.find((f) => f.id === "script/print-every-frame").evidence.map((e) => e.file), ["player.gd"]);
    assert.deepEqual(r.ignored.map((x) => x.id).sort(), ["script/load-in-frame", "script/print-every-frame"]);
    assert.equal(r.counts.high, base.counts.high - 1);
  } finally {
    t.cleanup();
  }
});

test("check: budgets pass and fail, exit codes 0, 1 and 2 through the CLI", async () => {
  const t = tiny();
  try {
    const counts = audit(t.dir).counts;
    assert.ok(counts.high >= 1);

    // No budgets: passes and says how to add them.
    let r = await cli(["check", t.dir]);
    assert.equal(r.code, 0);
    assert.match(r.out, /check PASSED: no budgets/);

    writeConfig(t.dir, { budgets: { high_max: counts.high, findings_max: 1000, texture_vram_mb_max: 512 } });
    r = await cli(["check", t.dir]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /check PASSED: 0 of 3 budgets failed/);
    assert.match(r.out, /high_max\s+\d+\s+<= \d+\s+pass/);

    // The input overrides the file; null drops a budget.
    r = await cli(["check", t.dir, "--budgets", `high_max=${counts.high - 1},findings_max=null`, "--json"]);
    assert.equal(r.code, 1);
    const j = JSON.parse(r.out);
    assert.equal(j.passed, false);
    assert.deepEqual(j.budgets.map((b) => b.budget), ["high_max", "texture_vram_mb_max"]);
    assert.deepEqual(j.budgets[0], { budget: "high_max", value: counts.high, limit: counts.high - 1, passed: false });
    assert.deepEqual(j.findings, counts);

    r = await cli(["check", t.dir, "--budgets", '{"score_min": 100}']);
    assert.equal(r.code, 1);
    assert.match(r.out, /check FAILED: 1 of 4 budgets failed/);
    assert.match(r.out, /score_min\s+\d+\s+>= 100\s+FAIL/);

    // Mistakes are errors (exit 2), not a pass.
    r = await cli(["check", t.dir, "--budgets", "high_max=lots"]);
    assert.equal(r.code, 2);
    assert.match(r.err, /budgets\.high_max must be a number of 0 or more, got "lots"/);
    writeConfig(t.dir, '{"budgets": {"high_max": 0}');
    r = await cli(["check", t.dir]);
    assert.equal(r.code, 2);
    assert.match(r.err, /gameoptimizer\.json is not valid JSON/);
  } finally {
    t.cleanup();
  }
});

test("check: static budgets on the demo world read the audit's scenes and textures", () => {
  const d = demo();
  try {
    const a = audit(d.dir);
    const tri = Math.max(...a.scenes.map((s) => s.costmap.totals.viewTrianglesMax));
    const draws = Math.max(...a.scenes.map((s) => s.costmap.totals.viewDrawsMax));
    const nodes = Math.max(...a.scenes.map((s) => s.summary.nodes));
    const r = call("optimizer_check", { project: d.dir, budgets: { view_triangles_max: tri, view_draws_max: draws - 1, scene_nodes_max: nodes, texture_vram_mb_max: a.textures.vram_mb } });
    const by = Object.fromEntries(r.budgets.map((b) => [b.budget, b]));
    assert.equal(by.view_triangles_max.value, tri);
    assert.equal(by.view_triangles_max.passed, true);
    assert.equal(by.view_draws_max.passed, false);
    assert.equal(by.scene_nodes_max.value, nodes);
    assert.equal(by.texture_vram_mb_max.value, a.textures.vram_mb);
    assert.equal(r.passed, false);
  } finally {
    d.cleanup();
  }
});

test("check: a 2D project skips the cost-map budgets and still counts scene nodes", () => {
  const t = tiny({ "main.tscn": '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="A" type="Sprite2D" parent="."]\n\n[node name="B" type="Sprite2D" parent="."]\n' });
  try {
    const r = call("optimizer_check", { project: t.dir, budgets: { view_triangles_max: 1000, scene_nodes_max: 2 } });
    const by = Object.fromEntries(r.budgets.map((b) => [b.budget, b]));
    assert.equal(by.view_triangles_max.skipped, true);
    assert.match(by.view_triangles_max.reason, /no 3D scene/);
    assert.equal(by.scene_nodes_max.value, 3);
    assert.equal(by.scene_nodes_max.passed, false);
  } finally {
    t.cleanup();
  }
});

test("check: measured budgets are skipped without a report and judged with one", async () => {
  const t = tiny();
  try {
    const budgets = { frame_ms_p50_max: 10, frame_ms_p99_max: 12, hitches_max: 5, draw_calls_max: 2000, video_mem_mb_max: 1024, nodes_max: 5000 };
    let r = call("optimizer_check", { project: t.dir, budgets });
    assert.equal(r.passed, true, "skipped is not failed");
    assert.ok(r.budgets.every((b) => b.skipped && b.value === null && /no benchmark report/.test(b.reason)));
    assert.ok(!r.budgets.some((b) => b.passed === true), "a skipped budget is never a pass");
    assert.equal(r.run, undefined);
    let c = await cli(["check", t.dir, "--budgets", "frame_ms_p99_max=12"]);
    assert.equal(c.code, 0);
    assert.match(c.out, /frame_ms_p99_max\s+-\s+<= 12\s+skipped: no benchmark report/);

    // Without a baseline report the newest one is used.
    const older = writeReport(t.dir, "run-1", { ...REPORT, frame_ms: { p50: 50, p99: 90 } });
    utimesSync(older, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    writeReport(t.dir, "run-2", REPORT);
    r = call("optimizer_check", { project: t.dir, budgets });
    assert.equal(r.run, "run-2");
    const by = Object.fromEntries(r.budgets.map((b) => [b.budget, b]));
    assert.deepEqual(by.frame_ms_p50_max, { budget: "frame_ms_p50_max", value: 8.5, limit: 10, passed: true });
    assert.equal(by.frame_ms_p99_max.passed, false);
    assert.equal(by.hitches_max.value, 2);
    assert.equal(by.draw_calls_max.value, 1200);
    assert.equal(by.video_mem_mb_max.value, 812.5);
    assert.equal(by.nodes_max.value, 5100);
    assert.equal(by.nodes_max.passed, false);
    assert.equal(r.passed, false);

    // "baseline" wins over a newer report; an explicit run wins over both.
    writeReport(t.dir, "baseline", { ...REPORT, frame_ms: { p50: 5, p99: 6 } });
    assert.equal(call("optimizer_check", { project: t.dir, budgets }).run, "baseline");
    assert.equal(call("optimizer_check", { project: t.dir, budgets, run: "run-1" }).budgets[0].value, 50);
    c = await cli(["check", t.dir, "--budgets", "frame_ms_p99_max=12", "--run", "nope"]);
    assert.equal(c.code, 2);
    assert.match(c.err, /No benchmark report "nope"/);

    // A headless run draws nothing: its zero draw calls and video memory are skipped, not passed.
    writeReport(t.dir, "headless", { ...REPORT, adapter: "", monitors: { draw_calls: { avg: 0, max: 0 }, video_mem_mb: { avg: 0, max: 0 }, nodes: { avg: 10, max: 10 } } });
    r = call("optimizer_check", { project: t.dir, budgets, run: "headless" });
    const h = Object.fromEntries(r.budgets.map((b) => [b.budget, b]));
    assert.equal(h.draw_calls_max.skipped, true);
    assert.match(h.draw_calls_max.reason, /headless/);
    assert.equal(h.video_mem_mb_max.skipped, true);
    assert.equal(h.nodes_max.passed, true);

    // A report without the number skips that budget.
    writeReport(t.dir, "partial", { frame_ms: { p50: 4, p99: 5 } });
    r = call("optimizer_check", { project: t.dir, budgets: { hitches_max: 1, frame_ms_p50_max: 10 }, run: "partial" });
    assert.equal(r.budgets.find((b) => b.budget === "hitches_max").skipped, true);
    assert.equal(r.budgets.find((b) => b.budget === "frame_ms_p50_max").passed, true);
  } finally {
    t.cleanup();
  }
});

test("check: save_baseline, then new_only counts only new findings", async () => {
  const t = tiny();
  try {
    let c = await cli(["check", t.dir, "--new-only"]);
    assert.equal(c.code, 2, "new_only needs a baseline");
    assert.match(c.err, /No audit baseline/);

    const saved = call("optimizer_check", { project: t.dir, save_baseline: true });
    const file = join(t.dir, "gameoptimizer.baseline.json");
    assert.equal(saved.baseline_file, file);
    assert.ok(!existsSync(join(t.dir, ".gameoptimizer")), "the baseline is committed with the config, not kept in the state folder");
    const base = JSON.parse(readFileSync(file, "utf8"));
    const keys = base.findings.map((f) => f.key);
    assert.deepEqual(keys, [...keys].sort());
    assert.ok(keys.includes("script/print-every-frame||debug/overlay.gd,player.gd"));

    // Same project: nothing new, so the findings budgets pass although the project has a high finding.
    let r = call("optimizer_check", { project: t.dir, new_only: true, budgets: { high_max: 0, findings_max: 0 } });
    assert.equal(r.passed, true);
    assert.deepEqual(r.new_findings, []);
    assert.ok(r.findings.high >= 1, "findings still has the whole audit");

    // A new problem in a new script is new; the old ones stay known.
    writeFileSync(join(t.dir, "enemy.gd"), "extends Node\n\nfunc _process(delta):\n\tvar kids = self.get_children()\n");
    r = call("optimizer_check", { project: t.dir, new_only: true, budgets: { high_max: 0, findings_max: 0 } });
    assert.deepEqual(r.new_findings.map((f) => f.id), ["script/children-copied-every-frame"]);
    assert.deepEqual(r.budgets.map((b) => [b.budget, b.value, b.passed]), [["high_max", 0, true], ["findings_max", 1, false]]);
    c = await cli(["check", t.dir, "--new-only", "--budgets", "findings_max=0"]);
    assert.equal(c.code, 1);
    assert.match(c.out, /new since the baseline: 1\n\s+LOW\s+Arrays allocated every frame/);

    // Saving again makes it known.
    call("optimizer_check", { project: t.dir, save_baseline: true });
    assert.deepEqual(call("optimizer_check", { project: t.dir, new_only: true }).new_findings, []);
  } finally {
    t.cleanup();
  }
});

/** The parts of the SARIF 2.1.0 schema that code scanning relies on, checked field by field. */
function assertSarif(log) {
  const LEVELS = ["none", "note", "warning", "error"];
  assert.equal(log.version, "2.1.0");
  assert.equal(log.$schema, "https://json.schemastore.org/sarif-2.1.0.json");
  assert.ok(Array.isArray(log.runs) && log.runs.length === 1);
  const run = log.runs[0];
  const d = run.tool.driver;
  assert.equal(d.name, "godotwright-gameoptimizer");
  assert.equal(typeof d.version, "string");
  assert.equal(d.informationUri, "https://github.com/laaielichter/godotwright-gameoptimizer");
  assert.ok(Array.isArray(d.rules));
  const ids = d.rules.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, "one rule per id");
  for (const rule of d.rules) {
    assert.equal(typeof rule.id, "string");
    assert.equal(typeof rule.shortDescription.text, "string");
    assert.equal(typeof rule.fullDescription.text, "string");
    assert.ok(LEVELS.includes(rule.defaultConfiguration.level));
    assert.match(rule.helpUri, /^https:\/\/github\.com\/laaielichter\/godotwright-gameoptimizer#/);
  }
  const prints = new Set();
  for (const res of run.results) {
    assert.ok(ids.includes(res.ruleId), res.ruleId);
    assert.equal(d.rules[res.ruleIndex].id, res.ruleId);
    assert.ok(LEVELS.includes(res.level));
    assert.ok(typeof res.message.text === "string" && res.message.text.length > 0);
    assert.ok(res.locations.length >= 1);
    for (const loc of res.locations) {
      const a = loc.physicalLocation.artifactLocation;
      assert.equal(a.uriBaseId, "%SRCROOT%");
      assert.ok(!/^(res:|\/|[a-z]+:)/i.test(a.uri), `project-relative uri: ${a.uri}`);
      if (loc.physicalLocation.region) assert.ok(Number.isInteger(loc.physicalLocation.region.startLine) && loc.physicalLocation.region.startLine >= 1);
    }
    for (const v of Object.values(res.partialFingerprints)) assert.equal(typeof v, "string");
    const fp = res.partialFingerprints["gameoptimizer/v1"];
    assert.ok(!prints.has(fp), "fingerprints are unique");
    prints.add(fp);
  }
}

test("sarif: levels, locations and fingerprints", () => {
  const result = {
    project: { target: "desktop" },
    score: 70,
    counts: { high: 1, medium: 1, low: 1, info: 1 },
    findings: [
      { id: "script/load-in-frame", severity: "high", category: "hitches", title: "Blocking load() on a per-frame path (2 places in 1 script)", detail: "load() reads the file on the main thread.", evidence: [{ file: "player.gd", line: 5, func: "_process", code: 'load("res://a.tres")' }, { file: "res://player.gd", line: 9, func: "_process", code: 'load("res://b.tres")' }] },
      { id: "world/no-occluders", severity: "medium", category: "culling", scene: "world/my world.tscn", title: "No occluders", detail: "Bake occluders.", fix: { fix: "settings" } },
      { id: "settings/recommended", severity: "low", category: "settings", title: "3 settings", detail: "Set them.", evidence: [{ setting: "rendering/x", now: 1, set: 2 }] },
      { id: "textures/not-imported", severity: "info", category: "memory", title: "Not imported", detail: "Import it." },
    ],
  };
  const log = toSarif(result, { version: "9.9.9" });
  assertSarif(log);
  const run = log.runs[0];
  assert.equal(run.tool.driver.version, "9.9.9");
  assert.deepEqual(run.results.map((r) => [r.ruleId, r.level]), [["script/load-in-frame", "error"], ["script/load-in-frame", "error"], ["world/no-occluders", "warning"], ["settings/recommended", "note"], ["textures/not-imported", "note"]]);
  const loc = (r) => r.locations[0].physicalLocation;
  assert.deepEqual(loc(run.results[0]), { artifactLocation: { uri: "player.gd", uriBaseId: "%SRCROOT%" }, region: { startLine: 5 } });
  assert.equal(loc(run.results[1]).artifactLocation.uri, "player.gd", "res:// is stripped");
  assert.equal(loc(run.results[2]).artifactLocation.uri, "world/my%20world.tscn", "the finding's scene, as a URI");
  assert.equal(loc(run.results[2]).region, undefined);
  assert.equal(loc(run.results[3]).artifactLocation.uri, "project.godot", "settings point at project.godot");
  assert.match(run.results[2].message.text, /Fix: gameoptimizer fix settings\./);
  assert.match(run.results[3].message.text, /setting: rendering\/x, now: 1, set: 2/);
  const rule = run.tool.driver.rules.find((r) => r.id === "world/no-occluders");
  assert.equal(rule.fullDescription.text, "Bake occluders.");
  assert.equal(rule.defaultConfiguration.level, "warning");

  // A line that moves keeps its fingerprint; other code gets another one.
  const moved = structuredClone(result);
  moved.findings[0].evidence[0].line = 25;
  const again = toSarif(moved).runs[0].results;
  assert.equal(again[0].partialFingerprints["gameoptimizer/v1"], run.results[0].partialFingerprints["gameoptimizer/v1"]);
  assert.equal(again[0].locations[0].physicalLocation.region.startLine, 25);
  assert.notEqual(run.results[0].partialFingerprints["gameoptimizer/v1"], run.results[1].partialFingerprints["gameoptimizer/v1"]);

  // With known keys, results carry a baseline state.
  const known = new Set([findingKey(result.findings[1])]);
  const states = toSarif(result, { known }).runs[0].results.map((r) => r.baselineState);
  assert.deepEqual(states, ["new", "new", "unchanged", "new", "new"]);
  assert.equal(findingKey(result.findings[0]), "script/load-in-frame||player.gd");
});

test("sarif: check writes a valid file for the demo world", async () => {
  const d = demo();
  try {
    const out = join(d.dir, "out", "results.sarif");
    const c = await cli(["check", d.dir, "--sarif", out, "--json"]);
    assert.equal(c.code, 0, c.err);
    assert.equal(JSON.parse(c.out).sarif_file, out);
    const log = JSON.parse(readFileSync(out, "utf8"));
    assertSarif(log);
    const a = audit(d.dir);
    assert.deepEqual(new Set(log.runs[0].tool.driver.rules.map((r) => r.id)), new Set(a.findings.map((f) => f.id)));
    assert.ok(log.runs[0].results.some((r) => r.locations[0].physicalLocation.region?.startLine >= 1), "script findings carry lines");
  } finally {
    d.cleanup();
  }
});

test("check: listed as a tool and a command", async () => {
  const t = TOOLS.find((x) => x.name === "optimizer_check");
  assert.ok(t);
  assert.equal(t.cli.command, "check");
  assert.deepEqual(Object.keys(t.inputSchema.properties.budgets.properties).slice(0, 3), ["score_min", "high_max", "medium_max"]);
  const h = await cli(["--help"]);
  assert.match(h.out, /check \[project\]/);
});
