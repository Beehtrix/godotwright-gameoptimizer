// optimizer_check for CI: SARIF paths from the repository root, require_measured, the committable findings
// baseline, the status tool's git-ignore check, and gameoptimizer.schema.json against checkConfig.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { call } from "./helpers.mjs";
import { main as cliMain } from "../src/cli.mjs";
import { OptimizerError } from "../src/project.mjs";
import { audit } from "../src/audit.mjs";
import { checkConfig, gitRoot, budgetSchema, BUDGETS, TARGETS, CONFIG_KEYS, IGNORE_KEYS, BASELINE_FILE, LEGACY_BASELINE_FILE, SCHEMA_URL } from "../src/config.mjs";
import { toSarif, findingKey, uriPrefix } from "../src/sarif.mjs";
import { gitignored } from "../src/tools/status.mjs";
import { toolByName } from "../src/tools.mjs";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");

// The small project of check.test.mjs: one high finding (load() every frame) and a low one in two scripts.
const FILES = {
  "project.godot": 'config_version=5\n\n[application]\n\nconfig/name="Tiny"\n',
  "player.gd": 'extends Node\n\nfunc _process(delta):\n\tprint(delta)\n\tvar r = load("res://thing.tres")\n',
  "debug/overlay.gd": "extends Node\n\nfunc _process(delta):\n\tprint(delta)\n",
};

/**
 * A git repository at `root` with the Godot project in `sub` ("" for the root itself). git: "dir" (a .git folder),
 * "file" (a .git file, as in a worktree or a submodule) or null.
 */
function repo({ sub = "game", git = "dir", files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "go-ci-"));
  const dir = sub ? join(root, ...sub.split("/")) : root;
  for (const [f, text] of Object.entries({ ...FILES, ...files })) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  if (git === "dir") mkdirSync(join(root, ".git", "info"), { recursive: true });
  if (git === "file") writeFileSync(join(root, ".git"), "gitdir: ../main/.git/worktrees/game\n");
  return { root, dir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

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

async function withoutGodot(fn) {
  const keys = ["GODOT", "GODOT_BIN", "GODOT4", "PATH"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const k of keys) if (saved[k] !== undefined) process.env[k] = saved[k];
  }
}

const uris = (log) => log.runs[0].results.map((r) => r.locations[0].physicalLocation.artifactLocation.uri);
const prints = (log) => log.runs[0].results.map((r) => r.partialFingerprints["gameoptimizer/v1"]);
const sarifOf = (dir, args) => {
  const file = join(dir, "..", `${basename(dir)}-${Math.random().toString(36).slice(2)}.sarif`);
  const r = call("optimizer_check", { project: dir, sarif: file, ...args });
  const log = JSON.parse(readFileSync(file, "utf8"));
  rmSync(file);
  return { r, log };
};

// ---- 1. SARIF paths from the repository root ------------------------------------------------------------------

test("sarif: a project in a subfolder of the repository gets that folder in front of every path", () => {
  for (const git of ["dir", "file"]) {
    const t = repo({ git });
    try {
      assert.equal(gitRoot(t.dir), t.root, `.git as a ${git}`);
      const { r, log } = sarifOf(t.dir);
      assert.equal(r.sarif_root, t.root);
      const list = uris(log);
      assert.ok(list.length >= 3, list.join(" "));
      assert.ok(list.every((u) => u.startsWith("game/")), list.join(" "));
      assert.ok(list.includes("game/player.gd") && list.includes("game/debug/overlay.gd"), list.join(" "));
      assert.ok(log.runs[0].results.every((x) => x.locations[0].physicalLocation.artifactLocation.uriBaseId === "%SRCROOT%"));
    } finally {
      t.cleanup();
    }
  }
});

