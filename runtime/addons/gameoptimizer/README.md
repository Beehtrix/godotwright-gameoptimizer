# Game Optimizer runtime kit

The Godot side of godotwright-gameoptimizer. Copy `addons/gameoptimizer/` into a project and enable the plugin
(Project Settings > Plugins); that adds four autoloads. Godot 4.3 or newer; tested on 4.7.2, Forward+ and headless.
Engine features newer than 4.3 (SMAA, the viewport's anisotropic filtering, SSR half size, the current rendering
method) are used only where the running Godot has them. The scripts load each other by path, so a project that was
never opened in the editor runs them; your own scripts need one import (or the editor) before they can name
`GOStreamer`, `GOPrewarm` or `GOLod`.

| Script | What it is | For |
| --- | --- | --- |
| `go_quality.gd` | autoload `GOQuality` | quality tiers that apply at runtime |
| `go_governor.gd` | autoload `GOGovernor` | holds a frame rate by scaling resolution and settings |
| `go_streamer.gd` | `class_name GOStreamer` (Node3D) | loads world chunks around the camera without hitches |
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
  `get_loaded_ids()`, `get_chunk_node(id)`, `get_stats()`, `load_all_blocking()`.
- Signals `chunk_loaded(id)`, `chunk_unloaded(id)`, `settled()`.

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
`--go-shots`. Without a route the scene is measured as it is. Vsync and the fps cap are off while probing, also with
`--go-tier` or a tier the game applies (GOQuality overrides `vsync` and `max_fps` for the run).

The report has `frame_ms`, `process_ms`, `physics_ms` (each `p50`, `p95`, `p99`, `max`, `mean`), `hitches` (the 20
worst, with position, chunks loading and pipelines compiled on that frame), `hitch_count`, `hitch_threshold_ms`,
`pipeline_compiles`, `monitors` (`draw_calls`, `primitives`, `objects`, `video_mem_mb`, `texture_mem_mb`,
`buffer_mem_mb`, `nodes`, `orphans`, `static_mem_mb`, `physics_active_objects`, each `avg` and `max`), `stations`,
`streamers` and `warnings`. The game quits when the report is written.
