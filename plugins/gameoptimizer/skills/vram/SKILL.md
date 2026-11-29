---
name: vram
description: 'Use when a Godot 4 game uses too much video memory or memory (out-of-memory crashes, a VRAM warning, textures that blur or pop when the budget is full, a game that does not fit a mobile device, Steam Deck or a 4 GB GPU), or when the export is too large. Lists what fills the budget (textures by estimated GPU memory, uncompressed WAV audio, the whole world resident at once), applies the texture, audio and streaming fixes one at a time and checks video and texture memory with a benchmark. Also in Dutch: "te veel geheugen", "te veel videogeheugen", "VRAM vol", "geheugen loopt vol", "crasht door geheugen", "textures te groot", "export te groot".'
argument-hint: "[what runs out of memory, optional]"
---

# Memory and video memory in a Godot game

Work on $ARGUMENTS (or what the user named). Project: `${user_config.project}` from the plugin settings; pass it as
`project`, or leave `project` out when it is empty so the tools use the folder Claude Code runs in.

## 1. See what fills it

- `optimizer_textures {project}`: every texture with its size, import mode and estimated GPU memory, largest first,
  the total (`vram_mb`) and the total after the textures fix (`vram_mb_if_fixed`). No Godot needed.
- `optimizer_audit {project}`: the texture findings (`textures/uncompressed-3d`, `textures/no-mipmaps-3d`,
  `textures/oversized`, `textures/embedded-in-models`, `textures/not-imported`), long WAV files that stay
  uncompressed in memory, and a world that is one scene, so all of it is resident at once. Pass `target` (`mobile`,
  `web`, `steamdeck`, `vr`) when the game ships there: the budgets and the texture formats follow it.
- `optimizer_bench {project, label: "baseline"}`: the measured `video_mem_mb`, `texture_mem_mb` and `static_mem_mb`
  in `monitors` (static memory is only reported by debug builds). Measure the same scene and route every time.
- A world built from code, or textures made at run time: `optimizer_census {project}` lists the textures in use with
  their GPU format; `live/uncompressed-textures` names them.

## 2. Fix one thing at a time

- Textures used in 3D: `optimizer_fix {fix: "textures", dry_run: true}`, then without `dry_run`. VRAM compression and
  mipmaps; `size_limit` also caps the size in pixels, and never raises a lower cap that is set. With `target: "mobile"`
  the audit reports textures over 2048 px (`target/mobile-texture-size`), and the plan passes `size_limit: 2048` when
  they are imported textures on 3D materials (a DDS or KTX file has no import settings: export it again smaller). It
  edits `.import` files: bench with `reimport: true`. 2D textures are left alone. Look at the screenshots in
  `optimizer_compare`: UI textures and pixel art must stay sharp.
- Textures inside `.glb` files (`textures/embedded-in-models`): models that share a texture each carry a copy, so
  the same pixels are in VRAM several times. Export shared textures as files next to the models; no fix does this.
- Long music and ambience in WAV: `optimizer_fix {fix: "audio"}` compresses WAV files of at least `min_seconds`
  (default 10 s) in their `.import` files: Quite OK Audio on Godot 4.3+, IMA-ADPCM before. Short effects stay WAV.
  Bench with `reimport: true`. `audio/wav-not-importable` names WAV files Godot cannot import at all, with the
  ffmpeg command to re-export them.
- The whole world in memory: stream it. `optimizer_fix {fix: "install"}`, commit, then
  `optimizer_fix {fix: "partition"}`: only the chunks near the camera are loaded. See
  `optimizer_explain {topic: "streaming"}`.
- Textures made from images at run time: bake them to compressed files in the project instead.

`optimizer_explain {topic: "textures"}` says why each texture setting costs memory.

## 3. Prove it

`optimizer_bench {label: "<fix>", reimport: true}`, then `optimizer_compare {run: "<fix>"}`: video and texture memory
must drop with the picture unchanged. `optimizer_undo` when the picture changed in a way the user does not accept.

## Export size

Files that no scene, resource, script or setting refers to cost download size, not memory:
`optimizer_unused {project}` lists them, conservatively; `exclude_filter: true` also gives the `export_presets.cfg`
line that keeps them out of the build without deleting anything. Delete them only after the user agrees, in a commit
of their own. Autoloads that keep many MB for the whole run are a load-time finding
(`load/autoload-preloads-heavy`).

Memory that keeps growing over a long session is a leak, not a budget: the optimizer does not find leaks. With
Godotwright installed, `godot_leaks` on the scene that streams or reloads names what is left behind.

End with the memory before and after (video, texture, static), the fixes kept and undone, and what is left over
budget.
