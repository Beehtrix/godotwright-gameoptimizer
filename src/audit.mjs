// The audit: reads a project, builds the world model of its scenes and runs every rule.
import { Project } from "./project.mjs";
import { World, summarize } from "./world.mjs";
import { buildCostMap } from "./costmap.mjs";
import { analyzeWorld } from "./analyze/world.mjs";
import { analyzeTextures } from "./analyze/textures.mjs";
import { analyzeSettings } from "./analyze/settings.mjs";
import { analyzeScripts } from "./analyze/scripts.mjs";
import { analyzeShaders } from "./analyze/shaders.mjs";
import { modelsWithoutLods } from "./fix/settings.mjs";
import { loadConfig, applyIgnores } from "./config.mjs";
import { analyze as analyzeAudio } from "./analyze/audio.mjs";
import { analyze as analyzeMaterials } from "./analyze/materials.mjs";
import { analyze as analyzeEnvironment } from "./analyze/environment.mjs";
import { analyze as analyzeCanvas } from "./analyze/canvas.mjs";
import { analyze as analyzePhysics } from "./analyze/physics.mjs";
import { analyze as analyzeLoadTime } from "./analyze/loadtime.mjs";
import { analyze as analyzeTargets, exportsDesktop } from "./analyze/targets.mjs";
import { analyze as analyzeExport } from "./analyze/export.mjs";
import { analyze as analyzeRuntime } from "./analyze/runtime.mjs";
import { runBound } from "./bench.mjs";

/** Rule families that see the whole project: each gets (project, ctx) and returns findings. */
const FAMILIES = [analyzeAudio, analyzeMaterials, analyzeEnvironment, analyzeCanvas, analyzePhysics, analyzeLoadTime, analyzeTargets, analyzeRuntime, analyzeExport];
export { TARGETS } from "./config.mjs";

const SEVERITY = { high: 0, medium: 1, low: 2, info: 3 };

/**
 * Scenes worth a world model: the main scene and every scene no other scene instances, largest first. The chunk and
 * stand-in scenes the partition fix wrote are not: they are parts of the scene they were cut from, which streams
 * them (a prop placed only in chunks is still an instanced scene, not a world of its own).
 */
export function worldScenes(project, world, { scene, limit = 6 } = {}) {
  if (scene) return [project.rel(scene)];
  const scenes = project.ext(".tscn").filter((f) => !f.startsWith("addons/"));
  const generated = project.streamedScenes().generated;
  const instanced = new Set();
  for (const f of scenes) {
    const sc = world.scene(f);
    if (!sc) continue;
    for (const n of sc.nodes.list) if (n.instance) instanced.add(n.instance);
  }
  const main = project.mainScene;
  const tops = scenes.filter((f) => (!instanced.has(f) || f === main) && !generated(f));
  // Rank by size on disk first (cheap), keep the main scene.
  const ranked = tops.map((f) => ({ f, size: (project.text(f) ?? "").length })).sort((a, b) => b.size - a.size).map((x) => x.f);
  const pick = ranked.slice(0, limit);
  if (main && !pick.includes(main) && project.exists(main) && !generated(main)) pick.unshift(main);
  return pick;
}

