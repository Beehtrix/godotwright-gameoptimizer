// Export preset rules (export_presets.cfg): what a preset ships that costs the player time on every launch. Every
// key, value, default and platform here was checked against the engine source, 4.3-stable to master:
// editor/export/editor_export.cpp (what is saved where), editor/export/editor_export_platform_pc.cpp,
// platform/{android,macos}/export/export_plugin.cpp and editor/export/editor_export_platform_apple_embedded.cpp
// (the shader_baker/enabled option and the renderer each one bakes for), editor/export/shader_baker_export_plugin.cpp
// and modules/gdscript/register_types.cpp (script_export_mode).
import { parseSections } from "../godot/tscn.mjs";
import { targetRenderer } from "./targets.mjs";
import { FEEL_EXPLAIN } from "./physics.mjs";

export const PRESETS_FILE = "export_presets.cfg";
/** In [preset.N.options]; a bool, default false, from Godot 4.5. */
export const BAKER_KEY = "shader_baker/enabled";
/** In [preset.N]; EditorExportPreset.ScriptExportMode, from Godot 4.3 (missing means compressed). */
export const SCRIPT_MODE_KEY = "script_export_mode";
export const SCRIPT_MODE = { text: 0, binary: 1, compressed: 2 };

// The exporters that have shader_baker/enabled, and the renderer each bakes for (their get_export_option_warning):
// Windows Desktop and Linux (EditorExportPlatformPC) and macOS read rendering_method, Android, iOS and visionOS
// rendering_method.mobile. Web has no such option (it runs Compatibility). "Linux/X11" is the name before 4.3,
// which 4.3 and later still load as Linux.
const BAKER_PLATFORMS = { "Windows Desktop": "desktop", Linux: "desktop", "Linux/X11": "desktop", macOS: "desktop", Android: "mobile", iOS: "mobile", visionOS: "mobile" };
const RENDERERS = { forward_plus: "Forward+", mobile: "Mobile", gl_compatibility: "Compatibility" };

const str = (v) => (typeof v === "string" && v ? v : null);

