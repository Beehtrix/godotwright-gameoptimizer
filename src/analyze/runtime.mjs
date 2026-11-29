// Runtime-kit rules: addons/gameoptimizer is installed, but nothing makes GOQuality apply a tier. Other rules go
// quiet when the kit is present (they assume a tier sets resolution, upscaler and effects), so a kit that never
// applies hides those findings and changes nothing.
import { codeStrings } from "../deps.mjs";
import { analyzeSettings } from "./settings.mjs";
import { analyze as analyzeEnvironment } from "./environment.mjs";
import { analyze as analyzeTargets } from "./targets.mjs";
import { sdfgiOpenWorld, SDFGI_OPEN_WORLD } from "./world.mjs";

const KIT = "addons/gameoptimizer/";
const QUALITY = KIT + "go_quality.gd";
const GOVERNOR = KIT + "go_governor.gd";
// Findings that the audit leaves out while the kit is installed, and the rule family that makes each.
const MASKED = [
  { id: "settings/native-high-resolution", family: "settings" },
  { id: "environment/expensive-effects", family: "environment" },
  { id: "environment/volumetric-fog-resolution", family: "environment" },
  { id: SDFGI_OPEN_WORLD.id, family: "world" },
  { id: "target/steamdeck-native-resolution", family: "targets" },
];

const lineAt = (text, index) => text.slice(0, index).split("\n").length;

/** The code of a script without its comments (strings kept, lines kept), so a commented-out call does not count. */
export function withoutComments(text, cs = false) {
  const strip = (seg) => (cs ? seg.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, "")).replace(/\/\/[^\n]*/g, "") : seg.replace(/#[^\n]*/g, ""));
  let out = "";
  let i = 0;
  for (const s of codeStrings(text, cs)) {
    out += strip(text.slice(i, s.start)) + text.slice(s.start, s.end);
    i = s.end;
  }
  return out + strip(text.slice(i));
}

const call = (names) => new RegExp(`(?:\\b(?:${names})\\s*\\(|&?["'](?:${names})["'])`);
const APPLY = call("apply_tier");
const LOAD_SAVED = call("load_saved");
const AUTO_DETECT = call("auto_detect");
const SET_VALUE = /GOQuality\b["')\]]*\s*\.\s*set_value\s*\(/; // ConfigFile has a set_value too
const ON_READY = /\bapply_on_ready\s*=\s*true\b/;
const GOV_START = /GOGovernor\b["')\]]*\s*\.\s*(?:start\s*\(|call(?:_deferred)?\s*\(\s*&?["']start["'])/;
const GOV_ENABLED = /\benabled\s*=\s*true\b/;

/** Where each kind of GOQuality and GOGovernor use is in the game's own scripts and scenes (not the kit's). */
export function kitUse(project) {
  const hits = { apply: [], loadSaved: [], autoDetect: [], setValue: [], onReady: [], governor: [] };
  let scripts = 0;
  const first = (re, code, file) => {
    const m = re.exec(code);
    return m ? `${file}:${lineAt(code, m.index)}` : null;
  };
  for (const f of project.ext(".gd", ".cs", ".tscn", ".tres")) {
    if (f.startsWith(KIT)) continue;
    const text = project.text(f);
    if (!text) continue;
    const ext = f.slice(f.lastIndexOf(".") + 1);
    const code = ext === "gd" || ext === "cs" ? withoutComments(text, ext === "cs") : text;
    if (ext === "gd" || ext === "cs") scripts++;
    // A call counts in a file that names the autoload (GOQuality, or its path), so another apply_tier does not.
    if (/GOQuality|go_quality\.gd/.test(code)) {
      for (const [key, re] of [["apply", APPLY], ["loadSaved", LOAD_SAVED], ["autoDetect", AUTO_DETECT], ["setValue", SET_VALUE], ["onReady", ON_READY]]) {
        const at = first(re, code, f);
        if (at) hits[key].push(at);
      }
    }
    if (/GOGovernor|go_governor\.gd/.test(code)) {
      const at = first(GOV_START, code, f) ?? (/go_governor\.gd/.test(code) ? first(GOV_ENABLED, code, f) : null);
      if (at) hits.governor.push(at);
    }
  }
  return { ...hits, scripts };
}

/** Whether the project's copy of the kit turns a feature on by default: `@export var <name>: bool = true`. */
function defaultOn(project, file, name) {
  const text = project.text(file);
  if (!text) return null;
  const re = new RegExp(`^[ \\t]*(?:@export\\s+)?var\\s+${name}\\b[^=\\n]*=\\s*(true|false)\\b`, "m");
  const m = re.exec(text);
  return m ? { on: m[1] === "true", at: `${file}:${lineAt(text, m.index)}` } : null;
}

/** The tiers file GOQuality reads: tiers_path's default in the project's go_quality.gd. */
function tiersFile(project) {
  const m = /\bvar\s+tiers_path\b[^=\n]*=\s*"res:\/\/([^"]+)"/.exec(project.text(QUALITY) ?? "");
  return m ? m[1] : KIT + "quality_tiers.json";
}

/** Findings the kit keeps quiet: each family run again as if the kit were not there. */
function masked(project, ctx) {
  const without = { ...ctx, hasQualityKit: false };
  const runs = {
    settings: () => analyzeSettings(project, without),
    environment: () => (ctx.world ? analyzeEnvironment(project, without) : []),
    // The world rules run per scene with the cost map; this one only needs the scene and its summary.
    world: () => ((ctx.scenes ?? []).some((s) => sdfgiOpenWorld(s.flat, s.summary)) ? [SDFGI_OPEN_WORLD] : []),
    targets: () => analyzeTargets(project, without),
  };
  const out = [];
  for (const [family, run] of Object.entries(runs)) {
    const ids = MASKED.filter((m) => m.family === family).map((m) => m.id);
    for (const f of run()) if (ids.includes(f.id)) out.push({ id: f.id, title: f.title });
  }
  return out;
}