test("sarif: a project at the repository root, or sarif_root \"\", keeps project-relative paths", () => {
  const top = repo({ sub: "" });
  const nested = repo({ sub: "games/racer" });
  try {
    const atRoot = sarifOf(top.dir).log;
    assert.ok(uris(atRoot).includes("player.gd"));
    assert.ok(uris(atRoot).every((u) => !u.includes("/") || u.startsWith("debug/")), uris(atRoot).join(" "));

    // Two folders deep; "" turns the prefix off; a folder above the repository adds its name too.
    const deep = sarifOf(nested.dir).log;
    assert.ok(uris(deep).every((u) => u.startsWith("games/racer/")), uris(deep).join(" "));
    const plain = sarifOf(nested.dir, { sarif_root: "" });
    assert.equal(plain.r.sarif_root, nested.dir);
    assert.deepEqual(uris(plain.log), uris(atRoot));
    const outer = sarifOf(nested.dir, { sarif_root: dirname(nested.root) }).log;
    assert.ok(uris(outer).every((u) => u.startsWith(`${basename(nested.root)}/games/racer/`)), uris(outer).join(" "));

    // The identity of a result does not depend on where the project sits.
    assert.deepEqual(prints(deep), prints(atRoot));
    assert.deepEqual(prints(outer), prints(atRoot));
  } finally {
    top.cleanup();
    nested.cleanup();
  }
});

test("sarif: sarif_root must hold the project; on the CLI --sarif-root is relative to the current folder", async () => {
  const t = repo();
  const other = mkdtempSync(join(tmpdir(), "go-ci-other-"));
  try {
    assert.throws(() => call("optimizer_check", { project: t.dir, sarif: join(other, "x.sarif"), sarif_root: other }), (e) => e instanceof OptimizerError && /does not hold the project/.test(e.message));
    assert.throws(() => call("optimizer_check", { project: t.dir, sarif: join(other, "x.sarif"), sarif_root: join(t.dir, "debug") }), /does not hold the project/);
    assert.ok(!existsSync(join(other, "x.sarif")), "nothing written on an error");

    const out = join(other, "results.sarif");
    let c = await cli(["check", t.dir, "--sarif", out, "--sarif-root", ""]);
    assert.equal(c.code, 0, c.err);
    assert.match(c.out, new RegExp(`sarif: .*results\\.sarif \\(paths from .*${basename(t.root)}.game\\)`));
    assert.ok(uris(JSON.parse(readFileSync(out, "utf8"))).includes("player.gd"));
    c = await cli(["check", t.dir, "--sarif", out, "--sarif-root", other]);
    assert.equal(c.code, 2);
    assert.match(c.err, /sarif_root .* does not hold the project/);
    // Without --sarif the root is not looked at.
    assert.equal((await cli(["check", t.dir, "--sarif-root", other])).code, 0);
  } finally {
    t.cleanup();
    rmSync(other, { recursive: true, force: true });
  }
});

test("sarif: toSarif prefix is normalized and URI-encoded", () => {
  const result = { findings: [{ id: "script/load-in-frame", severity: "high", title: "load()", evidence: [{ file: "res://player.gd", line: 5 }] }, { id: "settings/recommended", severity: "low", title: "settings" }] };
  assert.deepEqual(uris(toSarif(result, { prefix: "my game" })), ["my%20game/player.gd", "my%20game/project.godot"]);
  assert.deepEqual(uris(toSarif(result, { prefix: ".\\games\\racer\\" })), ["games/racer/player.gd", "games/racer/project.godot"]);
  assert.deepEqual(uris(toSarif(result, { prefix: "" })), uris(toSarif(result)));
  assert.equal(uriPrefix("./a//b/"), "a/b");
  assert.equal(uriPrefix(undefined), "");
  assert.deepEqual(prints(toSarif(result, { prefix: "game" })), prints(toSarif(result)), "fingerprints stay project-relative");
});

// ---- 2. require_measured ---------------------------------------------------------------------------------------

function writeReport(dir, label, report) {
  mkdirSync(join(dir, ".gameoptimizer", "bench"), { recursive: true });
  writeFileSync(join(dir, ".gameoptimizer", "bench", `${label}.json`), JSON.stringify({ label, frames: 300, ...report }));
}
const REPORT = { adapter: "Test GPU", frame_ms: { p50: 8.5, p95: 11, p99: 14.2, max: 30 }, hitch_count: 2, monitors: { draw_calls: { avg: 900, max: 1200 }, video_mem_mb: { avg: 700, max: 812.5 }, nodes: { avg: 5000, max: 5100 } } };
const MEASURED = { frame_ms_p50_max: 10, frame_ms_p99_max: 20, hitches_max: 5, draw_calls_max: 2000, video_mem_mb_max: 1024, nodes_max: 6000 };