/** [major, minor] from config/features, or null when the project does not say. */
function engine(project) {
  const m = /^(\d+)\.(\d+)/.exec(project.engineVersion ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
}
const atLeast = (v, major, minor) => v[0] > major || (v[0] === major && v[1] >= minor);
/** config_version of project.godot: 5 is Godot 4, 4 is Godot 3. */
const configVersion = (project) => project.settingsSections.find((s) => s.tag === "")?.get("config_version");

/** 1-based line of `key=` inside the [tag] section of an ini text, or of the header when the key is not there. */
function lineOf(text, tag, key) {
  const lines = text.split("\n");
  const head = lines.findIndex((l) => l.trim() === `[${tag}]`);
  if (head < 0) return undefined;
  for (let i = head + 1; i < lines.length; i++) {
    const t = lines[i].trimStart();
    if (t.startsWith("[")) break;
    if (key && t.startsWith(`${key}=`)) return i + 1;
  }
  return head + 1;
}

/**
 * The presets of an export_presets.cfg text (default: the project's) with what the rules and the export fix need:
 * {sections, presets: [{tag, name, platform, renderer, section, options, baker, bakerNow, scripts, modeNow}]}.
 * `baker` is true when the preset could bake shaders and does not; `scripts` when it exports GDScript as text.
 * Null when there is no export_presets.cfg.
 */
export function presetIssues(project, text = project.text(PRESETS_FILE)) {
  if (text === null || text === undefined) return null;
  const sections = parseSections(text, { ini: true });
  const v = engine(project);
  const godot4 = v ? v[0] >= 4 : (configVersion(project) ?? 0) >= 5;
  const presets = [];
  for (const s of sections) {
    if (!/^preset\.\d+$/.test(s.tag)) continue;
    const options = sections.find((o) => o.tag === `${s.tag}.options`) ?? null;
    const platform = str(s.get("platform")) ?? "";
    const kind = BAKER_PLATFORMS[platform];
    const renderer = kind === "mobile" ? targetRenderer(project, "mobile") : project.renderer;
    const bakerNow = options?.get(BAKER_KEY);
    // The option exists from 4.5; a project that does not name its version but whose presets carry the key was
    // saved by an editor that has it. A dedicated server renders nothing (master skips the baker for it).
    const bakerKnown = v ? atLeast(v, 4, 5) : options?.has(BAKER_KEY) === true;
    const baker = !!kind && bakerKnown && renderer !== "gl_compatibility" && s.get("dedicated_server") !== true && bakerNow !== true;
    const modeNow = s.get(SCRIPT_MODE_KEY);
    // Binary tokens came with 4.3; Godot 3 wrote the same key with other meanings (1 compiled, 2 encrypted).
    const scripts = (v ? atLeast(v, 4, 3) : godot4) && modeNow === SCRIPT_MODE.text;
    presets.push({ tag: s.tag, name: str(s.get("name")) ?? s.tag, platform, renderer, section: s, options, baker, bakerNow, scripts, modeNow });
  }
  return { sections, presets };
}

export function analyze(project) {
  const text = project.text(PRESETS_FILE);
  const state = presetIssues(project, text);
  if (!state) return [];
  const out = [];
  for (const p of state.presets) {
    const where = { file: PRESETS_FILE, preset: p.name, platform: p.platform };
    if (p.baker) {
      out.push({
        id: "export/shader-baker-off",
        severity: "medium",
        category: "hitches",
        title: `Export preset "${p.name}" ships without baked shaders`,
        detail: `"${p.name}" (${p.platform}, ${RENDERERS[p.renderer] ?? p.renderer}) exports with ${BAKER_KEY} off, so the game brings no compiled shaders: on its first launch on each player's machine it compiles the renderer's shaders and every material's variants into the driver's format before it can draw with them. That is a long first load and a hitch the first time each material, light setup or effect shows up, more so with Direct3D 12 and Metal, which also convert every shader from SPIR-V (to DXIL, to Metal Shading Language). Godot 4.5's shader baker does that work at export time and ships the result as the shader cache. Turn it on for every preset that runs Forward+ or Mobile (the export fix does). The editor has to run the renderer the preset uses while you export (it warns otherwise), and it can only bake for drivers it was built with: Vulkan from any editor, Direct3D 12 from a Windows editor, Metal from a macOS one. Exports take longer and grow by the shader cache.`,
        evidence: [{ ...where, line: lineOf(text, `${p.tag}.options`, BAKER_KEY) ?? lineOf(text, p.tag), setting: BAKER_KEY, now: p.bakerNow ?? false, set: true }],
        preset: p.name,
        fix: { fix: "export" },
        gain: "no shader compilation on the player's first launch",
        risk: "safe",
      });
    }
    if (p.scripts) {
      out.push({
        id: "export/scripts-as-text",
        severity: "low",
        category: "loading",
        title: `Export preset "${p.name}" ships GDScript as text`,
        detail: `"${p.name}" has ${SCRIPT_MODE_KEY}=0 (Text): every script goes into the pack as source and is tokenized again each time the game loads it. Since Godot 4.3 the default is compressed binary tokens (2): the exporter tokenizes each .gd file once and ships a .gdc that loads without that step and is smaller (Zstandard). Set it back to compressed binary tokens (the export fix does). Keep Text only when the game reads Script.source_code at run time or a tool needs the source in the build: with binary tokens the source is not in the export.`,
        evidence: [{ ...where, line: lineOf(text, p.tag, SCRIPT_MODE_KEY), setting: SCRIPT_MODE_KEY, now: p.modeNow, set: SCRIPT_MODE.compressed }],
        preset: p.name,
        fix: { fix: "export" },
        gain: "faster script loading, smaller pack",
        risk: "safe",
      });
    }
  }
  return out;
}

export const EXPLAIN = {
  export: {
    title: "Export presets: baked shaders and binary scripts",
    findings: ["export/"],
    text: `What a preset in export_presets.cfg ships decides part of the first-launch and load time. Shader baker (${BAKER_KEY} in [preset.N.options], Godot 4.5+, Windows, Linux, macOS, Android, iOS and visionOS, Forward+ and Mobile only): the editor compiles the renderer's shaders and the project's materials for the preset's driver at export time and packs them as the shader cache, so players do not compile them on their first launch or after a driver update. It needs the editor running the preset's renderer during the export, and it only bakes for drivers the editor has (Vulkan anywhere, Direct3D 12 on Windows, Metal on macOS). The shader cache (rendering/shader_compiler/shader_cache/enabled, on by default) keeps what a machine compiled for its next launch; the baker fills it before the first one. Script export mode (${SCRIPT_MODE_KEY} in [preset.N], Godot 4.3+): 0 Text ships the source and tokenizes it on load, 1 binary tokens, 2 compressed binary tokens (the default). The export fix (optimizer_fix export, optionally with preset) turns the baker on where it applies and sets compressed binary tokens; it edits only those two keys and leaves every other section of the file as it was.`,
    check: "Export the preset again (the editor shows a \"Baking shaders\" progress bar), then time the first launch on a machine that never ran the game, or after deleting the shader cache in the user data folder. optimizer_bench measures a run from the editor, not an export.",
  },
  ...FEEL_EXPLAIN,
};
