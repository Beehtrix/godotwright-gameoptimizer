// The origin fix: a GOOrigin node (addons/gameoptimizer/go_origin.gd, a floating origin) as the last child of the
// world scene's root, through the transaction. Only the new ext_resource and node sections are added (and load_steps
// counts the new resource); every other section of the scene is written back byte for byte.
import { ResourceFile, makeSection } from "../godot/tscn.mjs";
import { refId } from "../godot/variant.mjs";

export const ORIGIN_SCRIPT = "addons/gameoptimizer/go_origin.gd";
export const ORIGIN_THRESHOLD = 2000;

/** A float as Godot writes it in a scene: 2000.0, 1500.5. */
const floatText = (v) => (Number.isInteger(v) ? `${v}.0` : String(v));

/** Ids of the scene's ext_resources that are go_origin.gd (by uid or path, as Godot resolves them). */
function originScriptIds(project, file, scene) {
  const ids = [];
  for (const [id, s] of file.ext) {
    let target = null;
    try {
      target = project.resolveExt(s.attrs, scene);
    } catch {
      target = null;
    }
    if (target === ORIGIN_SCRIPT) ids.push(id);
  }
  return ids;
}

/** The node sections of a scene that run go_origin.gd. */
function originNodes(project, file, scene) {
  const ids = originScriptIds(project, file, scene);
  return ids.length ? file.nodes.filter((s) => ids.includes(refId(s.get("script")))) : [];
}

/**
 * Whether a world already has a floating origin: a node in `scene` that runs go_origin.gd, or a game script (outside
 * the kit) that names GOOrigin or go_origin.gd in its code, which adds the node itself. The far-from-origin rules are
 * quiet then. `project` may be null (no project: false).
 */
export function hasOrigin(project, scene) {
  if (!project) return false;
  if (typeof scene === "string") {
    const text = project.text(scene);
    if (typeof text === "string" && originNodes(project, new ResourceFile(text), scene).length) return true;
  }
  return project.ext(".gd").some((f) => {
    if (f.startsWith("addons/gameoptimizer/")) return false;
    const code = (project.text(f) ?? "").split("\n").map((l) => l.replace(/#.*$/, "")).join("\n");
    return /\bGOOrigin\b|go_origin\.gd/.test(code);
  });
}

export function fixOrigin(project, tx, { scene, threshold } = {}) {
  if (threshold !== undefined && threshold !== null && !(typeof threshold === "number" && Number.isFinite(threshold) && threshold > 0)) {
    return { added: 0, error: `threshold is a distance in metres above 0, got ${JSON.stringify(threshold)}.` };
  }
  if (!project.exists(ORIGIN_SCRIPT) && !tx.writes.has(ORIGIN_SCRIPT)) {
    return { added: 0, error: `The runtime kit is not installed, or it is older than GOOrigin. Run fix \`install\` first: the node runs ${ORIGIN_SCRIPT}.` };
  }
  const text = tx.writes.get(scene) ?? project.text(scene);
  if (typeof text !== "string") return { added: 0, error: `Cannot read ${scene}.` };
  const file = new ResourceFile(text);
  const root = file.isScene ? file.nodes.find((s) => s.attrs.parent === undefined) : null;
  if (!root) return { added: 0, error: `${scene} is not a scene with a root node.` };
  const rootType = typeof root.attrs.type === "string" ? root.attrs.type : null;
  if (rootType && (/2D$/.test(rootType) || ["Control", "CanvasLayer", "CanvasItem"].includes(rootType))) {
    return { added: 0, error: `The root of ${scene} is a ${rootType}: GOOrigin moves the Node3D children of a 3D world's root. Pass the 3D world scene as \`scene\`.` };
  }

  // Already there (added by an earlier run or by hand): only a threshold that was asked for differently changes.
  const ids = originScriptIds(project, file, scene);
  const existing = originNodes(project, file, scene)[0];
  if (existing) {
    const path = ResourceFile.nodePath(existing);
    const now = typeof existing.get("threshold") === "number" ? existing.get("threshold") : ORIGIN_THRESHOLD;
    if (threshold !== undefined && threshold !== null && now !== threshold) {
      existing.set("threshold", floatText(threshold));
      tx.write(scene, file.toString());
      return { added: 0, updated: 1, node: path, threshold, message: `The GOOrigin node ${path} now shifts at ${threshold} m.` };
    }
    return { added: 0, node: path, threshold: now, message: `${scene} already has a GOOrigin node (${path}).` };
  }

  let extId = ids[0];
  if (!extId) {
    extId = file.newExtId("go");
    file.addResourceSection(makeSection("ext_resource", { type: "Script", path: `res://${ORIGIN_SCRIPT}`, id: extId }));
  }
  const taken = new Set(file.nodes.filter((s) => s.attrs.parent === ".").map((s) => String(s.attrs.name)));
  let name = "GOOrigin";
  for (let k = 2; taken.has(name); k++) name = `GOOrigin${k}`;
  const props = { script: `ExtResource("${extId}")` };
  if (threshold !== undefined && threshold !== null) props.threshold = floatText(threshold);
  const node = makeSection("node", { name, type: "Node", parent: "." }, props);
  // After the last node: connections and editable paths stay below the nodes.
  const last = file.sections.reduce((at, s, i) => (s.tag === "node" ? i : at), -1);
  file.sections.splice(last + 1, 0, node);
  file.reindex();
  tx.write(scene, file.toString());
  return {
    added: 1,
    node: name,
    parent: String(root.attrs.name),
    threshold: threshold ?? ORIGIN_THRESHOLD,
    script: ORIGIN_SCRIPT,
    note: "When the camera gets farther than the threshold from the origin, GOOrigin moves the root's Node3D children back by whole cells in one physics frame: bodies keep their velocity, kinematic bodies do not get the jump, GOStreamer nodes keep what they loaded. Positions your scripts keep themselves (waypoints, saves, network state) must follow GOOrigin.origin_shifted(offset) or be kept as world positions with world_position() and local_position(). Measure with optimizer_bench (mode fly) before and after.",
  };
}
