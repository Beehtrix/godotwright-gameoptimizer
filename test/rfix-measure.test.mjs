// Measuring and the runtime kit, without Godot: what the probe, GOOrigin and the census tool must keep doing. The
// same behaviour is run in Godot by the self-test (test/godot/selftest/main.gd) and test/godot.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const RUNTIME = join(ROOT, "runtime");
const KIT = join(RUNTIME, "addons", "gameoptimizer");

/** The code of a GDScript line: string literals kept, the comment after # dropped. */
function code(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

/** Lines of code of a script, with their line numbers. */
const lines = (file) =>
  readFileSync(file, "utf8")
    .split("\n")
    .map((raw, i) => ({ n: i + 1, text: code(raw) }))
    .filter((l) => l.text.trim());

/** The lines of one function (from its `func` line to the next line at indent 0). */
function body(file, name) {
  const all = readFileSync(file, "utf8").split("\n");
  const start = all.findIndex((l) => new RegExp(`^(static\\s+)?func\\s+${name}\\(`).test(l));
  assert.ok(start >= 0, `${name} in ${relative(ROOT, file)}`);
  let end = start + 1;
  while (end < all.length && (all[end] === "" || /^\s/.test(all[end]) || all[end].startsWith("##"))) end++;
  return all.slice(start, end).map(code).join("\n");
}

function gdFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...gdFiles(join(dir, e.name)));
    else if (e.name.endsWith(".gd")) out.push(join(dir, e.name));
  }
  return out;
}