test("require_measured: a measured budget without a report fails instead of being skipped", async () => {
  const t = repo({ sub: "" });
  try {
    // Without it: skipped, and the check passes.
    let r = call("optimizer_check", { project: t.dir, budgets: MEASURED });
    assert.equal(r.passed, true);
    assert.ok(r.budgets.every((b) => b.skipped));

    r = call("optimizer_check", { project: t.dir, budgets: MEASURED, require_measured: true });
    assert.equal(r.passed, false);
    for (const b of r.budgets) {
      assert.equal(b.passed, false, b.budget);
      assert.equal(b.value, null);
      assert.equal(b.skipped, undefined);
      assert.match(b.reason, /no benchmark report.*\(require_measured\)/);
    }
    const c = await cli(["check", t.dir, "--budgets", "frame_ms_p99_max=20,high_max=10", "--require-measured"]);
    assert.equal(c.code, 1);
    assert.match(c.out, /check FAILED: 1 of 2 budgets failed/);
    assert.match(c.out, /frame_ms_p99_max\s+-\s+<= 20\s+FAIL: no benchmark report/);
    assert.match(c.out, /high_max\s+\d+\s+<= 10\s+pass/);

    // Static budgets that cannot be judged stay skipped: require_measured is about the benchmark.
    r = call("optimizer_check", { project: t.dir, budgets: { view_triangles_max: 1000 }, require_measured: true });
    assert.equal(r.passed, true);
    assert.equal(r.budgets[0].skipped, true);
  } finally {
    t.cleanup();
  }
});

test("require_measured: a headless run, a run without frames or without the number fail; a real run passes", () => {
  const t = repo({ sub: "" });
  try {
    writeReport(t.dir, "baseline", REPORT);
    const ok = call("optimizer_check", { project: t.dir, budgets: MEASURED, require_measured: true });
    assert.equal(ok.passed, true, JSON.stringify(ok.budgets));
    assert.ok(ok.budgets.every((b) => b.passed === true && !b.reason));

    writeReport(t.dir, "headless", { ...REPORT, adapter: "", monitors: { draw_calls: { avg: 0, max: 0 }, video_mem_mb: { avg: 0, max: 0 }, nodes: { avg: 10, max: 10 } } });
    let r = call("optimizer_check", { project: t.dir, budgets: MEASURED, run: "headless", require_measured: true });
    const by = Object.fromEntries(r.budgets.map((b) => [b.budget, b]));
    assert.equal(by.draw_calls_max.passed, false);
    assert.match(by.draw_calls_max.reason, /headless.*\(require_measured\)/);
    assert.equal(by.video_mem_mb_max.passed, false);
    assert.equal(by.nodes_max.passed, true, "the numbers a headless run has are judged as usual");
    assert.equal(r.passed, false);

    writeReport(t.dir, "empty", { frames: 0 });
    r = call("optimizer_check", { project: t.dir, budgets: { frame_ms_p99_max: 20 }, run: "empty", require_measured: true });
    assert.match(r.budgets[0].reason, /measured no frames/);
    assert.equal(r.passed, false);

    writeReport(t.dir, "partial", { frame_ms: { p50: 4, p99: 5 } });
    r = call("optimizer_check", { project: t.dir, budgets: { hitches_max: 1, frame_ms_p50_max: 10 }, run: "partial", require_measured: true });
    assert.deepEqual(r.budgets.map((b) => [b.budget, b.passed]), [["frame_ms_p50_max", true], ["hitches_max", false]]);
    assert.match(r.budgets[1].reason, /has no value for it/);
  } finally {
    t.cleanup();
  }
});

// ---- 3. the findings baseline ----------------------------------------------------------------------------------

