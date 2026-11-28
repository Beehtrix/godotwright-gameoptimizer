// Stub: gameoptimizer.json (budgets, ignores, target) and applying ignores to findings.
export function loadConfig(project) {
  return {};
}

/** Leaves out the findings the config ignores. Returns the kept findings and what was ignored. */
export function applyIgnores(findings, config) {
  return { findings, ignored: [] };
}
