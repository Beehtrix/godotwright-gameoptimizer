# Game Optimizer runtime kit

The Godot side of godotwright-gameoptimizer. Copy `addons/gameoptimizer/` into a project and enable the plugin
(Project Settings > Plugins); that adds four autoloads. Godot 4.3 or newer; tested on 4.7.2, Forward+ and headless.
Engine features newer than 4.3 (SMAA, the viewport's anisotropic filtering, SSR half size, the current rendering
method) are used only where the running Godot has them. The scripts load each other by path, so a project that was
never opened in the editor runs them; your own scripts need one import (or the editor) before they can name
`GOStreamer`, `GOOrigin`, `GOPrewarm` or `GOLod`.

| Script | What it is | For |
| --- | --- | --- |
| `go_quality.gd` | autoload `GOQuality` | quality tiers that apply at runtime |
| `go_governor.gd` | autoload `GOGovernor` | holds a frame rate by scaling resolution and settings |
| `go_streamer.gd` | `class_name GOStreamer` (Node3D) | loads world chunks (from a manifest, or built by code) around the camera without hitches |
| `go_origin.gd` | `class_name GOOrigin` (Node) | floating origin: keeps the camera near 0,0,0 in a big world |
| `go_spawn_queue.gd` | autoload `GOSpawnQueue` | adds nodes a few per frame |
| `go_prewarm.gd` | `class_name GOPrewarm` (Node) | compiles pipelines behind a loading screen |
| `go_lod.gd` | `class_name GOLod` | scales visibility ranges by one bias |
| `go_world_policy.gd` | autoload `GOWorldPolicy` (or a node you add) | culls nodes that scripts create at run time |
| `go_probe.gd` | autoload `GOProbe` | measures a run and writes JSON; inert unless asked |

## GOQuality

Tiers live in `quality_tiers.json`: `low`, `medium`, `high`, `ultra`, `cinematic`, each a flat dictionary.

```gdscript
GOQuality.apply_tier(GOQuality.auto_detect())   # or a name from GOQuality.tiers()
GOQuality.set_value("scaling_3d_scale", 0.67)    # one key on top of the tier (a settings menu)
GOQuality.save()                                 # user://gameoptimizer.cfg; load_saved() applies it again
```

- `apply_tier(name)`, `get_tier()`, `tiers()`, `set_value(key, value)`, `get_value(key)`, `get_base_value(key)`.
- `set_override(key, value)` / `clear_override(key)`: a temporary value that is not saved (the governor uses it).
- `auto_detect() -> String`: a tier for this machine (renderer, kind of GPU, adapter name, screen size). It applies
  nothing and never returns `cinematic`.
- `refresh_environment()`: re-applies the effect keys; called for you when a WorldEnvironment or Camera3D enters the tree.
- Signals `tier_changed(name)`, `value_changed(key, value)`. `apply_on_ready` (off) applies the saved or default tier.

Keys: `scaling_3d_mode` (`bilinear`, `fsr1`, `fsr2`), `scaling_3d_scale`, `fsr_sharpness`, `msaa_3d` (0, 2, 4, 8),
`screen_space_aa` (`off`, `fxaa`, `smaa`), `use_taa`, `use_debanding`, `mesh_lod_threshold`, `lod_bias`,
`shadow_atlas_size`, `shadow_atlas_16_bits`, `directional_shadow_size`, `directional_shadow_16_bits`,
`directional_soft_shadow_quality` and `positional_soft_shadow_quality` (0 hard to 5 ultra), `ssao`, `ssao_quality`
(0 to 4), `ssao_half_size`, `ssil`, `ssil_quality`, `ssil_half_size`, `ssr`, `ssr_half_size`, `sdfgi`,
`sdfgi_ray_count` (0 to 6), `gi_half_resolution`, `glow`, `glow_bicubic_upscale`, `volumetric_fog`,
`volumetric_fog_size`, `volumetric_fog_depth`, `volumetric_fog_filter`, `sss_quality` (0 to 3),
`anisotropic_filtering` (0, 2, 4, 8, 16), `texture_mipmap_bias`, `max_fps`, `vsync` (`off`, `on`, `adaptive`,
`mailbox`), `physics_ticks` (0: leave alone).

Effect keys (`ssao`, `ssil`, `ssr`, `sdfgi`, `glow`, `volumetric_fog`) take `false` (off), `true` (as the scene was
authored: a tier never switches on an effect the artist did not use) or `"on"` (force on). They act on the
Environment of the current camera and of the WorldEnvironment. FSR2, TAA and SDFGI are only used in Forward+; with
FSR2 on, TAA stays off.