test("baseline: save_baseline writes gameoptimizer.baseline.json at the project root, and changes nothing else", async () => {
  const t = repo();
  try {
    const before = audit(t.dir);
    const saved = call("optimizer_check", { project: t.dir, save_baseline: true });
    const file = join(t.dir, BASELINE_FILE);
    assert.equal(saved.baseline_file, file);
    assert.ok(!existsSync(join(t.dir, ".gameoptimizer")), "no state folder: the baseline is a project file");
    const data = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(data.tool, "godotwright-gameoptimizer");
    const keys = data.findings.map((f) => f.key);
    assert.deepEqual(keys, [...keys].sort());
    assert.deepEqual(new Set(keys), new Set(before.findings.map(findingKey)));

    // Quiet: the file is not a finding, and the audit is the same with it.
    const after = audit(t.dir);
    assert.deepEqual(after.counts, before.counts);
    assert.deepEqual(after.findings.map((f) => f.id), before.findings.map((f) => f.id));

    // Saving the same findings again leaves the file alone (no diff for a committed file).
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(file, old, old);
    call("optimizer_check", { project: t.dir, save_baseline: true });
    assert.equal(Math.round(statSync(file).mtimeMs / 1000), Math.round(old.getTime() / 1000));

    const r = call("optimizer_check", { project: t.dir, new_only: true, budgets: { high_max: 0 } });
    assert.equal(r.baseline_file, file);
    assert.deepEqual(r.new_findings, []);
    assert.equal(r.passed, true);

    const c = await cli(["check", t.dir, "--new-only", "--json"]);
    assert.equal(c.code, 0, c.err);
    assert.equal(JSON.parse(c.out).baseline_file, file);
  } finally {
    t.cleanup();
  }
});

test("baseline: the old .gameoptimizer/audit-baseline.json is read until save_baseline writes the new file", () => {
  const t = repo({ sub: "" });
  try {
    const keys = audit(t.dir).findings.map(findingKey);
    const legacy = join(t.dir, ...LEGACY_BASELINE_FILE.split("/"));
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, JSON.stringify({ tool: "godotwright-gameoptimizer", version: "0.2.0", findings: keys.map((key) => ({ key })) }));

    let r = call("optimizer_check", { project: t.dir, new_only: true, budgets: { findings_max: 0 } });
    assert.equal(r.baseline_file, legacy);
    assert.deepEqual(r.new_findings, []);
    assert.equal(r.passed, true);
    assert.equal(r.notes, undefined);

    r = call("optimizer_check", { project: t.dir, new_only: true, save_baseline: true });
    assert.equal(r.baseline_file, join(t.dir, BASELINE_FILE));
    assert.ok(existsSync(join(t.dir, BASELINE_FILE)));
    assert.ok(existsSync(legacy), "the old file is left for the user to delete");

    // The new file wins over the old one from now on.
    writeFileSync(legacy, JSON.stringify({ findings: [] }));
    r = call("optimizer_check", { project: t.dir, new_only: true });
    assert.equal(r.baseline_file, join(t.dir, BASELINE_FILE));
    assert.deepEqual(r.new_findings, []);
  } finally {
    t.cleanup();
  }
});

test("baseline: baseline_file picks another file inside the project; outside, a folder or a broken file is an error", async () => {
  const t = repo({ sub: "" });
  try {
    const r = call("optimizer_check", { project: t.dir, save_baseline: true, baseline_file: "ci/accepted.json" });
    const file = join(t.dir, "ci", "accepted.json");
    assert.equal(r.baseline_file, file);
    assert.ok(existsSync(file));
    assert.ok(!existsSync(join(t.dir, BASELINE_FILE)), "the default file is not written");
    for (const v of ["ci/accepted.json", "res://ci/accepted.json", file]) {
      const n = call("optimizer_check", { project: t.dir, new_only: true, baseline_file: v });
      assert.equal(n.baseline_file, file, v);
      assert.deepEqual(n.new_findings, []);
    }
    // A chosen file is the only one read: no fallback to the default.
    assert.throws(() => call("optimizer_check", { project: t.dir, new_only: true, baseline_file: "ci/missing.json" }), /No audit baseline at .*missing\.json/);
    for (const v of ["../outside.json", join(dirname(t.dir), "outside.json"), "."]) {
      assert.throws(() => call("optimizer_check", { project: t.dir, save_baseline: true, baseline_file: v }), /not inside the project/, v);
    }
    assert.ok(!existsSync(join(dirname(t.dir), "outside.json")));
    assert.throws(() => call("optimizer_check", { project: t.dir, save_baseline: true, baseline_file: "ci" }), /is a folder/);
    assert.throws(() => call("optimizer_check", { project: t.dir, new_only: true, baseline_file: "" }), /must be a path inside the project/);
    writeFileSync(join(t.dir, "ci", "broken.json"), '{"findings": 3}');
    assert.throws(() => call("optimizer_check", { project: t.dir, new_only: true, baseline_file: "ci/broken.json" }), /is not an audit baseline: it has no "findings" list/);
    writeFileSync(join(t.dir, "ci", "broken.json"), "{");
    assert.throws(() => call("optimizer_check", { project: t.dir, new_only: true, baseline_file: "ci/broken.json" }), /is not an audit baseline: /);

    // On the command line, and a new finding against the chosen file.
    writeFileSync(join(t.dir, "enemy.gd"), "extends Node\n\nfunc _process(delta):\n\tvar kids = self.get_children()\n");
    const c = await cli(["check", t.dir, "--new-only", "--baseline-file", "ci/accepted.json", "--budgets", "findings_max=0"]);
    assert.equal(c.code, 1, c.err);
    assert.match(c.out, /new since the baseline: 1\n/);
    assert.match(c.out, /baseline: .*accepted\.json/);
    assert.equal((await cli(["check", t.dir, "--new-only", "--baseline-file", "../x.json"])).code, 2);
  } finally {
    t.cleanup();
  }
});

