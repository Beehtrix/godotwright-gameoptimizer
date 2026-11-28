# Godotwright Game Optimizer

Performance tools for Godot 4 games, from the `gameoptimizer` MCP server (`optimizer_*`). Every tool returns JSON.
Pass `project` (the folder with `project.godot`); without it the tools use the folder Gemini CLI runs in. The audit,
the cost map and every fix need no Godot; measuring needs Godot 4.3 or newer (`GODOT`, set it with
`gemini extensions config godotwright-gameoptimizer GODOT`, or `godot` on the PATH).

When a Godot game is slow, stutters, loads slowly or uses too much memory, run the measured loop:

1. `optimizer_status {project}`: where the loop stands, whether Godot is found, the next step.
2. `optimizer_audit {project}`: ranked findings with evidence and a plan of fixes, in order. Pass `target`
   (`mobile`, `web`, `steamdeck`, `vr`) when the game ships there.
3. `optimizer_bench {project, label: "baseline"}`. Use `mode: "fly"` for stutter and streaming, and the same mode for
   every later run.
4. One plan step at a time: `optimizer_fix {project, fix}` (`dry_run: true` first when unsure), then
   `optimizer_bench {project, label: "<fix>"}` (`reimport: true` after `textures`, `lods` or `audio`) and
   `optimizer_compare {project, run: "<fix>"}`.
5. Keep the fix when the verdict is an improvement with the picture unchanged; otherwise `optimizer_undo {project}`.
   Commit before `instancing` and `partition`; `partition` needs the `install` fix first.
6. Findings without a fix: `optimizer_explain {topic: "<finding id>"}` says what to change in the code or content.

A world built from code, or a game that is only a `.pck`: `optimizer_census {project}` or `{pack: "game.pck"}`, then
`optimizer_fix {fix: "policy"}`. Memory: `optimizer_textures {project}`. CI budgets and SARIF: `optimizer_check`.
A Markdown summary for a pull request: `optimizer_report {project}`.

On a machine without a GPU the milliseconds come from a software renderer: trust draw calls, primitives, nodes and
memory, and say that the frame times are relative. Never keep a fix the benchmark does not support. Report p50 and p99
frame time, hitches, draw calls, nodes and memory before and after, and the fixes kept and undone.

The full workflow is the `gameoptimizer` skill in `skills/gameoptimizer/SKILL.md`.
