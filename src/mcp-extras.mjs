// MCP resources, prompts and completions: the guides an agent can read before it starts, the explain topics as
// documents, and the optimization loops as prompts that spell out each tool call. mcp.mjs serves them.
import { readFileSync } from "node:fs";
import { EXPLAIN } from "./explain.mjs";
import { TARGETS } from "./audit.mjs";
import { toolByName } from "./tools.mjs";

const MD = "text/markdown";
const EXPLAIN_PREFIX = "gameoptimizer://explain/";

/** A request the client got wrong; mcp.mjs answers it with JSON-RPC -32602 (invalid params). */
export class InvalidParams extends Error {
  constructor(message, data) {
    super(message);
    this.data = data;
  }
}

// Files are read from the package (next to src/), never from the current folder: the server runs in the game's folder.
const packageFile = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

/** The lines from `heading` up to the next heading of the same level; the whole text when the heading is missing. */
function section(markdown, heading) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.indexOf(heading);
  if (start < 0) return markdown;
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start, end < 0 ? undefined : end).join("\n").trim() + "\n";
}

const LOOP_HEADING = "## Using the optimizer on a Godot project";

// Read on every request, so the text is always the one this package ships.
const GUIDES = [
  { uri: "gameoptimizer://guide/loop", name: "guide-loop", title: "Using the optimizer on a Godot project", description: "The measured loop (audit, baseline, one fix at a time, compare, keep or undo), worlds built from code, and the rules of thumb. From AGENTS.md.", read: () => section(packageFile("AGENTS.md"), LOOP_HEADING) },
  { uri: "gameoptimizer://guide/skill", name: "guide-skill", title: "Skill: optimizing a Godot game", description: "The gameoptimizer agent skill (SKILL.md): the loop, worlds built from code and .pck games, choosing parameters.", read: () => packageFile("skills/gameoptimizer/SKILL.md") },
  { uri: "gameoptimizer://runtime/api", name: "runtime-api", title: "Runtime kit API", description: "The GDScript kit that optimizer_fix install adds: GOQuality, GOGovernor, GOStreamer, GOSpawnQueue, GOPrewarm, GOLod, GOWorldPolicy, GOProbe.", read: () => packageFile("runtime/addons/gameoptimizer/README.md") },
];

// A finding list entry that ends in "/" stands for every id that starts with it.
const idList = (findings) => (findings ?? []).map((f) => (f.endsWith("/") ? `\`${f}*\`` : `\`${f}\``)).join(", ");

function renderExplain(topic) {
  const e = EXPLAIN[topic];
  const out = [`# ${e.title ?? topic}`, "", e.text ?? ""];
  if (e.findings?.length) out.push("", `Finding ids: ${idList(e.findings)}`);
  if (e.check) out.push("", `Check: ${e.check}`);
  // Fields a rule family adds later are shown too, so the document never hides what optimizer_explain returns.
  for (const [k, v] of Object.entries(e)) if (!["title", "text", "findings", "check"].includes(k) && typeof v === "string") out.push("", `${k[0].toUpperCase()}${k.slice(1)}: ${v}`);
  out.push("", `As JSON: optimizer_explain {"topic": ${JSON.stringify(topic)}}`);
  return out.join("\n") + "\n";
}

/** The topic for a topic name or a finding id: an exact id beats a prefix entry such as "live/". */
function explainTopic(key) {
  if (Object.hasOwn(EXPLAIN, key)) return key;
  const entries = Object.entries(EXPLAIN);
  return entries.find(([, e]) => e.findings?.includes(key))?.[0] ?? entries.find(([, e]) => e.findings?.some((f) => f.endsWith("/") && key.startsWith(f)))?.[0] ?? null;
}

const explainResource = (topic) => {
  const e = EXPLAIN[topic];
  return { uri: EXPLAIN_PREFIX + encodeURIComponent(topic), name: `explain/${topic}`, title: e.title ?? topic, description: `Why it costs in Godot, how the fix works, what to check afterwards.${e.findings?.length ? ` Covers ${e.findings.map((f) => (f.endsWith("/") ? `${f}*` : f)).join(", ")}.` : ""}`, mimeType: MD };
};

