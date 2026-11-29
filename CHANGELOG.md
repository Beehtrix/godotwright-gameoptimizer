# Changelog

## 0.3.0

Budgets and SARIF for CI, 50 new rules, a verdict on what bounds each frame, a floating origin and streaming for
worlds built from code. Installs as a Claude Code plugin or a Gemini CLI extension.

### Agents and CI

- `optimizer_status`: where the project stands in the loop (Godot, runtime kit, journal, runs, baseline) and the next
  call, ready to make.
- `optimizer_check`: the budgets in `gameoptimizer.json`, each judged pass or fail; exit code 1 on a fail. Static
  budgets need no Godot; measured ones read the last benchmark report and are skipped without one, never passed.
- `optimizer_check --save-baseline` writes `gameoptimizer.baseline.json` next to `gameoptimizer.json`, to commit;
  with `--new-only` only findings that are not in it count against the budgets.
- `optimizer_check --sarif` writes SARIF 2.1.0 for GitHub code scanning, with paths from the git repository root
  (`--sarif-root` names another) and a fingerprint per result that survives code moving up or down.
- `--require-measured`: a measured budget without a benchmark report, or with the zeros of a headless run, fails
  instead of being skipped.
- `gameoptimizer.json` holds `target`, `ignore` (finding ids, `script/*` prefixes, `file` globs, a reason) and
  `budgets`. A mistake in it is an error (exit 2), never a silent default. `gameoptimizer.schema.json` gives editors
  completion and checks.
- `optimizer_history`: every benchmark run, oldest first, with the change of p50, p99, draw calls and video memory
  against the baseline.
- `optimizer_report`: one Markdown page for a pull request (audit, fixes, runs, the last comparison); `--write` also
  saves `.gameoptimizer/report.md`. No absolute paths.
- `optimizer_unused`: files nothing refers to, by folder and size. Read-only; `--exclude-filter` gives the
  `export_presets.cfg` line that keeps them out of the build.
- Claude Code plugin: the server, four skills (`optimize`, `stutter`, `vram`, `ci`), the `game-optimizer` subagent
  and `/gameoptimizer:perf-check`, from `/plugin marketplace add laaielichter/godotwright-gameoptimizer`.
- Gemini CLI extension: the server, `GEMINI.md` and settings for the Godot binary and the project.
- One-click install links for Cursor and VS Code in the README and on the website.
- `GAMEOPTIMIZER_PROJECT` is the project of every call that names none; the plugin and the extension set it from
  their settings. An empty value or an unexpanded `${...}` counts as unset (`GODOT` too).
- MCP resources (the loop, the skill, the runtime API, `gameoptimizer://explain/{topic}`), five prompts (`optimize`,
  `fix-stutter`, `reduce-vram`, `optimize-for-mobile`, `ci-budget`), completions, and annotations on every tool.
- `target` for `optimizer_audit`, `optimizer_check` and the `settings` fix: `desktop`, `mobile`, `web`, `steamdeck`
  or `vr`. Rules and recommended settings follow it.
- 15 new `optimizer_explain` topics; every finding id the audit or the census can report now resolves to one.

### New rules

- Scripts, eight rules: GPU readbacks, file I/O and `OS.delay_msec` on the main thread; `connect()`, timers,
  spawn-and-free churn, physics queries in loops and per-pixel loops in code that runs every frame.
- Audio: long WAV files imported uncompressed; WAV files Godot cannot import, with the reason and how to re-export;
  many 3D players without `max_distance`.
- Materials: alpha blending on many instances, duplicate materials, double-sided closed meshes.
- Environment: several costly screen effects with no quality tiers, a raised volumetric fog buffer, SSR above 128
  steps, VoxelGI at 512 subdivisions with its GPU memory.
- 2D: shadowed 2D lights, deprecated `TileMap` nodes and TileMaps with many layers, static sprites that could be
  tiles, a material copy per canvas item.
- Physics, navigation and animation: continuous collision on many bodies, areas that are monitoring and
  monitorable, masks on all 32 layers, many avoidance agents, navigation baked per frame or on the main thread,
  animation that runs off screen.