export function audit(root, options = {}) {
  const started = Date.now();
  const project = root instanceof Project ? root : new Project(root);
  const world = new World(project);
  const config = loadConfig(project);
  const target = options.target ?? config.target ?? "desktop";
  const scenes = worldScenes(project, world, options);
  const findings = [];
  const sceneReports = [];
  const flats = [];
  let is3d = false;
  let openWorld = false;
  let manyBodies = false;
  for (const s of scenes) {
    const flat = world.flatten(s);
    const summary = summarize(flat);
    flats.push({ scene: s, flat, summary });
    if (summary.meshInstances + summary.multimeshes + summary.lights === 0) continue;
    is3d = true;
    const map = buildCostMap(flat.objects, { cellSize: options.cellSize, viewDistance: options.viewDistance });
    const extent = summary.extent ? Math.max(summary.extent[0], summary.extent[2]) : 0;
    if (extent >= 500) openWorld = true;
    if (summary.bodies >= 200) manyBodies = true;
    findings.push(...analyzeWorld(flat, summary, map, project));
    sceneReports.push({ scene: s, summary, costmap: { cellSize: map.cellSize, columns: map.columns, rows: map.rows, totals: map.totals, hotspots: map.hotspots.map((h) => ({ center: h.center, viewTriangles: h.viewTriangles, viewDraws: h.viewDraws, objects: h.objects })) } });
  }
  if (!is3d) is3d = project.ext(".glb", ".gltf", ".obj").length > 0 || project.ext(".gd").some((f) => /Node3D|MeshInstance3D|Camera3D/.test(project.text(f) ?? ""));
  const tex = analyzeTextures(project);
  findings.push(...tex.findings);
  const noLods = modelsWithoutLods(project);
  if (noLods.length) {
    noLods.sort((a, b) => b.triangles - a.triangles);
    findings.push({ id: "models/lods-disabled", severity: noLods.some((m) => m.triangles >= 50000) ? "medium" : "low", category: "geometry", title: `${noLods.length} models are imported without mesh LODs`, detail: "Godot generates LODs on import and switches between them by size on screen, for free at run time. These models have generate_lods off, so they are drawn at full detail at any distance.", evidence: noLods.slice(0, 8), fix: { fix: "lods" }, gain: "fewer triangles for distant models", risk: "reimport" });
  }
  const scripts = analyzeScripts(project);
  findings.push(...scripts.findings);
  if (!openWorld && scripts.findings.some((f) => f.id === "script/mesh-node-per-object" || f.id === "script/mesh-built-on-main-thread")) openWorld = true; // a world built from code
  const hasQualityKit = project.exists("addons/gameoptimizer/go_quality.gd");
  // What the settings rules saw: the settings fix recommends from the same (audit().ctx), so it writes what
  // settings/recommended lists. exportsDesktop (only with export presets): whether one ships S3TC/BPTC textures.
  const desktop = exportsDesktop(project);
  const settingsCtx = { is3d, openWorld, manyBodies, hasQualityKit, target, ...(desktop === undefined ? {} : { exportsDesktop: desktop }) };
  findings.push(...analyzeSettings(project, settingsCtx));
  findings.push(...analyzeShaders(project));
  const ctx = { is3d, openWorld, manyBodies, hasQualityKit, target, config, world, scenes: flats };
  for (const family of FAMILIES) findings.push(...family(project, ctx));
  if (is3d && !hasQualityKit) {
    findings.push({ id: "runtime/no-quality-tiers", severity: "medium", category: "settings", title: "No scalable quality settings", detail: "One fixed set of render settings fits one class of GPU. The runtime kit adds quality tiers (low to cinematic) that change resolution scale, upscaler, shadows, GI and effects at run time, an adaptive governor that holds the frame rate, a streaming node, a time-sliced spawn queue and a shader prewarmer.", fix: { fix: "install" }, risk: "safe" });
  }
  const kept = applyIgnores(findings, config);
  const list = [...kept.findings];
  findings.splice(0, findings.length, ...list);
  findings.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  findings.forEach((f, i) => (f.n = i + 1));
  const counts = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const result = {
    project: { root: project.root, name: project.name, renderer: project.renderer, engine: project.engineVersion, main_scene: project.mainScene, files: project.files.length, scripts: scripts.scripts, target },
    scenes: sceneReports,
    textures: { count: tex.inventory.length, vram_mb: Math.round(tex.vramBytes / 1048576) },
    counts,
    score: score(counts),
    findings,
    ...(kept.ignored.length ? { ignored: kept.ignored } : {}),
    // A baseline benchmark run, when there is one, says what bounds the frame: the plan marks the steps that act on it.
    // The settings step audits again for its context: it gets the target when it would not pick this one itself.
    plan: plan(findings, project.root, runBound(project, "baseline"), target !== (config.target ?? "desktop") ? { settings: { target } } : {}),
    ms: Date.now() - started,
  };
  // Not enumerable: the JSON of the audit stays as it was; the settings fix reads it.
  Object.defineProperty(result, "ctx", { value: settingsCtx, enumerable: false });
  return result;
}

function score(c) {
  return Math.max(0, 100 - c.high * 12 - c.medium * 5 - c.low * 2);
}

const ORDER = ["install", "policy", "settings", "physics", "export", "textures", "audio", "lods", "lights", "ranges", "instancing", "partition", "origin"];
const STEP = {
  install: { title: "Install the runtime kit (quality tiers, governor, streamer, spawn queue, prewarm, probe)", risk: "safe" },
  policy: { title: "Culling rules for nodes that scripts create at run time (GOWorldPolicy)", risk: "visual-safe" },
  settings: { title: "Write the recommended project settings", risk: "safe" },
  textures: { title: "VRAM-compress and mipmap the textures used in 3D, then re-import", risk: "reimport" },
  physics: { title: "Physics interpolation and a physics step cap, so motion stays smooth on fast screens and a slow step cannot snowball", risk: "gameplay" },
  export: { title: "Export presets: the shader baker and binary scripts", risk: "safe" },
  origin: { title: "Floating origin: GOOrigin shifts the world back when the player goes far from the origin", risk: "structural" },
  audio: { title: "Compress long WAV imports (music and ambience), then re-import", risk: "reimport" },
  lods: { title: "Turn on mesh LODs and shadow meshes for imported models, then re-import", risk: "reimport" },
  lights: { title: "Give omni and spot lights a distance fade", risk: "visual-safe" },
  ranges: { title: "Give small objects a visibility range sized from their own box; stop tiny ones casting shadows", risk: "visual-safe" },
  instancing: { title: "Merge repeated meshes into one MultiMesh per world cell (a trade: far fewer nodes, coarser culling; keep it only if the benchmark agrees)", risk: "structural, measure" },
  partition: { title: "Partition the world scene into streamed chunks", risk: "structural" },
};