export const RESOURCES = [...GUIDES.map(({ read, ...r }) => ({ ...r, mimeType: MD })), ...Object.keys(EXPLAIN).map(explainResource)];

export const RESOURCE_TEMPLATES = [
  { uriTemplate: `${EXPLAIN_PREFIX}{topic}`, name: "explain", title: "Explain a topic or a finding id", description: `What a finding means, why it costs performance in Godot, how the fix works and what to check. {topic} is a topic (${Object.keys(EXPLAIN).join(", ")}) or a finding id from optimizer_audit or optimizer_census, e.g. world/monolithic-scene.`, mimeType: MD },
];

/** {text, mimeType} of a resource, or null when the uri names none. */
export function readResource(uri) {
  if (typeof uri !== "string") return null;
  const guide = GUIDES.find((g) => g.uri === uri);
  if (guide) return { text: guide.read(), mimeType: MD };
  if (!uri.startsWith(EXPLAIN_PREFIX)) return null;
  let key;
  try {
    key = decodeURIComponent(uri.slice(EXPLAIN_PREFIX.length)).toLowerCase();
  } catch {
    return null; // a malformed %-escape names nothing
  }
  const topic = key && explainTopic(key);
  return topic ? { text: renderExplain(topic), mimeType: MD } : null;
}

// Prompts. A tool call is written as `tool {json}` with the user's values in it, so an agent can run it as it stands.
function call(tool, args) {
  const body = Object.entries(args).filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ");
  return `\`${tool} {${body}}\``;
}

// A path as one shell word, for the command line in the CI prompt.
const shellWord = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

const projectArg = { name: "project", title: "Project", description: "Folder of the Godot project (the one with project.godot), or a path inside it.", required: true };
// The budgets of the ci-budget example (exported so the test holds them against optimizer_check's schema).
export const CI_EXAMPLE = { score_min: 70, high_max: 0, texture_vram_mb_max: 1024 };
const KEEP = (p) => `Verdict "improvement, picture unchanged": keep it and commit. "regression": ${call("optimizer_undo", { project: p })}. "the picture changed": look at the station screenshots (\`shots\`), then keep, tune and try again, or undo.`;

function optimizeText({ project: p, target: t }) {
  return `Optimize the Godot 4 project at ${p}${t ? ` for ${t} hardware` : ""}. Measure before and after every change and keep only what the numbers support. Every tool returns JSON. Coming back to a project? ${call("optimizer_status", { project: p })} says where it stands in the loop and gives the next call.

1. ${call("optimizer_audit", { project: p, target: t })}: ranked findings with evidence, and \`plan.steps\`: the fixes in order, each a ready call (its \`tool\` and \`args\`; add "project"). \`plan.manual\` lists the findings that are code or content changes. Needs no Godot.
2. ${call("optimizer_bench", { project: p, label: "baseline" })}: frame times, hitches, draw calls, memory and a screenshot per station, on a route through the predicted hotspots. Needs Godot 4 (pass "godot" or set GODOT). Without Godot, say so in your report and rely on the audit's static numbers.
3. For each plan step, in order (skip a step marked \`optional\` unless node count or load time is the problem):
   a. Commit to git first when the step's risk is structural (instancing, partition).
   b. ${call("optimizer_fix", { project: p, fix: "<fix>", dry_run: true })} with the step's args when unsure what it touches, then the same call without dry_run.${t ? ` Pass "target": "${t}" to the settings fix.` : ""}
   c. ${call("optimizer_bench", { project: p, label: "<fix>" })}; add "reimport": true after textures, audio or lods.
   d. ${call("optimizer_compare", { project: p, run: "<fix>" })}.
   e. ${KEEP(p)} The inputs to tune: pixels, cell_size, load_radius, far_radius.
4. For each id in \`plan.manual\`: ${call("optimizer_explain", { topic: "<finding id>" })}, change the code or content it names, then run the audit again: the finding should be gone.
5. A world built from code (the audit finds few mesh instances, yet the game has a world) or a game that is only a .pck: ${call("optimizer_census", { project: p })} (for a .pck: ${call("optimizer_census", { pack: "<game.pck>" })}), then ${call("optimizer_fix", { project: p, fix: "policy" })} when it reports objects without a range, and the census again with another label.

Report the fixes kept, each with before and after (fps_p50, frame_ms p99, hitches, draw calls, video memory), the fixes undone and why, and the manual changes left. ${call("optimizer_report", { project: p })} writes that as Markdown for a pull request.
`;
}

