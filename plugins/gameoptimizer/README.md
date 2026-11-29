# Godotwright Game Optimizer for Claude Code

The Game Optimizer makes Godot 4 games run faster, and proves it. It audits a project from its files (no Godot
needed), predicts where an open world gets expensive, applies fixes that are journaled and can be undone (world
streaming, instancing, visibility ranges, texture and audio memory, quality tiers, adaptive resolution, physics
interpolation, the shader baker, a floating origin), and measures each one with a benchmark and a screenshot
comparison, so only the fixes that help stay. Each benchmark says what bounds the frame: the GPU, CPU rendering,
scripts or physics.

## Install

In Claude Code:

```text
/plugin marketplace add laaielichter/godotwright-gameoptimizer
/plugin install gameoptimizer@godotwright-gameoptimizer
```

## What you get

- **The MCP server** with every `optimizer_*` tool: `optimizer_status`, `optimizer_audit`, `optimizer_costmap`,
  `optimizer_census`, `optimizer_textures`, `optimizer_unused`, `optimizer_fix`, `optimizer_undo`, `optimizer_bench`,
  `optimizer_compare`, `optimizer_history`, `optimizer_check`, `optimizer_report`, `optimizer_import`,
  `optimizer_explain` and `optimizer_demo`, with MCP resources and prompts. See the
  [tool list](https://github.com/laaielichter/godotwright-gameoptimizer#tools).
- **Skills Claude uses on its own** when the work calls for them, or that you start yourself:
  - `/gameoptimizer:optimize`: the measured loop (audit, baseline, one fix at a time, compare, keep or undo);
  - `/gameoptimizer:stutter`: hitches, stutter while moving and slow loading;
  - `/gameoptimizer:vram`: video memory, memory and export size;
  - `/gameoptimizer:ci`: performance budgets that fail a pull request, SARIF for GitHub code scanning, a report for
    the pull request description.
- **A subagent,** `game-optimizer`, that runs the whole loop in its own context and returns a before and after
  table. It keeps a fix only when the benchmark supports it.
- **A command,** `/gameoptimizer:perf-check`: the score, the top findings, the budgets and the benchmark trend in a
  few lines, without changing anything.

## Settings

Both optional, asked when you install and changed with `/plugin`:

- **Godot project:** the folder with `project.godot`, when it is not the folder Claude Code runs in. The server gets
  it as `GAMEOPTIMIZER_PROJECT`, so every tool call that names no project works on it.
- **Godot 4 program:** the Godot binary, only for measuring (`bench`, `census`, `import`). Empty: `godot` on the
  PATH. The audit, the cost map and every fix work without it. Measuring needs Godot 4.3 or newer.

Start Claude Code in your Godot project folder and ask, for example: *"Make this game run well on the Steam Deck."*

## What it runs, writes and sends

- **Runs:** `npx -y github:laaielichter/godotwright-gameoptimizer mcp`, which downloads the package from this
  repository on the first start. It needs Node.js 20 or newer and has no dependencies. `optimizer_bench`,
  `optimizer_census` and `optimizer_import` run your Godot binary on your project, which runs the project's own
  scripts.
- **Writes:** inside your project, plus the two places you name yourself: the folder you give `optimizer_demo`, and
  the SARIF file you give `optimizer_check` (`sarif`; a relative path starts at the folder the server runs in, which
  is Claude Code's). Every fix goes through a journal in `.gameoptimizer/` (with the benchmark
  reports and screenshots), shows what it would change with `dry_run`, and `optimizer_undo` restores every byte.
  Add `.gameoptimizer/` to your `.gitignore`. `gameoptimizer.json` (budgets) and `gameoptimizer.baseline.json`
  (accepted findings) sit next to `project.godot` and are meant to be committed.
- **Sends:** nothing. There is no telemetry.

## Links

- [Source and README](https://github.com/laaielichter/godotwright-gameoptimizer) ·
  [Website](https://laaielichter.github.io/godotwright-gameoptimizer/) ·
  [Godotwright](https://github.com/laaielichter/Godotwright), the coding toolkit for Godot agents
- License: MIT