export function analyze(project, ctx = {}) {
  if (!project.exists(QUALITY)) return [];
  const use = kitUse(project);
  const onReady = defaultOn(project, QUALITY, "apply_on_ready");
  // GOQuality applies a tier in two ways only: apply_tier, or apply_on_ready (which runs load_saved and falls back
  // to apply_tier with the default tier). load_saved alone restores what save() wrote, and save() keeps the tier
  // that apply_tier set; auto_detect returns a name and applies nothing.
  if (use.apply.length || use.onReady.length || onReady?.on) return [];
  // The tiers file holds "default" and "tiers"; GOQuality reads apply_on_ready from it only if its script says so.
  const json = tiersFile(project);
  const readsJson = /["']apply_on_ready["']/.test(project.text(QUALITY) ?? "");
  const jsonOn = /"apply_on_ready"\s*:\s*true\b/.test(project.text(json) ?? "");
  if (readsJson && jsonOn) return [];

  const autoload = project.setting("autoload/GOQuality");
  const hidden = masked(project, ctx);
  const governorOn = defaultOn(project, GOVERNOR, "enabled");
  const governorStarted = use.governor.length > 0 || governorOn?.on;
  const evidence = [
    { file: QUALITY, autoload: typeof autoload === "string" ? "GOQuality" : "not registered", apply_on_ready: false, ...(onReady ? { at: onReady.at } : {}) },
    { calls: `no apply_tier in ${use.scripts} game script${use.scripts === 1 ? "" : "s"}` },
  ];
  if (use.loadSaved.length) evidence.push({ at: use.loadSaved[0], note: "load_saved() only restores a tier that apply_tier set and save() wrote; nothing calls apply_tier, so there is none to restore" });
  if (use.autoDetect.length) evidence.push({ at: use.autoDetect[0], note: "auto_detect() returns a tier name and applies nothing: pass it to apply_tier" });
  if (use.setValue.length) evidence.push({ at: use.setValue[0], note: "set_value() changes one key; the rest of the tier never applies" });
  if (jsonOn && !readsJson) evidence.push({ file: json, note: "apply_on_ready in the tiers file does nothing: GOQuality reads only default and tiers from it; apply_on_ready is a property of the autoload" });
  for (const h of hidden) evidence.push({ quiet_while_kit_installed: h.id, title: h.title });
  if (project.exists(GOVERNOR) && !governorStarted) evidence.push({ governor: "GOGovernor.start() is never called", severity: "info", note: "the frame-rate governor stays off: call GOGovernor.start(60) once the game runs, or leave it off on purpose" });
  return [
    {
      id: "runtime/kit-not-applied",
      severity: ctx.is3d === false && !hidden.length ? "low" : "medium",
      category: "settings",
      title: "The runtime kit is installed but no quality tier is ever applied",
      detail:
        `GOQuality changes nothing until a tier is applied: apply_tier(name) applies one, and apply_on_ready (an exported property of the GOQuality autoload, off by default) applies the saved tier or the default one from ${json} when the game starts. No game script calls apply_tier and apply_on_ready is off, so resolution scale, upscaler, shadows, LOD and effects stay as the project settings have them. The audit treats an installed kit as the place where those are scaled, so it keeps quiet about them${hidden.length ? ` (here: ${hidden.map((h) => h.id).join(", ")})` : ""}. Apply a tier at start, in the main scene or the first autoload: if not GOQuality.load_saved(): GOQuality.apply_tier(GOQuality.auto_detect()). Or set apply_on_ready = true on go_quality.gd (a re-install with optimizer_fix install writes the default back), or on the autoload's node if GOQuality is registered as a scene.` +
        (typeof autoload === "string" ? "" : " The GOQuality autoload is not registered either: optimizer_fix install registers it, or enable the plugin in Project Settings > Plugins."),
      evidence,
      metric: { scripts: use.scripts, masked: hidden.map((h) => h.id), governor_started: !!governorStarted },
      fix: null,
      gain: "the quality tiers (and the rules that assume them) take effect",
      risk: "code",
    },
  ];
}

export const EXPLAIN = {
  "runtime-kit": {
    title: "The runtime kit: installed is not applied",
    findings: ["runtime/kit-not-applied"],
    text: "optimizer_fix install copies addons/gameoptimizer into the game and registers its autoloads, but the autoloads wait to be told. GOQuality applies a tier only through apply_tier(name), or by itself when its exported apply_on_ready is true (off by default): then it runs load_saved() and falls back to apply_tier with the tiers file's default. load_saved() alone restores what save() wrote, which needs a tier applied first, and auto_detect() only returns a name. GOGovernor stays off until GOGovernor.start(fps) (or its exported enabled is true). While the kit is installed the audit does not report native high resolution, costly environment effects, a raised volumetric fog buffer, SDFGI on an open world or the Steam Deck's native resolution, because a tier handles them; a kit that never applies leaves them as they are. The usual start: if not GOQuality.load_saved(): GOQuality.apply_tier(GOQuality.auto_detect()), then GOGovernor.start(60) where the game should hold a frame rate. A settings menu calls set_value for single keys and save() to keep the choice.",
    check: "optimizer_audit again: runtime/kit-not-applied is gone once a script calls apply_tier or apply_on_ready is on. optimizer_bench with tier low and tier ultra shows the range the tiers give.",
  },
};
