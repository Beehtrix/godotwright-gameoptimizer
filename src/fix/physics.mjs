// The physics fix: physics interpolation on (Godot 4.3+ for 2D, 4.4+ for 3D) and, when given, a cap on the physics
// steps one frame may run (physics/common/max_physics_steps_per_frame, 1 to 100). Both are project settings,
// written through the transaction with editProjectSettings, so every other line of project.godot stays as it was.
// Risk: gameplay. Interpolated nodes are drawn up to one tick behind and slide after a teleport without
// reset_physics_interpolation(); below ticks / max_steps frames per second game time runs slower than the clock.
import { parseSections } from "../godot/tscn.mjs";
import { editProjectSettings } from "./settings.mjs";
import { FEEL, FEEL_SETTINGS, interpolationSupport } from "../analyze/physics.mjs";

const FILE = "project.godot";

export function fixPhysics(project, tx, { interpolation = true, maxSteps } = {}) {
  if (maxSteps !== undefined && !(Number.isInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 100)) {
    return { error: `max_steps must be a whole number from 1 to 100 (the range of ${FEEL_SETTINGS.maxSteps}), got ${JSON.stringify(maxSteps)}.` };
  }
  const text = tx.writes.get(FILE) ?? project.text(FILE);
  const sections = parseSections(text, { ini: true });
  const get = (path) => {
    const slash = path.indexOf("/");
    return sections.find((s) => s.tag === path.slice(0, slash))?.get(path.slice(slash + 1));
  };
  const values = {};
  const settings = [];
  const notes = [];
  const support = interpolationSupport(project);
  if (interpolation && get(FEEL_SETTINGS.interpolation) !== true) {
    if (!support.d2) {
      notes.push(`Godot ${project.engineVersion} has no physics interpolation (it came with 4.3 for 2D and 4.4 for 3D): ${FEEL_SETTINGS.interpolation} was left alone.`);
    } else {
      values[FEEL_SETTINGS.interpolation] = true;
      settings.push({ setting: FEEL_SETTINGS.interpolation, from: get(FEEL_SETTINGS.interpolation) ?? null, to: true, why: "Draws every node between its last two physics ticks: smooth motion on screens faster than the tick rate." });
      if (!support.d3) notes.push(`Godot ${project.engineVersion} interpolates 2D only; 3D needs 4.4.`);
    }
  }
  if (maxSteps !== undefined) {
    const now = get(FEEL_SETTINGS.maxSteps);
    const effective = Number.isInteger(now) && now > 0 ? now : FEEL.maxSteps;
    if (maxSteps !== effective) {
      // Godot keeps defaults out of project.godot: the default is written by removing the line.
      values[FEEL_SETTINGS.maxSteps] = maxSteps === FEEL.maxSteps ? undefined : maxSteps;
      const ticks = get(FEEL_SETTINGS.ticks);
      const rate = Number.isInteger(ticks) && ticks > 0 ? ticks : FEEL.ticks;
      settings.push({ setting: FEEL_SETTINGS.maxSteps, from: now ?? null, to: maxSteps, why: `After a slow frame the next ones catch up with at most ${maxSteps} physics steps each; game time stays real down to ${Math.floor(rate / maxSteps)} frames per second and slows down below that.` });
    }
  }
  if (settings.length) tx.write(FILE, editProjectSettings(text, values));
  const interp = settings.some((s) => s.setting === FEEL_SETTINGS.interpolation);
  return {
    settings,
    risk: "gameplay",
    ...(notes.length ? { notes } : {}),
    ...(settings.length
      ? {
          check: [
            interp && "Call reset_physics_interpolation() on a node right after teleporting it (spawn, respawn, level change), or it slides there over one tick.",
            interp && "Move nodes and cameras in _physics_process; a Camera3D that follows a target in _process: physics_interpolation_mode OFF and the target's get_global_transform_interpolated().",
            settings.some((s) => s.setting === FEEL_SETTINGS.maxSteps) && "Below the frame rate the cap allows, game time slows down: check timers and networked physics that must follow the clock.",
          ].filter(Boolean),
        }
      : {}),
  };
}