## GOGovernor

```gdscript
GOGovernor.start(60.0)   # hold 60 fps; start() with no argument uses the screen's refresh rate
GOGovernor.stop()        # puts the player's settings back
```

Moves `scaling_3d_scale` between `min_scale` and `max_scale`. When the lowest scale is still too slow for
`ladder_delay` seconds it takes the next step of `ladder` (an array of `{key, value}` for GOQuality), and steps back
when there is headroom. Single hitches are left out of the average. Headroom is read from the viewport's measured
render time, so it also works with vsync on. `get_state() -> Dictionary`; signal `adjusted(scale, level)`.
A step never makes a setting dearer than the tier has it (on `low`, `directional_soft_shadow_quality` stays 0), and a
step that would change nothing is passed over. The ladder needs a tier to be applied (it restores the tier's values);
without one, `stop()` still puts the resolution scale from before `start()` back.

## GOStreamer

Add a Node3D with `go_streamer.gd` and set `manifest_path`. The node may have ordinary children of its own.

```json
{"version":1,"cell_size":64,"load_radius":192,"unload_radius":256,"chunks":[
 {"id":"c_0_0","scene":"res://world/chunks/c_0_0.tscn","center":[32,0,32],"aabb":[0,0,0,64,20,64],
  "lod_scene":"res://world/chunks/c_0_0_lod.tscn","lod_radius":900,"load_radius":0,"unload_radius":0,"cost":123}]}
```

Coordinates are in the streamer's local space. Distance is measured to the chunk's box. A chunk loads on a loader
thread, its root becomes a child of the streamer (named after the id), and the root's children are attached within
`frame_budget_ms` per frame; unloading is spread the same way. `lod_scene` is a stand-in shown while the chunk is
not loaded (up to `lod_radius`; 0: always). A chunk's own `load_radius` / `unload_radius` override the defaults.
The children keep their owner, so `%UniqueName` and `owner` work as in the scene; a chunk root with a script of its
own is added in one piece, so its `_ready` and `@onready` see its children. `load_manifest()` can be called while
streaming: chunks it lists again keep what they are doing, the ones it drops are unloaded. A streamer that leaves the
tree and comes back carries on.

- Exports: `manifest_path`, `load_radius`, `unload_radius` (0: from the manifest), `frame_budget_ms` (2.0),
  `max_concurrent_loads` (3), `predictive` and `look_ahead_seconds` (chunks ahead of the movement first), `target`
  (empty: the current Camera3D), `threaded_instantiate` (build nodes on a worker thread), `autostart`.
- `load_manifest(path)`, `start()`, `stop()`, `set_focus_position(local_pos)`, `clear_focus()`, `is_settled()`,
  `get_loaded_ids()` (manifest chunks), `get_chunk_node(id)`, `get_stats()`, `load_all_blocking()`.
- Signals `chunk_loaded(id)`, `chunk_unloaded(id)`, `settled()`.

### Worlds built from code: generator sources

A world that code builds (an endless or procedural world, terrain regions) has no scene to cut into chunks. A
generator source streams it with the same focus, prediction, radii, `max_concurrent_loads` and `frame_budget_ms`
as the manifest; a streamer can have a manifest, sources, or both.

```gdscript
@onready var streamer: GOStreamer = $Terrain   # a GOStreamer node; manifest_path may stay empty

func _ready() -> void:
	streamer.register_source(&"terrain", 64.0, _build_cell, _release_cell, {"load_radius": 256.0})

# Runs on a worker thread: make new nodes and resources, never touch the scene tree.
func _build_cell(cell: Vector3i) -> Node:
	var root := Node3D.new()
	var ground := MeshInstance3D.new()
	ground.mesh = make_terrain_mesh(cell)   # in cell coordinates: 0..64 on x and z
	root.add_child(ground)
	return root                             # null: nothing in this cell

# Main thread, once for every build, when the cell goes. Return true to keep the node (a pool).
func _release_cell(cell: Vector3i, node: Node) -> bool:
	return false
```

- `register_source(name, cell_size, build, release = Callable(), options = {}) -> bool`, `unregister_source(name)`,
  `get_cell_node(name, cell)`, `get_loaded_cells(name)`. Signals `cell_loaded(source, cell)` and
  `cell_unloaded(source, cell)`; `chunk_loaded` and `chunk_unloaded` fire too, with the id `<name>_<x>_<y>_<z>`
  (also the node's name, and what `get_chunk_node` takes).
- Cell `(x, y, z)` spans `Vector3(x, y, z) * cell_size` to that plus `cell_size`, in the streamer's local space. The
  streamer moves the node `build` returns to the cell's corner (`options.place`, default true), so `build` works in
  cell coordinates: small numbers, full precision at any distance.
- `build(cell: Vector3i) -> Node` runs on a WorkerThreadPool task (`options.threaded`, default true; false: on the
  main thread, one cell per frame). It must not touch the scene tree: no `get_tree()`, no nodes that are in the tree,
  no `add_child` to them, no signals into them. Creating nodes, meshes, materials and shapes and giving the new nodes
  children is fine. The root's children are attached a slice per frame within `frame_budget_ms` (a root with a
  script of its own comes in whole), and taken apart a slice per frame when the cell goes.
- `release(cell: Vector3i, node: Node) -> bool` is called on the main thread once for every build that ran, when
  its cell goes, also for an empty cell (node null) and for a cell that went out of range before it arrived. Return
  true to keep the node (a pool: it leaves the tree in one go and is yours); anything else and the streamer frees it.
  It is not called when the streamer itself is freed.
- `options`: `load_radius` (default: the streamer's `load_radius`, else three cells), `unload_radius` (default: one
  cell more), `y_min` and `y_max` (rows of cells, default 0 and 0: one row, and distance is measured on the ground
  plane, so the height of the camera does not count; with more rows it is measured in 3D), `threaded`, `place`.
  Registering a name again replaces that source (its cells are released first).
- Keep `load_radius / cell_size` small (under about 20): the cells around the focus and around the point ahead are
  looked at again each time either moves a quarter cell.

## GOOrigin

Positions are 32-bit floats: 8 km from the origin the smallest step is about a millimetre and shadows, physics and
animation start to jitter. GOOrigin keeps the camera near 0,0,0 without a double-precision build of Godot. Add it as
a child of the world scene's root (`optimizer_fix {fix: "origin"}` does that):

```gdscript
var origin := preload("res://addons/gameoptimizer/go_origin.gd").new()   # or GOOrigin.new()
origin.threshold = 2000.0
world_root.add_child(origin)
origin.origin_shifted.connect(_on_origin_shifted)

func _on_origin_shifted(offset: Vector3) -> void:
	for index in waypoints.size():
		waypoints[index] -= offset   # world positions the game keeps itself
```

When the focus (`focus`, empty: the current Camera3D) is farther than `threshold` from the origin, the world moves
back by the focus position, rounded to whole `cell_size` on each axis (half a cell rounds toward zero; not on Y unless
`vertical` is on), in one physics frame, and `origin_shifted(offset)` is emitted.

- What moves: the parent's Node3D children, also the Node3D children of plain `Node` containers among them
  (`auto_roots`), nodes in the group `go_origin`, and nodes given to `register_root(node)`. A node in the group
  `go_origin_skip` stays where it is, with everything below it (a GOStreamer there is not told either). A node that
  moves with one of those (below it) is not moved twice.
- GOStreamer nodes (the group `go_origin_shift`: any node there with a `shift_origin(offset)` method) are told
  instead of moved. Their chunks and cells move back with the world, the manifest and the cells keep their
  coordinates (`GOStreamer.get_origin_offset()`), and nothing loads or unloads because of a shift. A streamer below a
  root that moves (World/Level/Terrain) simply moves with it.
- Rigid bodies (also vehicles and active ragdoll bones) keep their linear and angular velocity, read from the physics
  server before the move and set again after it. Kinematic bodies (CharacterBody3D, AnimatableBody3D, frozen rigid
  bodies) are placed, not moved: a moved kinematic body would get the jump as its velocity for one step and fling what
  touches it. A rigid body that slept before the shift is put back to sleep on the next physics frame when it is still
  at rest (Godot Physics wakes bodies it moves; Jolt does not). Works with Godot Physics and Jolt Physics.
- A body, particle system, focus or camera that does not follow its root (a `top_level` projectile under a gun, a node
  below a plain Node inside a root) is put in place itself, and so is an AnimatableBody3D root that syncs to physics
  (it would put itself back). Any other node that does not follow (a `top_level` mesh, a trail): add it to the group
  `go_origin`.
- World-space particles (`local_coords` off) keep their particles in world coordinates, so the ones in the air stay
  behind: a GPUParticles3D or CPUParticles3D that keeps emitting starts its cycle again at its emitter; a one-shot or
  stopped one is left to finish. A process material that inherits the emitter's velocity sees the jump for one frame.
- NavigationAgent3D nodes that are on their way keep their target (`target_position` moves with the world). Navigation
  regions move with their nodes; the map takes them on its next update.
- `reset_physics_interpolation()` is called on everything that moved (physics interpolation, Godot 4.4+ in 3D).
- `shader_global`: the name of a global shader uniform (vec3, Project Settings > Shader Globals) that GOOrigin keeps at
  the sum of the shifts, so world-space shaders (triplanar textures, noise, water) can add it back. A name that is not
  in Project Settings > Shader Globals is not set, with one warning.

```gdscript
origin.get_origin_offset()         # the sum of the shifts (global space)
origin.world_position(p)           # a position now -> where it is in the world as if nothing had shifted (saves, network)
origin.local_position(world_p)     # and back
origin.check()                     # shift now when past the threshold (also what each physics frame does)
origin.shift(Vector3(2048, 0, 0))  # shift by exactly this, now
origin.get_roots()                 # what the next shift moves, and the streamers it tells
origin.get_stats()                 # shifts, offset, last_shift_ms, max_shift_ms, last: what the last shift handled
```

- Exports: `threshold` (2000 m), `cell_size` (64 m; 0: the exact focus position), `focus`, `vertical` (off: only X
  and Z move and only the distance on the ground plane counts, so heights stay what they were: sea level, height fog,
  scripts that compare `position.y` with a fixed height; on: Y shifts too, for flight and space), `auto_roots` (on),
  `enabled` (on: checked every physics frame), `shader_global`.
- Keep `threshold` well above `cell_size`. Positions the game keeps itself (waypoints, spawn points, saved games,
  network state, AI targets in script variables) are the game's: move them in `origin_shifted`, or keep them as world
  positions through `world_position()` / `local_position()`.
- An animation that sets the position of a root itself puts it back where it was: animate a child of the root instead.
  Soft bodies and baked lightmaps are not moved specially.

## GOSpawnQueue

```gdscript
GOSpawnQueue.add(parent, node_or_packed_scene, func(node): ...)
GOSpawnQueue.instantiate_async("res://enemy.tscn", parent, func(node): ...)
```

Spends at most `budget_ms` (1.5) per frame. `pending()` is the number still waiting.

## GOPrewarm

```gdscript
var prewarm := GOPrewarm.new()
add_child(prewarm)
prewarm.progress.connect(func(done, total): bar.value = float(done) / total)
await prewarm.run(["res://world/chunks/c_0_0.tscn", get_tree().current_scene])
```

`prewarm_scene(sources)` (paths, PackedScenes, Nodes), `prewarm_materials(materials)`, `run(sources = null)`,
`pending()`; signals `progress(done, total)`, `finished()`. Each unique material + vertex format (also as shadow
caster and as MultiMesh) is drawn for `frames_per_batch` frames, a few centimetres across, in front of the current
camera; without a 3D camera, or with `force_sub_viewport`, in a SubViewport of its own. The node must be in the tree.
`run()` while a run is going adds to that run and returns when everything is drawn. GOWorldPolicy leaves the stage
alone (it carries the meta `go_keep`).

## GOLod

`GOLod.apply_bias(root, bias)` multiplies `visibility_range_begin/end` and their margins under `root`. The authored
ranges are kept in the `go_vr` meta, so the bias does not compound. GOQuality's `lod_bias` calls it on the current
scene and on every scene that comes in later (a scene change, the main scene with `apply_on_ready`), GOStreamer on
every chunk it loads.

## GOWorldPolicy

For worlds that are built from code. Every `GeometryInstance3D` and `Light3D` that enters the tree is queued and
handled within `budget_ms` per frame: a visibility range from the object's own box (not drawn where it is smaller
than `pixels` on a 1080p screen), no shadow below `shadow_min_radius`, and a distance fade on omni and spot lights
(shadow first). Nodes that already have a range or a fade are not touched; the group or meta `go_keep` opts a node
(and, for the meta, everything below it, however deep) out. Settings come from `world_policy.json` next to the
script. With `enabled` off nothing is queued; switched on, it handles what is in the tree then.