test("the kit calls no RenderingServer function that only works in the editor (a game prints an error for each call)", () => {
  // servers/rendering/renderer_rd/storage_rd/material_storage.cpp and drivers/gles3/storage/material_storage.cpp,
  // Godot 4.3 to master: these start with `if (!Engine::get_singleton()->is_editor_hint()) ERR_FAIL_V_MSG(...,
  // "This function should never be used outside the editor ...")`. GOOrigin's shader_global asked the first one.
  const editorOnly = /\bglobal_shader_parameter_get(_list|_type)?\s*\(/;
  const found = [];
  for (const file of gdFiles(RUNTIME)) for (const l of lines(file)) if (editorOnly.test(l.text)) found.push(`${relative(ROOT, file)}:${l.n}: ${l.text.trim()}`);
  assert.deepEqual(found, []);
});

test("GOOrigin: shader_global is set on a shift when Project Settings > Shader Globals has it, and only then", () => {
  const file = join(KIT, "go_origin.gd");
  const check = body(file, "_has_shader_global");
  // The engine loads shader_globals/<name> from the project settings at start (global_shader_parameters_load_settings).
  assert.match(check, /ProjectSettings\.has_setting\("shader_globals\/" \+ str\(shader_global\)\)/);
  assert.match(check, /push_warning\(/, "a name the project does not have is said once");
  const shift = body(file, "shift");
  assert.match(shift, /if _has_shader_global\(\):\n\t\tRenderingServer\.global_shader_parameter_set\(shader_global, _offset\)/);
});

test("GOOrigin: go_origin_skip keeps a GOStreamer (and a go_origin node) in it or below it out of the shift", () => {
  const file = join(KIT, "go_origin.gd");
  const roots = body(file, "_find_roots");
  // Both groups that are searched over the whole tree go through the skip check; the parent's own children are
  // collected by _collect, which never enters a skipped node.
  assert.match(roots, /get_nodes_in_group\(GROUP_ROOT\):\n\t\t\tif node is Node3D and not _skipped\(node, parent\):/);
  assert.match(roots, /get_nodes_in_group\(GROUP_SHIFT\):\n\t\t\tif [^\n]*and not _skipped\(node, parent\):/);
  const skipped = body(file, "_skipped");
  assert.match(skipped, /while at != null and at != top:\n\t\tif at\.is_in_group\(GROUP_SKIP\):\n\t\t\treturn true\n\t\tat = at\.get_parent\(\)/);
  assert.match(body(file, "_collect"), /child\.is_in_group\(GROUP_SKIP\)/);
});

test("GOProbe: route positions are world positions, written through the game's GOOrigin and reported back as world positions", () => {
  const file = join(KIT, "go_probe.gd");
  // Found by its methods (GOStreamer has get_origin_offset() too, not local_position()), in the camera's viewport.
  const find = body(file, "_find_origin");
  for (const m of ["get_origin_offset", "local_position", "register_root"]) assert.match(find, new RegExp(`has_method\\(&"${m}"\\)`));
  assert.match(find, /get_viewport\(\) == viewport/);
  // Every write of the camera's position takes the shifts off, and so does the point it looks at.
  const writes = lines(file).filter((l) => /_camera\.global_position\s*=/.test(l.text));
  assert.ok(writes.length >= 2, "the probe places its camera");
  for (const w of writes) assert.match(w.text, /-\s*(offset|_origin_offset\(\))/, `line ${w.n}: ${w.text.trim()}`);
  for (const l of lines(file).filter((x) => /_camera\.look_at\(/.test(x.text))) assert.match(l.text, /look_at\(to - offset,/, `line ${l.n}`);
  // What is reported is in the world: the positions of every frame (hitches, camera_pos) add the shifts back.
  assert.match(body(file, "_record"), /_positions\.append\(_world\(camera\.global_position\)/);
  assert.match(body(file, "_world"), /return point \+ _origin_offset\(\)/);
  // It is looked for when the scene is there, at every station and with the viewport rescans, before the camera moves.
  assert.match(body(file, "_begin_station"), /_find_origin\(\)\n\t_place_at_station\(_station\)/);
  const step = body(file, "_step");
  assert.match(step, /_find_origin\(\)\n\t\t\tif _camera != null:\n\t\t\t\tif _mode == "fly":/);
  assert.match(step, /_refresh_viewports\(\)\n\t\t\t\t_find_origin\(\)\n\t\t\tif _mode == "fly":\n\t\t\t\t_place_on_path/);
  // The report says how often the origin shifted, and where the camera was at each station.
  const finish = body(file, "_finish");
  assert.match(finish, /"origin": origin,/);
  assert.match(body(file, "_end_station"), /"camera_pos": _vec\(_positions\[_positions\.size\(\) - 1\]\)/);
});

test("census: a Texture2D that does not answer get_format() (Image.FORMAT_MAX on Godot 4.7) is asked the other ways", () => {
  const file = join(RUNTIME, "tools", "go_census.gd");
  const fn = body(file, "texture_format");
  // Texture2D::get_format() returns Image::FORMAT_MAX unless a class overrides it (scene/resources/texture.cpp,
  // 4.7-stable); AtlasTexture, ViewportTexture, NoiseTexture2D and the gradient textures do not.
  assert.match(fn, /var asked := int\(tex\.call\(&"get_format"\)\)\n\t\tif asked >= 0 and asked < Image\.FORMAT_MAX:\n\t\t\treturn asked/);
  assert.doesNotMatch(fn, /return int\(tex\.call\(&"get_format"\)\)/);
  // An AtlasTexture is drawn from its atlas: its format is the atlas's (AtlasTexture::get_rid() is the atlas's).
  assert.match(fn, /while tex\.is_class\("AtlasTexture"\) and depth < 8:\n\t\tvar atlas: Variant = tex\.get\(&"atlas"\)/);
  // Every path out is a real format or -1.
  assert.match(fn, /if format >= 0 and format < Image\.FORMAT_MAX:\n\t\t\treturn format\n\treturn -1/);
});

test("the runtime kit README says what the probe reports with a GOOrigin and what the skip group and shader_global do", () => {
  const readme = readFileSync(join(KIT, "README.md"), "utf8").replace(/\s+/g, " ");
  assert.match(readme, /Route positions are world positions: with a GOOrigin in the scene the camera goes to them through its shifts/);
  assert.match(readme, /`origin` \(the GOOrigin's `get_stats\(\)` and `path`, or null without one\)/);
  assert.match(readme, /`camera_pos` \(where the camera was in the world on its last measured frame\)/);
  assert.match(readme, /`go_origin_skip` stays where it is, with everything below it \(a GOStreamer there is not told either\)/);
  assert.match(readme, /A name that is not in Project Settings > Shader Globals is not set, with one warning\./);
});
