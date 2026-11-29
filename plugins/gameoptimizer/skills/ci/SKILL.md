---
name: ci
description: 'Use when a Godot 4 project should keep its performance in CI or in review - performance budgets that fail a pull request (score, high findings, VRAM, draw calls and triangles in view, nodes, and with Godot the p99 frame time and hitches), audit findings as SARIF for GitHub code scanning, a baseline so only new problems fail, or a performance report for a pull request description. Sets up gameoptimizer.json and a GitHub Actions workflow around optimizer_check. Also in Dutch: "prestatiebudget", "performance budget in CI", "faal de pull request als het trager wordt", "regressie voorkomen", "SARIF", "code scanning", "prestaties bewaken".'
argument-hint: "[budget or CI system, optional]"
---

# Performance budgets in CI

Work on $ARGUMENTS (or what the user named). Project: `${user_config.project}` from the plugin settings; pass it as
`project`, or leave `project` out when it is empty so the tools use the folder Claude Code runs in.

A budget turns "it got slower" into a failing check on the pull request that made it slower. Static budgets come
from the audit and need no Godot, so they run on any CI machine in seconds. Measured budgets need Godot and a GPU.

## 1. Start from the numbers the project has today

1. `optimizer_audit {project}` (with `target` when the game ships on `mobile`, `web`, `steamdeck` or `vr`). Fix what is
   cheap first: the optimize skill has the loop.
2. Findings the team accepts go in `gameoptimizer.json` at the project root under `ignore`, each with its reason:
   `{"id": "world/no-occluders", "reason": "indoor levels only"}`. A `file` glob limits it to some files, and an id
   that ends in `*` covers a family. Ignored findings leave the score and the plan.
3. `optimizer_check {project, save_baseline: true}` saves today's findings in `gameoptimizer.baseline.json` at the
   project root.
   With `new_only: true` (`--new-only`) the finding budgets (`high_max`, `medium_max`, `findings_max`) then count
   only findings that are not in the baseline, so an old project can adopt budgets without fixing everything first.
   Commit it next to `gameoptimizer.json` (`.gameoptimizer/` stays in `.gitignore`). Save it again when the team
   accepts the findings of today.

## 2. Write the budgets

`gameoptimizer.json`, next to `project.godot`. `optimizer_check {project}` without budgets reports the score and the
findings; set each limit a little above today's value, so the check passes now and fails on the next real regression:

```json
{
  "$schema": "https://raw.githubusercontent.com/laaielichter/godotwright-gameoptimizer/main/gameoptimizer.schema.json",
  "target": "desktop",
  "budgets": {
    "score_min": 70,
    "high_max": 0,
    "texture_vram_mb_max": 1500,
    "view_draws_max": 4000,
    "view_triangles_max": 8000000,
    "scene_nodes_max": 60000
  },
  "ignore": []
}
```

`$schema` lets editors complete and check every key; a wrong key or type is an error (exit code 2), never a silent
default. These static budgets need no Godot. Measured budgets (`frame_ms_p50_max`, `frame_ms_p99_max`,
`hitches_max`, `draw_calls_max`, `video_mem_mb_max`, `nodes_max`) read a benchmark report: the one named by `run`,
else `baseline`, else the newest. Without a report they are skipped, never passed; with `require_measured: true`
(`--require-measured`) they fail instead, for a job that must benchmark. Use the frame-time budgets only on a runner
with a GPU: on a software renderer the milliseconds are relative, and a headless run draws nothing, so its
draw-call and video-memory budgets are skipped (or fail with `require_measured`).

`optimizer_check {project}` returns pass or fail for every budget with its value and its limit; `budgets` overrides
the file for one run. On the command line `check` exits with 1 when a budget fails, which fails the CI job.

## 3. GitHub Actions with code scanning

`.github/workflows/performance.yml`:

```yaml
name: Performance budget

on:
  pull_request:

permissions:
  contents: read
  security-events: write

jobs:
  budget:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npx -y github:laaielichter/godotwright-gameoptimizer check . --new-only --sarif gameoptimizer.sarif
      - uses: github/codeql-action/upload-sarif@v4
        if: always()
        with:
          sarif_file: gameoptimizer.sarif
          category: gameoptimizer
```

Drop `--new-only` when there is no saved baseline: the check refuses to run without one. `--sarif`
(`optimizer_check {project, sarif: "gameoptimizer.sarif"}` over MCP, where a relative path starts at the folder
the server runs in, not at the project) writes the audit findings as SARIF 2.1.0, with
the file and line where a finding has them, and with a baseline each result is marked new or unchanged, so the
findings show as annotations on the pull request. Code scanning is free on public repositories; private ones need
GitHub Advanced Security. Without it, drop the upload step: the check still fails the job. When the Godot project is
in a subfolder of the repository, replace `.` with that folder: SARIF paths start at the repository root either way
(`--sarif-root` names another root). A repository with two Godot projects needs one `category` per project in
upload-sarif.

"Export all resources" packs `.json` files, so `gameoptimizer.json` and `gameoptimizer.baseline.json` go into the
game too (a few KB): add `gameoptimizer*.json` to the export preset's exclude filter.

## 4. Report on the pull request

`optimizer_report {project}` returns the audit score, the top findings, the plan, the journal of fixes and the
benchmark history as Markdown for a pull request description; `write: true` also saves `.gameoptimizer/report.md`.
`optimizer_history {project}` gives the same runs as JSON.

Before you finish, run `optimizer_check {project}` once yourself and show the user the result: which budgets pass,
which fail, and by how much.