function stutterText({ project: p, scene: s }) {
  const at = { project: p, scene: s };
  return `Remove the stutter (hitches: single long frames) from the Godot 4 project at ${p}${s ? `, scene ${s}` : ""}. An average frame rate hides hitches; the fly mode of the benchmark shows them.

1. ${call("optimizer_bench", { ...at, label: "fly-baseline", mode: "fly" })}: the camera moves along the route, which exercises streaming and first sights. Read \`hitch_count\`, \`hitches\` (each with its position, the chunks loading and the pipelines compiled on that frame), \`pipeline_compiles\` and \`frame_ms.p99\`. Needs Godot 4.
2. ${call("optimizer_audit", at)}: the findings with category "hitches" name the script and line of main-thread work: script/load-in-frame, script/load-reachable-from-frame, script/instantiate-in-loop, script/load-in-loop, script/trimesh-in-loop, script/mesh-built-on-main-thread.
3. ${call("optimizer_census", at)} when the world is built from code: what processes every frame and which script built what (\`built_by\`).
4. Match each hitch to its cause:
   - Pipelines compiled on the hitch frame: a material was drawn for the first time. ${call("optimizer_fix", { project: p, fix: "install" })}, then run GOPrewarm behind the loading screen (pass the chunk scenes too when the world streams):

         var prewarm := GOPrewarm.new()
         add_child(prewarm)
         await prewarm.run([get_tree().current_scene])

     ${call("optimizer_explain", { topic: "shader-stutter" })}.
   - Chunks loading on the hitch frame: lower \`frame_budget_ms\` on the GOStreamer nodes or turn on \`threaded_instantiate\`. ${call("optimizer_explain", { topic: "streaming" })}.
   - load(), instantiate() or add_child() in game code: spread the work over frames with the GOSpawnQueue autoload (the install fix adds it):

         GOSpawnQueue.instantiate_async("res://enemy.tscn", parent, func(node): pass)
         GOSpawnQueue.add(parent, packed_scene, func(node): pass)

     For other resources use ResourceLoader.load_threaded_request and take the result with load_threaded_get once it is loaded. ${call("optimizer_explain", { topic: "scripts" })}.
   - Collision shapes or meshes built in loops: build each shape once and share it, or build the mesh in a WorkerThreadPool task and assign it with call_deferred.
5. ${call("optimizer_bench", { ...at, label: "fly-after", mode: "fly" })}, then ${call("optimizer_compare", { project: p, baseline: "fly-baseline", run: "fly-after" })}: hitches and frame time p99 should drop. Take back a fix that made it worse with ${call("optimizer_undo", { project: p })}, a code change with git.
`;
}

function vramText({ project: p }) {
  return `Lower the video memory of the Godot 4 project at ${p}. Every texture of every loaded scene is in VRAM in full, so textures are the usual budget.

1. ${call("optimizer_textures", { project: p })}: every texture with its size, import mode and estimated GPU memory, largest first; \`vram_mb\` now and \`vram_mb_if_fixed\` after the textures fix.
2. ${call("optimizer_audit", { project: p })}: the textures/ findings (textures/uncompressed-3d, textures/no-mipmaps-3d, textures/oversized, textures/embedded-in-models, textures/not-imported) with the files as evidence.
3. ${call("optimizer_bench", { project: p, label: "baseline" })} unless a baseline exists: the measured "texture memory MB" and "video memory MB". Needs Godot 4.
4. ${call("optimizer_fix", { project: p, fix: "textures", dry_run: true })}, then the same without dry_run: VRAM compression and mipmaps in the .import files of the textures used in 3D. Add "size_limit": 2048 to also cap huge textures at 2048 pixels.
5. ${call("optimizer_bench", { project: p, label: "textures", reimport: true })} (re-imports first; ${call("optimizer_import", { project: p })} only imports), then ${call("optimizer_compare", { project: p, run: "textures" })}: texture and video memory should drop with the picture unchanged. ${KEEP(p)}
6. Textures embedded in .glb files (textures/embedded-in-models) are not touched by the fix: models that share a texture each carry a copy. Export shared textures as files next to the models.
7. In an open world, streaming also keeps the textures of far chunks out of memory: ${call("optimizer_explain", { topic: "streaming" })}.
`;
}

