---
name: optimize
description: 'Use when a Godot 4 game is slow, has low or uneven fps, judders on fast screens, has to run on weaker hardware (mobile, web, Steam Deck, VR), or when asked to optimize a Godot project or make an open world run well. Audits the project files without Godot, measures a baseline, applies one reversible fix at a time (streaming, instancing, visibility ranges, textures, audio, quality tiers, physics interpolation, the shader baker, a floating origin) and keeps only what the benchmark and the screenshots support. For hitches and loading see the stutter skill, for memory the vram skill, for budgets in CI the ci skill. Also in Dutch: "optimaliseren", "sneller maken", "het spel loopt traag", "lage fps", "prestaties verbeteren", "open wereld sneller", "draait slecht op de Steam Deck".'
argument-hint: "[project folder or what is slow, optional]"
---

# Optimize a Godot game, measured

Work on $ARGUMENTS (or what the user named). Never keep a fix without a measurement that supports it.

Tools come from the plugin's MCP server (`optimizer_*`). Project: `${user_config.project}`, from the plugin settings.
Pass it as `project` to every tool; when it is empty or not a folder, leave `project` out and the tools use the
folder Claude Code runs in. A path in the request wins. Without the server, run the same commands through the CLI:
`npx -y github:laaielichter/godotwright-gameoptimizer <command> [project] --json`.

## Where the loop stands

`optimizer_status {project}` first: whether Godot is found, the runtime kit and whether it is current, the fixes in
the journal, the benchmark runs and whether a baseline exists, and the next step as a ready tool call. Continue from
there instead of starting over.

## The loop

1. `optimizer_audit {project, cell_size?: number, target?: string}`. Optionally set `cell_size` in metres to control
   cost-map resolution; the default is chosen from world size. Pass `target` (`mobile`, `web`, `steamdeck`, `vr`)
   when the game ships there; `desktop` is the default. Read `findings` (ranked, with evidence) and `plan.steps`.
2. `optimizer_bench {project, label: "baseline"}`. Skip only when there is no Godot; then say so in your report and
   rely on the static numbers (draws, triangles, nodes, VRAM estimate). Read `bound.text`: what the frame waits for.
   `bound.fixes` are the plan steps that matter most for it (GPU-bound: settings, textures, lods, lights, ranges;
   CPU-bound in rendering: ranges, instancing, partition; script-bound: the script findings; physics-bound:
   physics), and the plan marks them `matters`. `unknown (software renderer)` or `unknown (headless)`: trust draw
   calls, nodes and memory, not the milliseconds.
3. For each plan step, in order: `optimizer_fix {project, fix, ...}`. Then `optimizer_bench {label: "<fix>"}` and
   `optimizer_compare {run: "<fix>"}`. Pass `reimport: true` to the bench after `textures`, `lods` or `audio`: they
   edit `.import` files. Use `dry_run: true` first when unsure.
4. Verdict "improvement, picture unchanged": keep it and commit. "regression": `optimizer_undo`. "mixed" or "more
   hitches": look at the hitches, then tune or undo. "the picture changed": look at the screenshots in `shots`, then
   keep, tune (`pixels`, `load_radius`, `far_radius`) or undo. "the picture was not compared": measure both runs in
   `stations` mode with a display before you keep it. `frame.text` says which part of the frame the fix moved; when
   that part did not limit the frame, cut the part it names next.
5. For findings without a fix, call `optimizer_explain {topic: "<finding id>"}` and change the code or content
   yourself. Re-run the audit: the finding should be gone.

`optimizer_history {project}` lists every run against the baseline when you lose track of what helped.

Findings the team has decided to live with go in `gameoptimizer.json` at the project root, under `ignore`, each as
`{"id": "<finding id>", "reason": "..."}`; the audit then leaves them out of the score and the plan. Do not hide a
finding there to make a number look better. To keep the gains, `optimizer_check {project}` judges the budgets of
that file in CI; the ci skill sets it up.

## Worlds built from code, and games that are a .pck

When `optimizer_audit` finds no world scene (few or no mesh instances) but the game clearly has a world, the
world is built by scripts. Then:

1. `optimizer_census {project}` or `{pack: "game.pck"}`; give a large world more `seconds`. Use `headless: true`
   on a machine without a GPU.
2. `optimizer_fix {fix: "policy"}` when the census reports objects without a range, tiny shadow casters or lights
   without a fade. Run the census again with another `label`: those counts should be near zero.