// ---- 4. status: git-ignore check -------------------------------------------------------------------------------

test("status: gitignored() for the baseline file: file and folder patterns, negation, ignored folders above", () => {
  const t = repo();
  try {
    const game = t.dir;
    const base = (lines, where = game) => {
      writeFileSync(join(where, ".gitignore"), lines.join("\n") + "\n");
      return gitignored(game, BASELINE_FILE, false);
    };
    assert.equal(gitignored(game, BASELINE_FILE, false), false);
    assert.equal(base([".gameoptimizer/", ".godot/"]), false, "the usual .gitignore leaves it in");
    assert.equal(gitignored(game), true);
    assert.equal(base(["*.json"]), true);
    assert.equal(base(["*.json", `!${BASELINE_FILE}`]), false, "a later negation un-ignores");
    assert.equal(base(["gameoptimizer*"]), true);
    assert.equal(base(["[Gg]ameoptimizer.*.json"]), true, "character classes");
    assert.equal(base([`${BASELINE_FILE}/`]), false, "a folder pattern does not match a file");
    assert.equal(base(["/*.json"]), true, "anchored to the folder of the .gitignore");
    assert.equal(base(["sub/*.json"]), false);
    assert.equal(base(["# gameoptimizer.baseline.json", "\\#x"]), false);
    assert.equal(base(["[z-a]"]), false, "a broken class matches nothing and does not throw");
    rmSync(join(game, ".gitignore"));

    // In the repository's .gitignore: a path pattern, and a folder above that git does not enter.
    assert.equal(base(["game/*.json"], t.root), true);
    assert.equal(base(["game/**"], t.root), true);
    assert.equal(gitignored(game), true, "game/** covers .gameoptimizer too");
    assert.equal(base(["**/*.baseline.json"], t.root), true);
    base(["game/"], t.root);
    writeFileSync(join(game, ".gitignore"), `!${BASELINE_FILE}\n`);
    assert.equal(gitignored(game, BASELINE_FILE, false), true, "a file in an ignored folder cannot be un-ignored");
    rmSync(join(t.root, ".gitignore"));
    rmSync(join(game, ".gitignore"));

    // .git/info/exclude counts, below the .gitignore files.
    writeFileSync(join(t.root, ".git", "info", "exclude"), "*.json\n");
    assert.equal(gitignored(game, BASELINE_FILE, false), true);
    assert.equal(base([`!${BASELINE_FILE}`]), false);
  } finally {
    t.cleanup();
  }
});