function mobileText({ project: p }) {
  const bench = (label, more = {}) => call("optimizer_bench", { project: p, label, renderer: "mobile", ...more });
  return `Make the Godot 4 project at ${p} run well on phones and tablets.

1. ${call("optimizer_audit", { project: p, target: "mobile" })}: the rules and recommended settings for mobile hardware, and a plan. Needs no Godot.
2. ${bench("mobile-baseline")}: a baseline with the Mobile renderer. A desktop GPU is far faster than a phone: compare draw calls, primitives and memory, and treat milliseconds as relative.
3. ${call("optimizer_fix", { project: p, fix: "settings", target: "mobile", dry_run: true })}, then the same without dry_run: the project settings recommended for mobile. Android exports need ETC2/ASTC textures: an editor on a desktop imports them only when rendering/textures/vram_compression/import_etc2_astc is true, so turn it on before the textures are imported.
4. The other plan steps in order, each followed by ${bench("<fix>")} (add "reimport": true after textures, audio or lods) and ${call("optimizer_compare", { project: p, baseline: "mobile-baseline", run: "<fix>" })}. ${KEEP(p)}
5. Quality tiers: ${call("optimizer_fix", { project: p, fix: "install" })} adds GOQuality and GOGovernor. At start, pick a tier for the device and hold a frame rate:

       GOQuality.apply_tier(GOQuality.auto_detect())
       GOGovernor.start(30.0)  # or 60.0 on fast devices

   Tune the low and medium tiers for phones in addons/gameoptimizer/quality_tiers.json (scaling_3d_scale, msaa_3d, shadow sizes, ssao, glow), then measure the range: ${bench("tier-low", { tier: "low" })} and ${bench("tier-medium", { tier: "medium" })}. ${call("optimizer_explain", { topic: "quality-tiers" })}.
`;
}

// The budgets optimizer_check knows, read from its schema, so the prompt never names one it does not have.
function budgets() {
  const props = Object.entries(toolByName.get("optimizer_check")?.inputSchema.properties?.budgets?.properties ?? {});
  const measured = ([, d]) => /^measured/.test(d?.description ?? "");
  return { fromFiles: props.filter((b) => !measured(b)).map(([k]) => k), measured: props.filter(measured).map(([k]) => k) };
}

function ciText({ project: p }) {
  const b = budgets();
  const lists = b.fromFiles.length ? ` Budgets on the audit's numbers need no Godot: ${b.fromFiles.join(", ")}. The measured ones read an optimizer_bench report, so CI needs Godot for them (without a report they are skipped): ${b.measured.join(", ")}.` : "";
  return `Guard the performance of the Godot 4 project at ${p} in CI, so a pull request that makes it slower fails.

1. ${call("optimizer_audit", { project: p })}: today's numbers: \`score\`, \`counts\` (high, medium, low), \`textures.vram_mb\` and the hotspots of each scene (viewTriangles, viewDraws). Set each budget a little worse than today, so the check passes now and fails on a step back.
2. Write the budgets into gameoptimizer.json at the project root, for example \`${JSON.stringify({ budgets: CI_EXAMPLE })}\`.${lists}
3. ${call("optimizer_check", { project: p, save_baseline: true })}: records today's findings in .gameoptimizer/audit-baseline.json. Commit that file (\`git add -f\` when .gameoptimizer/ is ignored): with "new_only" the findings budgets then count only findings that are not in it.
4. ${call("optimizer_check", { project: p, new_only: true })}: pass or fail per budget, with value and limit. Fix or loosen what fails before CI enforces it.
5. In CI: \`npx -y github:laaielichter/godotwright-gameoptimizer check ${shellWord(p)} --new-only --sarif gameoptimizer.sarif\` exits 1 when a budget fails (the same as ${call("optimizer_check", { project: p, new_only: true, sarif: "gameoptimizer.sarif" })}). Upload the SARIF file with github/codeql-action/upload-sarif, so the findings show as code scanning alerts on the pull request.
`;
}

