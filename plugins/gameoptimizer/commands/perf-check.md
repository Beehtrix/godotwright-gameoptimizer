---
description: Check the performance of a Godot project without changing it - audit score, top findings, budgets from gameoptimizer.json and the benchmark history, with the next step.
argument-hint: "[project folder, optional]"
allowed-tools: mcp__plugin_gameoptimizer_gameoptimizer__optimizer_status, mcp__plugin_gameoptimizer_gameoptimizer__optimizer_audit, mcp__plugin_gameoptimizer_gameoptimizer__optimizer_check, mcp__plugin_gameoptimizer_gameoptimizer__optimizer_history, mcp__plugin_gameoptimizer_gameoptimizer__optimizer_textures
---

Check the performance of the Godot project and change nothing: no fixes, no undo, no edits.

Project: $ARGUMENTS. When that is empty, `${user_config.project}` from the plugin settings; when that is empty or not
a folder either, leave `project` out and the tools use the folder Claude Code runs in.

1. `optimizer_status {project}`: Godot, runtime kit, journal, benchmark runs, next step.
2. `optimizer_audit {project, min_severity: "medium"}`: the score, the findings and the plan.
3. When `gameoptimizer.json` next to `project.godot` has `budgets`: `optimizer_check {project}`, and give each budget
   with its value, its limit and pass or fail. Without budgets, say that the ci skill sets them up.
4. When there are benchmark runs: `optimizer_history {project}`, the latest run against the baseline.
5. When video memory is a finding: `optimizer_textures {project, limit: 10}`.

Answer in at most 15 lines: the score, the three findings that cost the most (each with its fix, or "by hand"), the
budgets, the measured trend if there is one, and the next step as one tool call. Offer `/gameoptimizer:optimize` to
run the measured loop.
