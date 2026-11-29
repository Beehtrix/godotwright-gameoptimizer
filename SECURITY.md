# Security

## Report a vulnerability

Report it privately through
[GitHub security advisories](https://github.com/laaielichter/godotwright-gameoptimizer/security/advisories/new).
Please do not open a public issue for it. A fix for a confirmed problem goes out in a new release.

Only the latest release is supported.

## What the Game Optimizer does on your machine

- It reads Godot projects. `audit`, `costmap`, `textures` and `unused` only read files. `bench`, `census` and
  `import` run Godot on the project, which runs the project's own scripts: treat projects from people you do not trust
  like any other code you run.
- Fixes write only inside the project, show the change first with `dry_run`, and go through a journal, so
  `optimizer_undo` puts every byte back. `optimizer_check` with `sarif` and `report --write` write the file you name.
- Nothing leaves your machine: the server makes no network requests.

## How releases are made

- A release is a tag `vX.Y.Z` on `main`; the Release workflow makes the GitHub release from CHANGELOG.md. Installs
  run from this repository (`npx -y github:laaielichter/godotwright-gameoptimizer`).
- Every GitHub Action the workflows use is pinned to a commit, and checkouts do not keep git credentials.
- CodeQL scans the code and the workflows; Dependabot proposes updates for the pinned actions every week.