```gdscript
add_child(load("res://addons/gameoptimizer/go_world_policy.gd").new())   # without the autoload
GOWorldPolicy.get_stats()   # seen, ranges_set, shadows_off, lights_faded, left_alone, pending
```

## GOProbe

```sh
godot --path <project> -- --go-probe=/abs/out.json --go-frames=600 --go-warmup=60 \
  --go-route=/abs/route.json --go-shots=/abs/dir --go-tier=high --go-wait-settled=1
```

Route: `{"mode":"fly"|"stations","speed":30,"stations":[{"pos":[x,y,z],"look_at":[x,y,z]}]}`. `fly` moves a camera
of its own along the stations, the same distance every frame (so two runs see the same frames; `speed` is not
used); `stations` goes from one to the next, waits for streamers, measures, and saves `station_000.png` ... to
`--go-shots`. Without a route the scene is measured as it is. Route positions are world positions: with a GOOrigin
in the scene the camera goes to them through its shifts (one shift per far station, not one per frame), and the
positions in the report are world positions too. Vsync, the fps cap and low-processor mode are off while
probing, also with `--go-tier` or a tier the game applies (GOQuality overrides `vsync` and `max_fps` for the run). A
run that forces
`--rendering-method` also passes it as `--go-renderer=<method>`: Godot 4.3 has no
`RenderingServer.get_current_rendering_method()` and keeps `--rendering-method` out of `OS.get_cmdline_args()`, so
the probe (the report's `renderer`) and GOQuality read the method from there; without it, 4.3 goes by
`rendering/renderer/rendering_method` (with its `.mobile` and `.web` overrides) and whether there is a
RenderingDevice. Godot 4.4 and newer are asked directly.

The report (`"version": 2`) has `frame_ms`, `process_ms`, `physics_ms` (each `p50`, `p95`, `p99`, `max`, `mean`;
`process_ms` and `physics_ms` are Godot's `Performance` monitors: the slowest frame of the last second, and
`process_ms` includes rendering), `timing`, `passes`, `display`, `hitches` (the 20 worst, with position, chunks
loading and pipelines compiled on that frame), `hitch_count`, `hitch_threshold_ms`, `pipeline_compiles`, `monitors`
(`draw_calls`, `primitives`, `objects`, `video_mem_mb`, `texture_mem_mb`, `buffer_mem_mb`, `nodes`, `orphans`,
`static_mem_mb`, `physics_active_objects`, each `avg` and `max`), `stations`, `streamers`, `origin` (the GOOrigin's
`get_stats()` and `path`, or null without one) and `warnings`. The game quits when the report is written.

`timing` splits every measured frame (each part `p50`, `p95`, `p99`, `max`, `mean`):

| Part | Measured from |
| --- | --- |
| `script_ms` | `SceneTree.process_frame` to the probe (it runs last), plus the rest of the process step until `RenderingServer.frame_pre_draw`: every `_process`, timers, tweens, deferred calls |
| `physics_ms` | in a frame with a physics step: the end of the last draw (headless: the first `SceneTree.physics_frame`) to `process_frame`: physics callbacks (`_integrate_forces`, body and area signals), every `_physics_process`, navigation, the physics step |
| `render_cpu_ms` | `RenderingServer.get_frame_setup_time_cpu()` plus `viewport_get_measured_render_time_cpu()` |
| `gpu_ms` | `RenderingServer.viewport_get_measured_render_time_gpu()` |
| `draw_ms` | `frame_pre_draw` to `frame_post_draw`: CPU rendering, the updates no viewport times (particles, reflection probes, VoxelGI), and waiting for the GPU and the display |
| `probe_ms` | the probe's own work |

Render times are measured for the root viewport and the first 16 SubViewports that update every frame
(`viewports_measured`; `subviewports_not_measured` counts the rest). Headless nothing is drawn, so the render parts
are 0. `passes` holds the `visible`, `shadow` and `canvas` passes of those viewports, each with `objects`,
`primitives` and `draw_calls` (`avg`, `max`). `display` has `server`, `headless`, `refresh_hz`, `vsync_mode`,
`max_fps`, `low_processor_mode`, `render_thread_separate` and `adapter_type` (`RenderingDevice.DeviceType`; 4 is
a CPU, i.e. a software renderer). Every station has `frame_ms`, `draw_calls`, `primitives`, the medians of
`timing`, the averages of `passes` and `camera_pos` (where the camera was in the world on its last measured frame).
`optimizer_bench` adds `display.fixed_fps` (the engine keeps `--fixed-fps` out of `OS.get_cmdline_args()`) and
`bound`: what bounds the frame at each station and over the run.
