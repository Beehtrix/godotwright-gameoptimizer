// Copies the version from package.json into every file that names it: the MCP Registry entry (server.json, both
// version fields), the Claude Code plugin and the Gemini CLI extension. `npm version <x>` runs this for you.
//
//   node scripts/sync-version.mjs [root]
//
// Only the version values change; the rest of each file is kept byte for byte, so a second run changes nothing.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSIONED = ["server.json", "plugins/gameoptimizer/.claude-plugin/plugin.json", "gemini-extension.json"];

/** The text with every "version" value set to `version`. Throws when the file then does not carry it where expected. */
export function setVersion(text, version, file = "file") {
  const out = text.replace(/("version"\s*:\s*)"[^"]*"/g, (_, key) => `${key}${JSON.stringify(version)}`);
  const data = JSON.parse(out);
  const places = [data.version, ...(Array.isArray(data.packages) ? data.packages.map((p) => p.version) : [])];
  if (places.some((v) => v !== version)) throw new Error(`${file}: no "version" field to set`);
  return out;
}

/** Writes package.json's version into the files in VERSIONED under `root`. Returns the version and the files changed. */
export function syncVersion(root) {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const changed = [];
  for (const file of VERSIONED) {
    const path = join(root, file);
    const before = readFileSync(path, "utf8");
    const after = setVersion(before, version, file);
    if (after !== before) {
      writeFileSync(path, after);
      changed.push(file);
    }
  }
  return { version, changed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), "..", ".."));
  const { version, changed } = syncVersion(root);
  console.log(changed.length ? `version ${version} written to ${changed.join(", ")}` : `version ${version}: every file already has it`);
}