test("status: the findings baseline is reported, and a note only when it is ignored or in the old place", async () => {
  const t = repo();
  try {
    writeFileSync(join(t.dir, ".gitignore"), ".gameoptimizer/\n.godot/\n");
    const status = () => withoutGodot(() => call("optimizer_status", { project: t.dir }));
    let s = await status();
    assert.equal(s.findings_baseline, null);
    assert.equal(s.notes, undefined);

    call("optimizer_check", { project: t.dir, save_baseline: true });
    s = await status();
    assert.deepEqual(s.findings_baseline, { file: BASELINE_FILE, gitignored: false });
    assert.equal(s.notes, undefined, "done right: nothing to say");
    let c = await withoutGodot(() => cli(["status", t.dir]));
    assert.match(c.out, /git:\s+\.gameoptimizer is in \.gitignore; findings baseline gameoptimizer\.baseline\.json\n/);

    writeFileSync(join(t.dir, ".gitignore"), ".gameoptimizer/\n*.json\n");
    s = await status();
    assert.deepEqual(s.findings_baseline, { file: BASELINE_FILE, gitignored: true });
    assert.ok(s.notes.some((n) => n.includes(`!${BASELINE_FILE}`)), JSON.stringify(s.notes));
    c = await withoutGodot(() => cli(["status", t.dir]));
    assert.match(c.out, /findings baseline gameoptimizer\.baseline\.json is ignored too/);

    rmSync(join(t.dir, BASELINE_FILE));
    const legacy = join(t.dir, ...LEGACY_BASELINE_FILE.split("/"));
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, JSON.stringify({ findings: [] }));
    s = await status();
    assert.deepEqual(s.findings_baseline, { file: LEGACY_BASELINE_FILE, legacy: true });
    assert.ok(s.notes.some((n) => /save_baseline/.test(n) && n.includes(BASELINE_FILE)), JSON.stringify(s.notes));

    // State that is not ignored: the note says what to commit instead.
    writeFileSync(join(t.dir, ".gitignore"), "");
    // A 2D project: settings/recommended lists nothing, so the settings fix writes nothing either. Physics does.
    assert.deepEqual(call("optimizer_fix", { project: t.dir, fix: "settings" }).files_changed, []);
    assert.deepEqual(call("optimizer_fix", { project: t.dir, fix: "physics" }).files_changed, ["project.godot"]);
    s = await status();
    assert.ok(s.notes.some((n) => /Add \.gameoptimizer\/ to \.gitignore.*gameoptimizer\.baseline\.json/.test(n)), JSON.stringify(s.notes));
  } finally {
    t.cleanup();
  }
});

// ---- 5. gameoptimizer.schema.json ------------------------------------------------------------------------------

const schema = JSON.parse(readFileSync(join(PKG, "gameoptimizer.schema.json"), "utf8"));

/** A JSON Schema validator for exactly the keywords the schema uses; another keyword fails the test. */
function validator(root) {
  const KNOWN = new Set(["$schema", "$id", "$defs", "$ref", "title", "description", "default", "examples", "type", "enum", "pattern", "minimum", "maximum", "properties", "additionalProperties", "required", "items", "anyOf"]);
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  const valid = (s, v) => {
    for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`the schema uses ${k}, which this test does not check`);
    if (s.$ref && !valid(s.$ref.slice(2).split("/").reduce((o, k) => o[k], root), v)) return false;
    if (s.type && ![].concat(s.type).includes(typeOf(v))) return false;
    if (s.enum && !s.enum.includes(v)) return false;
    if (s.pattern && typeof v === "string" && !new RegExp(s.pattern, "u").test(v)) return false;
    if (typeof v === "number" && ((s.minimum !== undefined && v < s.minimum) || (s.maximum !== undefined && v > s.maximum))) return false;
    if (typeOf(v) === "object") {
      if ((s.required ?? []).some((k) => !Object.hasOwn(v, k))) return false;
      for (const [k, x] of Object.entries(v)) {
        if (s.properties && Object.hasOwn(s.properties, k)) {
          if (!valid(s.properties[k], x)) return false;
        } else if (s.additionalProperties === false) return false;
      }
    }
    if (s.items && Array.isArray(v) && !v.every((x) => valid(s.items, x))) return false;
    if (s.anyOf && !s.anyOf.some((x) => valid(x, v))) return false;
    return true;
  };
  return (v) => valid(root, v);
}

test("schema: draft 2020-12, its $id is the URL the config error names, and the package root holds it", () => {
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.$id, SCHEMA_URL);
  assert.equal(basename(new URL(SCHEMA_URL).pathname), "gameoptimizer.schema.json");
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.throws(() => checkConfig({ $schema: 3 }), (e) => e instanceof OptimizerError && e.hint.includes(SCHEMA_URL));
});