- Physics feel: interpolation off while scripts move bodies below 120 ticks (judder on 120 to 165 Hz screens), the
  default cap of 8 steps per frame with 100 or more moving bodies, cameras that copy a body in `_process`.
- Load time: what the main scene and the autoloads load before the first frame, heavy autoloads, files the game
  loads that an export preset leaves out, unused files that an export still packs.
- Export presets: no shader baker on Godot 4.5+ for Forward+ and Mobile, scripts exported as text.
- Targets: the renderer and effects a target runs, ETC2/ASTC import, texture size and lights per mesh on mobile,
  occluders on the web, native resolution on the Steam Deck, temporal AA and foveation with MSAA in VR.
- `runtime/kit-not-applied`: the kit is installed but no quality tier is ever applied.
- `physics/run-on-separate-thread`: advice only, and only when no script uses the physics state outside
  `_physics_process`.

### New fixes

- `audio`: compressed WAV imports for files of `min_seconds` (default 10) or longer: Quite OK Audio on Godot 4.3+,
  IMA-ADPCM before (loops that are not forward are skipped there).
- `physics`: physics interpolation on and, with `max_steps`, the step cap the audit recommends. Risk: gameplay.
- `export`: the shader baker and compressed binary tokens in `export_presets.cfg` (`preset` for one), nothing else.
- `origin`: a GOOrigin node under the world scene's root (after `install`); `world/far-from-origin` goes quiet
  once it is there.

### Measuring

- `optimizer_bench` says what bounds the frame at each station and over the run: `gpu`, `cpu-render`, `script`,
  `physics`, `vsync`, or `unknown` with the reason (headless, a software renderer), and the fixes that matter most.
- The probe splits every frame into script, physics, CPU rendering and GPU time, and counts objects, primitives and
  draw calls per pass (visible, shadow, canvas).
- `optimizer_compare` says which part of the frame a fix moved, and when that part did not limit the frame, which
  part to cut next. The audit's plan marks the steps that matter for the baseline's bound.
- Honest verdicts: a change from 0 counts (with no percentage), faster p50 with slower p99 is "mixed", more hitches
  are named, and runs without screenshots say the picture was not compared, and why.
- `bench`: `mode` also applies with a `route`, a route without a mode runs in stations mode, a relative route is
  read from the project, and a broken route fails before Godot starts.
- Timeouts stop Godot and Xvfb under xvfb-run (before, Xvfb kept running), and Ctrl+C stops Godot too.
- `optimizer_import` reports `ok: false` with the exit code, the reason and the end of the output when Godot fails.
  It used to say `ok: true`.
- A `godot` path or `GODOT` value that does not exist or cannot run is an error that names it. It used to fall back
  to another godot on the PATH. `Godot.app` resolves to its binary.

### Runtime kit

- GOOrigin, a floating origin: past 2 km from the origin the world moves back by whole cells in one physics frame.
  Bodies keep their velocity, characters and platforms do not fling what they touch, streamers keep what they loaded.
- GOStreamer generator sources: `register_source(name, cell_size, build, release)` streams cells that your code
  builds on a worker thread, with the same frame budget, radii and prediction as chunks.
- The kit and the census load on Godot 4.3 again: they called `RenderingServer.get_current_rendering_method()`,
  which came with 4.4. `bench --renderer` also hands the renderer to the probe (`--go-renderer`), since 4.3 cannot
  ask the engine.
- The kit loads its own scripts by path, so a bench right after `install` or `partition` no longer measures an empty
  world for want of a re-import.
- `bench` with `tier` measures with vsync and the fps cap off again.
- GOGovernor never makes a setting dearer than the tier has it, and `stop()` restores the scale without a tier.
- GOQuality's `lod_bias` also reaches scenes that load later.
- GOStreamer: `load_manifest()` while streaming no longer loads chunks twice; chunk children keep their owner, so
  `%UniqueName` works; a chunk root with a script comes in whole; a streamer that leaves the tree and returns carries
  on.
- GOPrewarm: `run()` during a run adds to it instead of skipping; shadow pipelines are warmed with GOWorldPolicy on.
- GOWorldPolicy: the `go_keep` meta covers everything below it; with `enabled` off nothing is queued.
- GOSpawnQueue: a queued node freed before its turn no longer stops that frame's spawns.

