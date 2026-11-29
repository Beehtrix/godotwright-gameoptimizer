---
name: stutter
description: 'Use when a Godot 4 game hitches or stutters (single long frames, a jolt when a new area, enemy or effect appears, stutter while moving through an open world) or loads slowly (long start, long level load, a frozen loading screen). Measures the hitches on a fixed camera route, finds whether they come from pipeline compiles, chunk loads, spawning or per-frame script work, fixes one cause at a time and proves it with optimizer_compare. Also in Dutch: "het hapert", "haperingen", "stotteren", "schokt bij het rondvliegen", "laadtijd te lang", "laadt traag", "het laadscherm hangt".'
argument-hint: "[what hitches, or the scene that loads slowly, optional]"
---

# Hitches and loading in a Godot game

Work on $ARGUMENTS (or what the user named). Project: `${user_config.project}` from the plugin settings; pass it as
`project`, or leave `project` out when it is empty so the tools use the folder Claude Code runs in.

A hitch is one frame far over budget; an average hides it. Read `hitch_count`, the hitches themselves (position and
what was loading) and the p99 frame time, never the mean.

## 1. Measure the hitch where it happens

- `optimizer_bench {project, label: "baseline", mode: "fly"}`: the camera moves along the route through the
  hotspots, the same distance every frame, which is where streaming and first-sight hitches show. Keep `mode: "fly"`
  and the default `fixed_fps` for every later run, or the runs are not comparable.
- Read `pipeline_compiles` and each hitch's compile count: a hitch with compiles is shader or pipeline stutter.
  Godot counts them from 4.4 on: on Godot 4.3 the count is always 0, which does not rule shader stutter out (look
  at what the hitch was loading, and whether it happens only the first time something is seen).
- Without Godot there is no hitch to measure: say so, and work from the audit alone.

## 2. Find the cause

`optimizer_audit {project}` and read the findings that cost time at a moment rather than every frame:

- one huge world scene (`world/monolithic-scene`): everything loads at once and the whole tree is walked;
  `optimizer_explain {topic: "streaming"}`.
- what the main scene and the autoloads pull in at start (the load-time findings): big scenes preloaded by an
  autoload, long `preload` chains. That is start-up time the player waits through.
- script findings for work in `_process` and `_physics_process` (allocations, searches of the whole tree, nodes made
  and freed every frame): `optimizer_explain {topic: "scripts"}`.
- physics findings (trimesh colliders on moving bodies, a high tick rate): when the frame falls behind, physics
  catches up with several ticks in one frame; `optimizer_explain {topic: "physics"}`. With many moving bodies
  (`physics/step-spiral`) one slow frame makes the next ones slow: the physics fix with the `max_steps` the plan
  gives caps it.
- `export/shader-baker-off`: the exported game compiles every shader on its first launch and hitches the first time
  each material shows up. The export fix turns on the shader baker (Godot 4.5+).

Judder is not a hitch: motion that is even at 60 Hz but uneven on a 120 or 144 Hz screen, with no long frames, comes
from physics ticks drawn without interpolation (`settings/physics-interpolation-off`,
`script/camera-follows-physics`). `optimizer_fix {fix: "physics"}` turns interpolation on;
`optimizer_explain {topic: "physics-feel"}` says what to change in the code after it.

A world built from code has no scene for the audit to read: `optimizer_census {project}` names the script that
built the nodes (`made_by`). Many nodes made in one frame are a hitch by themselves.

## 3. Fix one cause at a time

- Compiles in the hitches: `optimizer_fix {fix: "install"}`, then behind the loading screen
  `var prewarm := GOPrewarm.new(); add_child(prewarm); await prewarm.run(paths)` with the scenes and chunks the
  player sees first. `optimizer_explain {topic: "shader-stutter"}` lists what Godot's own precompilation does not
  cover. For the exported game: `optimizer_fix {fix: "export"}`, then export again from an editor that runs the
  preset's renderer.
- A hitch at the moment a part of the world arrives: stream it. `optimizer_fix {fix: "install"}`, then
  `optimizer_fix {fix: "partition", dry_run: true}` and without `dry_run` after a git commit. GOStreamer loads
  chunks on a thread and attaches their nodes within `frame_budget_ms` per frame. Raise `load_radius` when chunks
  arrive late; lower it when loading itself hitches.
- A hitch when enemies, pickups or effects spawn: `GOSpawnQueue.instantiate_async(path, parent, callback)` instead of
  `load` + `instantiate` + `add_child` in one frame, and pool what is freed and made again often.
- Script work in every frame shows as `timing.script_ms` at each station (`stations[].timing`), and `bound.text`
  says `script-bound` when scripts limit the frame. The script findings name the lines to change.
- A slow start: load what the first screen does not need with `ResourceLoader.load_threaded_request()` behind the
  loading screen, poll `ResourceLoader.load_threaded_get_status()`, then `ResourceLoader.load_threaded_get()`;
  replace a `preload` of a big scene in an autoload with that.
- After the `textures`, `lods` or `audio` fix, bench with `reimport: true`.

## 4. Prove it

`optimizer_bench {label: "<fix>", mode: "fly"}`, then `optimizer_compare {run: "<fix>"}`. Keep the change when
hitches and p99 went down with the picture unchanged; `optimizer_undo` a fix that did not help. A code change you made
by hand is reverted by hand. `optimizer_history {project}` shows every run against the baseline.

End with a table: cause, change, hitches and p99 before and after, kept or dropped. On a software renderer (a
container, CI) say that the milliseconds are relative; hitch counts from compiles and loads still count.