test("schema: the keys, targets, ignore entries and budgets are the ones checkConfig knows", () => {
  assert.deepEqual(Object.keys(schema.properties), CONFIG_KEYS);
  assert.deepEqual(schema.properties.target.enum, TARGETS);
  const rule = schema.$defs.ignoreRule;
  assert.deepEqual(Object.keys(rule.properties), IGNORE_KEYS);
  assert.deepEqual(rule.required, ["id"]);
  assert.equal(rule.additionalProperties, false);
  // The budgets, generated here from BUDGETS: every name with its description and bounds, in the same order.
  const budgets = schema.properties.budgets;
  assert.equal(budgets.additionalProperties, false);
  assert.deepEqual(Object.keys(budgets.properties), Object.keys(BUDGETS));
  for (const [name, description] of Object.entries(BUDGETS)) {
    assert.deepEqual(budgets.properties[name], { type: "number", minimum: 0, ...(name === "score_min" ? { maximum: 100 } : {}), description }, `${name}: regenerate gameoptimizer.schema.json`);
    assert.deepEqual(budgets.properties[name], budgetSchema(name));
  }
  // optimizer_check's budgets input says the same, and also takes null (drop a budget for one run).
  const input = toolByName.get("optimizer_check").inputSchema.properties.budgets.properties;
  for (const name of Object.keys(BUDGETS)) assert.deepEqual(input[name], { ...budgetSchema(name), type: ["number", "null"] }, name);
});

test("schema: valid exactly where checkConfig accepts, key by key", () => {
  const valid = validator(schema);
  const accepts = (c) => {
    try {
      checkConfig(c);
      return true;
    } catch (e) {
      if (!(e instanceof OptimizerError)) throw e;
      return false;
    }
  };
  const cases = [
    {},
    { $schema: SCHEMA_URL },
    { $schema: "./node_modules/godotwright-gameoptimizer/gameoptimizer.schema.json", target: "mobile", ignore: [], budgets: {} },
    ...TARGETS.map((target) => ({ target })),
    { ignore: ["world/no-occluders", "script/*", "*", " script/x ", { id: "script/*", file: "debug/**", reason: "debug overlay" }, { id: "world/no-occluders" }] },
    { $schema: 3 },
    { $schema: null },
    { targets: "mobile" },
    { target: "xbox" },
    { target: "Mobile" },
    { target: null },
    { ignore: "script/*" },
    { ignore: {} },
    { ignore: [42] },
    { ignore: [null] },
    { ignore: [[]] },
    { ignore: [""] },
    { ignore: ["   "] },
    { ignore: ["script/*-frame"] },
    { ignore: ["**"] },
    { ignore: [{ file: "debug/**" }] },
    { ignore: [{ id: "script/*", files: "debug/**" }] },
    { ignore: [{ id: "script/x", file: "" }] },
    { ignore: [{ id: "script/x", file: " " }] },
    { ignore: [{ id: "script/x", reason: 3 }] },
    { ignore: [{ id: "a*b" }] },
    { ignore: [{ id: 3 }] },
    { budgets: [] },
    { budgets: null },
    { budgets: "high_max=0" },
    { budgets: { fps_min: 60 } },
    { budgets: { constructor: 1 } },
    { budgets: { toString: 0 } },
    { budgets: { score_min: 100, high_max: 0, texture_vram_mb_max: 1.5 } },
    { budgets: { score_min: 101 } },
    ...Object.keys(BUDGETS).flatMap((k) => [0, 7.5, -1, -0.5, "1", null, true].map((v) => ({ budgets: { [k]: v } }))),
    [],
    null,
    "desktop",
  ];
  let ok = 0;
  for (const c of cases) {
    const want = accepts(c);
    assert.equal(valid(c), want, `${JSON.stringify(c)}: checkConfig ${want ? "accepts" : "refuses"} it`);
    if (want) ok++;
  }
  assert.ok(ok >= 20 && ok < cases.length - 40, `${ok} of ${cases.length} valid: both sides are exercised`);
});

// ---- the tool's inputs -----------------------------------------------------------------------------------------

test("check: lists require_measured, baseline_file and sarif_root, and its description names the new file", () => {
  const props = toolByName.get("optimizer_check").inputSchema.properties;
  assert.equal(props.require_measured.type, "boolean");
  assert.equal(props.baseline_file.type, "string");
  assert.equal(props.sarif_root.type, "string");
  assert.ok(props.save_baseline.description.includes(BASELINE_FILE));
  assert.ok(props.baseline_file.description.includes(LEGACY_BASELINE_FILE));
  assert.ok(toolByName.get("optimizer_check").description.includes(BASELINE_FILE));
});