### Fixed

- The texture report reads Radiance `.hdr` and OpenEXR `.exr` headers, so HDR skies and EXR lightmaps are listed
  with their real size and counted at 8 bytes per pixel in the VRAM total. Before, they were skipped. Thanks to
  @kragent66-glitch! (#6, #11)
- `--cell-size` / `cell_size` of 0, a negative number or a value that is not a number (`abc`) is refused at once
  with an error that names the option. Before, `costmap` and the `instancing` and `partition` fixes hung.
  Thanks to @rishav-raj-genx! (#3, #13)
- A value outside an option's choices (`--min-severity bogus`, `--detail nope`, `bench --mode bogus`) is refused
  with an error that names the option and lists the allowed values, on the CLI and over MCP. Before, `audit` then
  hid every finding. Thanks to @haseemajaz! (#16, #18)
- `optimizer_audit` lists `cell_size` in its input schema, so `audit --cell-size 8` works on the CLI and agents see
  the input over MCP; a bad value is refused as for `costmap`. Before, the CLI refused the option. Thanks to
  @KripakaraMN15! (#19, #21)
- `optimizer_undo` no longer overwrites work: it refuses when a file the fix wrote was edited since (`force: true`
  undoes anyway) and while a later `partition` uses what `install` added. It removes the folders a fix created.
- A scene outside the project is refused and nothing is written. Before, the fix rewrote the outside file.
- `instancing` keeps each node's material override, shadow mode, layers, GI mode, LOD bias and fade apart (all drew
  with the first node's), and a second run no longer gives two nodes the same name.
- Fixes keep multi-line values, comments inside edited sections and CRLF line endings.
- `textures` deletes the right `.md5` stamp of a VRAM-compressed texture, so Godot 4.3 re-imports it; `size_limit`
  never raises a lower cap.
- `partition`: a chunk folder per container whatever its name, chunks of a container away from the origin in the
  right place, `%Unique` names and outward NodePaths left in the world scene, stand-ins with the node's material and
  shadow mode, `[editable]` marks moved with their chunk, nested containers streamed once, no files when nothing moves.
- World model: inherited and nested instances placed with their overrides, nodes added under instances, glTF node
  overrides, hidden subtrees, plain `Node` and `top_level` transforms, MultiMesh `.tres` files, GridMaps and placed
  `.fbx`, `.blend` and `.dae` scenes. Before, copies of an inherited scene collapsed to the origin.
- Cost map: `visibility_range_begin` honoured, stations at eye height above the ground (they were at y = 1.8), no
  stack overflow above about 130 000 cells.
- Hidden folders such as `.history/` are skipped and symbolic links followed; relative `ext_resource` paths resolve
  from their file; a Godot 3 project is refused instead of scoring 100/100.
- After `partition`, chunk and stand-in scenes are no longer audited as worlds or picked as the default scene.
- Findings name a fix only where it settles them: cube-shadow omnis, ranges on meshes inside placed models (now the
  `policy` fix), occluders (baked in the editor, no fix), SDFGI with the kit installed, heavy meshes that have LODs,
  skinned models the `lods` fix leaves alone. Before, the plan kept steps that changed nothing.
- The `settings` fix no longer writes `physics/3d/run_on_separate_thread` (it limits physics queries to the physics
  process), asks for anisotropic filtering only where a material uses it, and writes what `settings/recommended` lists.
- `textures/oversized`: the plan's step caps at 4096 (it passed an input the fix ignored) and is quiet when the
  import already caps the texture.
- 2D textures no longer count as 3D, so `fix textures` leaves 2D art alone. A glTF image named with `%` no longer
  crashes the audit.
- VRAM estimates follow Godot's importer (opaque PNG to BC1, `high_quality` to BPTC, uncompressed DDS) and
  `process/size_limit`.
- The MCP server reads a model again when it changes. It used to keep the first result until a restart.
- Script rules read multi-line headers and calls, backslash continuations, one-line bodies and named lambdas.
  `_draw()` counts as per-frame only when it is redrawn, functions connected to `process_frame` count, editor-only
  code is skipped, and `(i)%COLUMNS` is no `%Unique` lookup.
- MCP follows JSON-RPC and MCP 2025-06-18: notifications get no reply, a batch or a malformed message gets one -32600
  error, and `initialize` echoes a protocol version only when the server speaks it.
- Tool inputs are checked against their schema on the CLI and over MCP. Before, `load_radius: "200"` wrote 20048 into
  every chunk manifest. `null` counts as left out.
- Plan steps carry the project and every argument, in `args` and in `cli`. The `--paraboloid` flag was dropped.
- Without `scene`, the cost map and the scene fixes use the main scene when it is a 3D world, never a chunk.
- `fix partition` without the runtime kit is an error and writes nothing. `demo` into an existing project says to
  pass `--force`, which first removes what earlier runs left.
- `optimizer_census` no longer calls VRAM-compressed textures uncompressed on Godot 4.4 to 4.6, counts every surface,
  overlay and MultiMesh, accepts an absolute `scene` and refuses one outside the project.
- `optimizer_explain` no longer matches keys such as `constructor` to object internals.
- Negative infinity is written as `inf_neg`, which Godot 4.3 can read.
- `undo` refuses an id that is not a whole number (`undo abc`, `undo 1.5`, `undo --id abc`) with an error that
  repeats what was typed, and an id that is not in the journal is an error too (exit 2 on the CLI, `isError` over
  MCP) that lists the entries. Before, `undo abc` silently undid the last fix and `undo 99` exited 0. Thanks to
  @KripakaraMN15! (#22, #24)
- A second, adversarial review of this release found 34 more issues; each is fixed with a regression test:
  - Agents:
    - `optimizer_status` keeps a fix only on "improvement, picture unchanged". On "mixed" or "more hitches" it
      points at the hitches and the undo id, on "picture not compared" it asks for a picture check, on "no
      measurable change" it suggests `optimizer_undo`. Before, it said "Keep <fix>" after all of these.
    - The run `optimizer_status` suggests after a fix repeats how the baseline was started: the scene bench
      launched (not the level a boot scene changed to), its route file, time step, renderer, `--resolution`, tier,
      headless setting and `godot` binary. A run measured differently is measured again, not judged; bench reports
      record `launched_scene`, `requested_resolution` and the real window size. It finds the `fly-baseline` and
      `mobile-baseline` runs the MCP prompts make, and takes a `baseline` input.
    - `undo abc`, `undo 1.5` and `undo -1` inside a project are errors and undo nothing; a lone argument is the
      project only when it is a path that exists (the folder or a file in it). A refused undo is an error (exit 2, `isError`) with its reason;
      `--force` overrides only the edited-files refusal, as the README now says. The one-argument form keeps
      @KripakaraMN15's #22 behaviour and tests.
    - Fix inputs are range-checked: `pixels`, `load_radius` and `far_radius` above 0, the counts and sizes 0 or
      more. Before, `--pixels -5` gave every object a 30 m visibility range.
    - MCP: a client that asks for 2025-03-26 gets 2025-03-26 again (TypeScript SDK 1.12 and older connect), with
      JSON-RPC batches answered on that connection as that version requires.
    - `optimizer_unused` with `folder` `res://`, `./` or the project root lists the whole project. `optimizer_bench`
      returns GOOrigin's stats and each station's camera position.
  - Rules:
    - `world/non-finite-transform`: a node whose saved transform (or mesh) holds `nan` or `inf` is named. Before, it
      hung `audit`, `costmap` and `bench`; now it is left out of the cost map, the bounds and the instancing fix.
    - The audio and materials rules read the overrides of every scene in an inheritance chain, also when a third
      scene places the variant.
    - settings/recommended and the textures fix no longer ask for `import_s3tc_bptc` when every export preset is
      Android, iOS, visionOS, macOS arm64, a desktop preset with S3TC/BPTC off, or Web without `for_desktop`.
    - `runtime/kit-not-applied` also names the fog buffer and SDFGI findings an unapplied kit hides.
      `target/mobile-texture-size` and `textures/no-mipmaps-3d` point at the textures fix only for files it edits
      (not DDS/KTX, atlas, image or layered imports). `optimizer_explain physics/run-on-separate-thread` explains
      the "Space state is inaccessible" errors.
  - Model:
    - glTF models are read as Godot's importer makes them: `nodes/root_scale` (with and without `apply_root_scale`),
      the name suffixes (`-noimp`, `-colonly`, `-navmesh`, `-occonly`, `-col`, `-rigid` and the others) and
      `import/skip_import`, and Godot's node names (unique counters, unnamed nodes, `gltf/naming_version`, skeletons
      and bone attachments), so overrides find their nodes and a model imported at 0.01 no longer raises
      `world/far-from-origin`.
    - `unused` and the load-time rules resolve a relative `load()`, `load_threaded_request()` and
      `change_scene_to_file()` path from `res://`, as ResourceLoader does; `preload()` and `extends` stay relative
      to the script.
    - Flatten and the dependency scan are linear: 20k instances with an override each flatten in about 0.35 s (was
      11 s), and 40k paths on one line scan in about 45 ms (was 15 s).
  - Fixes:
    - partition keeps a sub-resource that the world and moved nodes share as one resource in
      `<scene>_chunks/shared/`, so a script that changes the world's material reaches the streamed nodes too, and
      writes relative `ext_resource` paths it copies into other folders as the `res://` paths they name.
  - Measuring and the runtime kit:
    - `optimizer_bench` in a game with a GOOrigin measures the right views: route positions go through the origin's
      offset, hitch positions are world positions.
    - `GOOrigin.shader_global` is set in a running game (it asked an editor-only RenderingServer call before), and a
      GOStreamer in or below `go_origin_skip` is no longer told to shift.
    - The frame bound names time spent in `RenderingServer.draw` outside the measured viewports as `unknown (in
      draw)` instead of calling such frames script-bound.
    - `optimizer_census` on Godot 4.7 no longer counts AtlasTexture, ViewportTexture, NoiseTexture2D and other
      textures as uncompressed (`get_format()` answers `FORMAT_MAX` for them).
    - Docs: `GOStreamer.load_all_blocking()` is for baking and tests; pipeline compile counts need Godot 4.4 or
      newer; the plugin README says where `sarif` and `optimizer_demo` write.

## 0.2.0

For worlds that are built from code, and games that only exist as a pack.

- `optimizer_census`: starts a scene of a project or a `.pck`, lets the world build and counts the live tree: nodes
  by class, by script and by the script that created them, repeated meshes, a mesh or a material per object,
  objects without a visibility range, textures and their GPU format, nodes that process every frame, SubViewports,
  canvas items. Findings carry ids that start with `live/`.
- `optimizer_fix policy` and `GOWorldPolicy`: a visibility range, shadow rule and distance fade for every mesh and
  light that enters the tree at run time, within a time budget.
- Script rules: whole-tree searches from the root, time tests that are true for a window of frames, label text set
  every frame, textures made from images at run time.
- `optimizer_demo` with `procedural`: the demo world built by a script.

## 0.1.0

First release.

- `optimizer_audit`: world model of every scene (nodes, meshes, triangles, surfaces, lights, bodies, extent), ranked
  findings over world, textures, models, settings, scripts and shaders, and a plan of fixes. No Godot needed.
- `optimizer_costmap`: predicted cost per world cell, hotspots and a benchmark route through them.
- `optimizer_fix`: `install`, `settings`, `textures`, `lods`, `lights`, `ranges`, `instancing`, `partition`, each
  with `dry_run`, journaled and undone with `optimizer_undo`.
- `optimizer_bench` and `optimizer_compare`: measured frame times, hitches, draw calls, memory and a screenshot per
  station, compared metric by metric and pixel by pixel.
- `optimizer_import`: Godot's import with the CPU texture compressor, so it finishes on machines without a GPU.
- Runtime kit `addons/gameoptimizer`: GOQuality (quality tiers), GOGovernor (adaptive resolution and settings),
  GOStreamer (world streaming), GOSpawnQueue, GOPrewarm, GOLod, GOProbe.
- MCP server over stdio and a CLI with the same tools; zero dependencies.