export const PROMPTS = [
  { name: "optimize", title: "Optimize a Godot project", description: "The whole measured loop: audit, baseline benchmark, one fix at a time with a benchmark and a comparison after each, keep or undo, then the manual findings.", arguments: [projectArg, { name: "target", title: "Target", description: `Hardware the game ships on: ${TARGETS.join(", ")} (default desktop).` }], text: optimizeText },
  { name: "fix-stutter", title: "Fix stutter and hitches", description: "Find and remove hitches: a fly-through benchmark, the script rules for main-thread work, the live census, GOSpawnQueue and GOPrewarm.", arguments: [projectArg, { name: "scene", title: "Scene", description: "Scene to measure, as a res:// or project-relative path (default: the main scene)." }], text: stutterText },
  { name: "reduce-vram", title: "Reduce video memory", description: "The texture report, the textures fix with a re-import, and a benchmark comparison of texture and video memory.", arguments: [projectArg], text: vramText },
  { name: "optimize-for-mobile", title: "Optimize for mobile", description: "Audit for mobile hardware, the mobile project settings, the plan's fixes measured on the Mobile renderer, and quality tiers for phones.", arguments: [projectArg], text: mobileText },
  { name: "ci-budget", title: "Performance budgets in CI", description: "Budgets in gameoptimizer.json, a saved baseline so only new problems fail, optimizer_check in CI and SARIF for code scanning.", arguments: [projectArg], text: ciText },
];

/** The arguments as strings, checked against the prompt's list: unknown, non-string or missing required ones are refused. */
function promptArgs(prompt, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) throw new InvalidParams(`Arguments of prompt ${prompt.name} must be an object of strings.`);
  const names = prompt.arguments.map((a) => a.name);
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (!names.includes(k)) throw new InvalidParams(`Unknown argument "${k}" for prompt ${prompt.name}. Arguments: ${names.join(", ")}.`, { argument: k });
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") throw new InvalidParams(`Argument "${k}" of prompt ${prompt.name} must be a string.`, { argument: k });
    if (v.trim()) out[k] = v.trim();
  }
  for (const a of prompt.arguments) if (a.required && out[a.name] === undefined) throw new InvalidParams(`Missing required argument "${a.name}" for prompt ${prompt.name}.`, { argument: a.name });
  if (out.target !== undefined && !TARGETS.includes(out.target)) throw new InvalidParams(`Argument "target" must be one of ${TARGETS.join(", ")}, got ${JSON.stringify(out.target)}.`, { argument: "target" });
  return out;
}

/** {description, messages} for prompts/get; null for an unknown prompt; throws InvalidParams for bad arguments. */
export function getPrompt(name, args = {}) {
  const prompt = PROMPTS.find((p) => p.name === name);
  if (!prompt) return null;
  const text = prompt.text(promptArgs(prompt, args));
  return { description: prompt.description, messages: [{ role: "user", content: { type: "text", text } }] };
}

/** Values for completion/complete: explain topics for the template, targets for prompts. Prefix matches first. */
export function complete(ref, argument) {
  const value = typeof argument?.value === "string" ? argument.value.toLowerCase() : "";
  let options = [];
  if (ref?.type === "ref/prompt") {
    const prompt = PROMPTS.find((p) => p.name === ref.name);
    if (!prompt) throw new InvalidParams(`Unknown prompt: ${ref.name}`);
    if (argument?.name === "target") options = TARGETS;
  } else if (ref?.type === "ref/resource") {
    if (ref.uri === RESOURCE_TEMPLATES[0].uriTemplate && argument?.name === "topic") options = Object.keys(EXPLAIN);
  } else throw new InvalidParams('completion/complete needs a ref of type "ref/prompt" or "ref/resource".');
  const hits = [...options.filter((o) => o.startsWith(value)), ...options.filter((o) => !o.startsWith(value) && o.includes(value))];
  return { values: hits.slice(0, 100), total: hits.length, hasMore: hits.length > 100 };
}
