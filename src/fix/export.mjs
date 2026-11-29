// The export fix: shader baker on (Godot 4.5+, presets that run Forward+ or Mobile) and GDScript exported as
// compressed binary tokens, in export_presets.cfg. It sets only those two keys, in the presets the export rules
// flag; every other section and line of the file is written back as it was. Writes through the transaction only.
import { writeSections, makeSection } from "../godot/tscn.mjs";
import { writeVariant } from "../godot/variant.mjs";
import { presetIssues, PRESETS_FILE, BAKER_KEY, SCRIPT_MODE_KEY, SCRIPT_MODE } from "../analyze/export.mjs";

/** A new [preset.N.options] section, right after its [preset.N] (for a hand-written file that has none). */
function addOptions(sections, preset) {
  const tag = `${preset.tag}.options`;
  const sec = makeSection(tag, {});
  sec.ini = true;
  sec.headerRaw = `[${tag}]`;
  sec.headerDirty = false;
  sections.splice(sections.indexOf(preset.section) + 1, 0, sec);
  return sec;
}

export function fixExport(project, tx, { preset } = {}) {
  const text = tx.writes.get(PRESETS_FILE) ?? project.text(PRESETS_FILE);
  if (text === null || text === undefined) return { error: "No export_presets.cfg in the project: create the export presets first (Project, Export in the editor), then run the export fix." };
  const state = presetIssues(project, typeof text === "string" ? text : String(text));
  let list = state.presets;
  if (preset !== undefined) {
    list = list.filter((p) => p.name === preset);
    if (!list.length) return { error: `No export preset named "${preset}" in export_presets.cfg. Presets: ${state.presets.map((p) => `"${p.name}"`).join(", ") || "none"}.` };
  }
  const done = [];
  for (const p of list) {
    const set = {};
    const from = {};
    if (p.scripts) {
      p.section.set(SCRIPT_MODE_KEY, writeVariant(SCRIPT_MODE.compressed));
      from[SCRIPT_MODE_KEY] = p.modeNow;
      set[SCRIPT_MODE_KEY] = SCRIPT_MODE.compressed;
    }
    if (p.baker) {
      (p.options ?? addOptions(state.sections, p)).set(BAKER_KEY, writeVariant(true));
      from[BAKER_KEY] = p.bakerNow ?? null;
      set[BAKER_KEY] = true;
    }
    if (Object.keys(set).length) done.push({ preset: p.name, platform: p.platform, from, set });
  }
  if (done.length) tx.write(PRESETS_FILE, writeSections(state.sections));
  const baked = done.some((d) => BAKER_KEY in d.set);
  return {
    presets: done,
    ...(done.length
      ? { next: `Export again${baked ? ` with the editor running the renderer each preset uses (it bakes the shaders then; Direct3D 12 needs a Windows editor, Metal a macOS one)` : ""}. Then time the first launch of the export on a machine that never ran the game.` }
      : {}),
  };
}