// How much a step can change: a merged finding whose own fix arguments do more than the plain fix (paraboloid,
// size_limit) raises the step's risk to its own. "reimport" and "measure" say what to do after, and stay.
const RISK_RANK = { none: 0, safe: 0, "visual-safe": 1, reimport: 2, visual: 3, structural: 4 };
const AFTER = new Set(["reimport", "measure"]);
function stepRisk(base, raised) {
  const parts = base.split(", ");
  const rank = Math.max(...parts.map((p) => RISK_RANK[p] ?? 0));
  const top = raised.filter((r) => (RISK_RANK[r] ?? 0) > rank).sort((a, b) => RISK_RANK[b] - RISK_RANK[a])[0];
  return top ? [top, ...parts.filter((p) => AFTER.has(p))].join(", ") : base;
}

const shellWord = (v) => (/^[\w@%+=:,./-]+$/.test(String(v)) ? String(v) : JSON.stringify(String(v)));

/**
 * The command line of an optimizer_fix call: the project as the positional after the fix, then every other input
 * as the CLI parses it back (true as --name, false as --no-name, a list joined with commas).
 */
export function fixCommand(args) {
  const parts = ["gameoptimizer", "fix", shellWord(args.fix)];
  if (args.project !== undefined && args.project !== null) parts.push(shellWord(args.project));
  for (const [k, v] of Object.entries(args)) {
    if (k === "fix" || k === "project" || v === undefined || v === null) continue;
    const flag = k.replace(/_/g, "-");
    if (v === true) parts.push(`--${flag}`);
    else if (v === false) parts.push(`--no-${flag}`);
    else parts.push(`--${flag}`, shellWord(Array.isArray(v) ? v.join(",") : v));
  }
  return parts.join(" ");
}

/**
 * The fixes in the order to apply them, each with the findings it settles and how to verify it. Each step is a
 * ready call: `args` (with the project when `root` is given) and the same call as a command line in `cli`.
 * `bound` is the frame-bound verdict of a measured run (bench.mjs frameBound, or runBound of the baseline): the plan
 * then carries it as `measured` {bound, text, fixes}, and when it names one bound (not unknown, not mixed) the
 * steps whose fix acts on that bound get `matters: true`. `stepArgs` adds arguments to the step of a fix, by fix
 * name ({settings: {target: "mobile"}}).
 */
export function plan(findings, root, bound = null, stepArgs = {}) {
  const steps = new Map();
  for (const f of findings) {
    if (!f.fix) continue;
    const key = f.fix.fix + (f.fix.scene ? `|${f.fix.scene}` : "");
    if (!steps.has(key)) steps.set(key, { fix: f.fix.fix, scene: f.fix.scene, findings: [], args: {}, raised: [] });
    const st = steps.get(key);
    st.findings.push(f.id);
    for (const [k, v] of Object.entries(f.fix)) if (k !== "fix") st.args[k] = v;
    if (f.risk && Object.keys(f.fix).some((k) => k !== "fix" && k !== "scene")) st.raised.push(f.risk);
  }
  const list = [...steps.values()].sort((a, b) => ORDER.indexOf(a.fix) - ORDER.indexOf(b.fix));
  const fixes = Array.isArray(bound?.fixes) ? bound.fixes : [];
  const decisive = !!bound && bound.bound !== "unknown" && bound.bound !== "mixed";
  const out = list.map((s, i) => {
    const args = { ...(root ? { project: root } : {}), fix: s.fix, ...s.args, ...(stepArgs[s.fix] ?? {}) };
    return {
      step: i + 1,
      title: STEP[s.fix].title + (s.scene ? ` (${s.scene})` : ""),
      tool: "optimizer_fix",
      args,
      cli: fixCommand(args),
      settles: s.findings,
      risk: stepRisk(STEP[s.fix].risk, s.raised),
      ...(decisive && fixes.includes(s.fix) ? { matters: true } : {}),
      ...(s.fix === "instancing" && !findings.some((f) => f.id === "world/repeated-mesh-nodes" && f.severity === "high") ? { optional: true, when: "Skip it unless node count or load time is the problem: Forward+ already batches identical meshes, and partition streams them as they are." } : {}),
    };
  });
  const manual = findings.filter((f) => !f.fix && f.severity !== "info").map((f) => f.id);
  const measured = bound ? { measured: { bound: bound.bound, text: bound.text, fixes } } : {};
  return { steps: out, manual, verify: "After each step: optimizer_bench with the same route, then optimizer_compare against the baseline. Undo a step that made it worse with optimizer_undo.", ...measured };
}