3. For `live/repeated-mesh-nodes`, `live/mesh-per-object` and `live/material-per-object`, open the script named in
   `made_by` and change the loop: share the mesh and the material, fill a MultiMesh per world cell.
4. For `live/uncompressed-textures` with run-time textures: bake them to compressed files; `Image.compress` does
   not work in an exported game (the export templates are built without the texture compressors).
5. To stream the world, wrap the loop that builds one area in a GOStreamer generator source:
   `register_source(name, cell_size, build, release)`. `build(cell: Vector3i) -> Node` runs on a worker thread and
   must not touch the scene tree. Bench with `mode: "fly"` before and after.

## Choosing parameters

- `pixels` (ranges, instancing, partition): 6 is invisible at 1080p. 12 to 20 suits low-end targets; prefer the
  `lod_bias` key of the quality tiers over raising it in the scene.
- `cell_size`: the default follows the size of the world. Smaller cells cull better and load in smaller steps, but
  mean more draw calls and more files. 64 m for dense towns, 128 to 256 m for forests and terrain.
- `load_radius` (partition): at least 2 cells. Things that must exist far away (gameplay, not looks) stay out of
  the containers: put them under another parent before the fix (it also leaves alone nodes that a connection, a
  NodePath or a unique name refers to). `GOStreamer.load_all_blocking()` is for baking and tests: while the streamer
  runs it unloads the chunks out of range again on the next frame (call `stop()` first to keep them).
- `instancing` is optional: Forward+ already batches identical meshes. Apply it when node count or load time is
  the problem (tens of thousands of identical props), and keep it only if `optimizer_compare` agrees.
- `instancing` and `partition` are structural: never without a baseline, and commit to git before each.
  `partition` needs the `install` fix first.
- `stand_ins: false` (partition) keeps large objects as real nodes in far chunks instead of MultiMesh stand-ins:
  fewer draw calls, more nodes.
- `mode: "fly"` in the bench exercises streaming; `stations` gives comparable pictures.
- `min_seconds` (audio): WAV files at least this long are compressed (default 10 s); short effects stay WAV.
- `physics`: run it as the plan gives it (`max_steps` is ticks / 20, rounded up). Leave `max_steps` out for
  networked or replay-synced physics. Afterwards call `reset_physics_interpolation()` after every teleport, spawn and
  level change, and move cameras in `_physics_process` (or, in 3D, set the camera's `physics_interpolation_mode` to
  OFF and read the target's `get_global_transform_interpolated()` in `_process`). Risk: gameplay.
- `export`: `preset` limits it to one preset. Export again with the editor running that preset's renderer, which the
  shader baker needs (Direct3D 12 needs a Windows editor, Metal a macOS one).
- `origin` (for `world/far-from-origin`, after `install`): `threshold` 2000 m suits most worlds; lower it (1000) for
  fast flight. Then make the positions your scripts keep (waypoints, spawn points, saves, network) follow
  `GOOrigin.origin_shifted`, or keep them with `world_position()` / `local_position()`. Bench with `mode: "fly"`.

## After the fixes: wire the runtime kit

- At start: `GOQuality.load_saved()` or `GOQuality.apply_tier(GOQuality.auto_detect())`. Offer the tiers in the
  settings menu with `GOQuality.tiers()`, `apply_tier`, `set_value`, `save`.
- After loading: `GOGovernor.start(60)` to hold the frame rate with dynamic resolution.
- Behind the loading screen: `var prewarm := GOPrewarm.new(); add_child(prewarm); await prewarm.run(paths);
  prewarm.queue_free()` to compile pipelines. Calling `run()` again while one is going adds to that run.
- Spawning at run time: `GOSpawnQueue.instantiate_async(path, parent, callback)` instead of `load` + `add_child`.

The API of every script is in `addons/gameoptimizer/README.md` after `install`.

## Machines without a GPU

In a container or CI, frame times come from a software renderer and the bench says the bound is `unknown (software
renderer)`: trust draw calls, primitives, node counts and memory, and treat milliseconds as relative. Files no scene or script uses only cost export size:
`optimizer_unused {project}` lists them; delete them only after the user agrees.

## Report to the user

Give the before and after of p50 and p99 frame time, hitches, draw calls, nodes and memory from
`optimizer_compare`, name the fixes kept and undone, and list the findings that still need a human decision. Name
the bound of the baseline and of the last run (`bound.text`). On a software renderer say that the milliseconds are
relative. For a pull request description,
`optimizer_report {project}` returns the same as Markdown (`write: true` also saves `.gameoptimizer/report.md`).
