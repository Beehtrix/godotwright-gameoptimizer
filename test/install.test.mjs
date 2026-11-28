// The ways people install the optimizer: the Claude Code plugin and its marketplace, the Gemini CLI extension, the
// MCP Registry entry and the one-click links for Cursor and VS Code. They name the package, its version, its tools and
// its inputs in many files; these tests keep them in step with package.json and src/tools.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { setVersion, VERSIONED } from "../scripts/sync-version.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(join(root, file), "utf8").replace(/\r\n/g, "\n");
const json = (file) => JSON.parse(read(file));
const pkg = json("package.json");
const PLUGIN = "plugins/gameoptimizer";
const SKILLS = ["ci", "optimize", "stutter", "vram"];
const REPO = /github\.com\/([^/]+\/[^/.]+)/.exec(pkg.repository.url)[1];
const SERVER = { command: "npx", args: ["-y", `github:${REPO}`, "mcp"] };

/** Every file under `dir` (relative to the repository root). */
function walk(dir) {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    return statSync(join(root, rel)).isDirectory() ? walk(rel) : [rel];
  });
}

/** The files that tell an agent which tools to call. */
const agentDocs = () => [...walk("plugins"), ...walk("skills"), "GEMINI.md", "llms.txt"].filter((f) => /\.(md|txt)$/.test(f) && existsSync(join(root, f)));

/**
 * The frontmatter of a Markdown file, for the part of YAML these files use: one `key: value` per line, the value
 * plain, 'single' or "double" quoted. It fails where a strict YAML parser would (Gemini CLI and other agents use
 * one), so a description with ": " in it has to be quoted.
 */
function frontmatter(text, file) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, `${file}: no frontmatter`);
  const out = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([A-Za-z][\w-]*):[ \t]+(\S.*)$/.exec(line);
    assert.ok(kv, `${file}: frontmatter line is not "key: value": ${line}`);
    let [, key, v] = kv;
    if (v.startsWith("'")) {
      assert.match(v, /^'(?:[^']|'')*'$/, `${file}: ${key}: unterminated single quotes`);
      v = v.slice(1, -1).replace(/''/g, "'");
    } else if (v.startsWith('"')) v = JSON.parse(v);
    else assert.ok(!/: | #|:$|^[[\]{}&*!|>%@`,?-]/.test(v), `${file}: ${key} needs quotes: a plain YAML value cannot hold ": " or " #"`);
    assert.ok(!(key in out), `${file}: ${key} twice`);
    out[key] = v;
  }
  return out;
}

/** Tool names mentioned in a text: optimizer_audit, also inside mcp__plugin_..._optimizer_audit. */
const toolMentions = (text) => [...new Set([...text.matchAll(/(?<![A-Za-z0-9])optimizer_[a-z]+(?:_[a-z]+)*/g)].map((m) => m[0]))];

/** Calls written as `optimizer_x {key: value, other}`: the tool and the input names. */
function callMentions(text) {
  const calls = [];
  for (const m of text.matchAll(/(?<![A-Za-z0-9])(optimizer_[a-z_]+) \{([^}`]*)\}/g)) {
    const keys = m[2].split(",").map((part) => /^\s*"?([a-z_]+)"?\??\s*(?::|$)/.exec(part)?.[1]).filter(Boolean);
    calls.push({ tool: m[1], keys });
  }
  return calls;
}

const userConfig = () => json(`${PLUGIN}/.claude-plugin/plugin.json`).userConfig ?? {};

test("server.json, the Claude Code plugin and the Gemini CLI extension carry package.json's version", () => {
  const server = json("server.json");
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  for (const p of server.packages) {
    assert.equal(p.identifier, pkg.name);
    assert.equal(p.version, pkg.version);
  }
  assert.equal(json(`${PLUGIN}/.claude-plugin/plugin.json`).version, pkg.version);
  assert.equal(json("gemini-extension.json").version, pkg.version);
  assert.match(pkg.scripts.version, /^node scripts\/sync-version\.mjs && git add /);
  for (const file of VERSIONED) assert.ok(pkg.scripts.version.includes(file), `npm version does not stage ${file}`);
});

test("sync-version writes a new version into every file, keeps the rest byte for byte, and a second run changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "go-sync-"));
  try {
    for (const file of ["package.json", ...VERSIONED]) {
      mkdirSync(join(dir, dirname(file)), { recursive: true });
      copyFileSync(join(root, file), join(dir, file));
    }
    writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, version: "9.8.7-rc.1" }, null, 2) + "\n");
    const run = () => spawnSync(process.execPath, [join(root, "scripts/sync-version.mjs"), dir], { encoding: "utf8" });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    for (const file of VERSIONED) {
      const after = readFileSync(join(dir, file), "utf8");
      const data = JSON.parse(after);
      assert.equal(data.version, "9.8.7-rc.1", file);
      for (const p of data.packages ?? []) assert.equal(p.version, "9.8.7-rc.1", file);
      // Put the old version back: the file must be what it was, byte for byte.
      assert.equal(setVersion(after, pkg.version, file), readFileSync(join(root, file), "utf8"), file);
    }
    const before = VERSIONED.map((f) => readFileSync(join(dir, f), "utf8"));
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already/);
    assert.deepEqual(VERSIONED.map((f) => readFileSync(join(dir, f), "utf8")), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => setVersion('{"name": "x"}', "1.0.0", "x.json"), /no "version" field/);
});

test("the marketplace lists the plugin under its own name, at a folder that holds it", () => {
  const market = json(".claude-plugin/marketplace.json");
  const plugin = json(`${PLUGIN}/.claude-plugin/plugin.json`);
  assert.match(market.name, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  assert.ok(!market.name.includes(".."));
  assert.ok(market.owner?.name, "owner.name is required");
  assert.ok(market.description);
  assert.equal(market.plugins.length, 1);
  const [entry] = market.plugins;
  assert.equal(entry.name, plugin.name);
  assert.match(plugin.name, /^[a-z][a-z0-9-]*$/);
  assert.match(entry.source, /^\.\/[^.]/);
  assert.ok(!entry.source.includes(".."));
  assert.equal(entry.source, `./${PLUGIN}`);
  assert.ok(existsSync(join(root, entry.source, ".claude-plugin/plugin.json")));
  // The version lives in plugin.json only; an entry version that differs is a validator warning.
  assert.equal(entry.version, undefined);
  // The plugin README tells people the install command with these two names.
  assert.ok(read(`${PLUGIN}/README.md`).includes(`/plugin install ${plugin.name}@${market.name}`));
  assert.ok(read(`${PLUGIN}/README.md`).includes(`/plugin marketplace add ${REPO}`));
});

test("plugin.json has the fields Claude Code reads, and user settings it accepts", () => {
  const plugin = json(`${PLUGIN}/.claude-plugin/plugin.json`);
  for (const key of ["name", "version", "description", "author", "license", "repository"]) assert.ok(plugin[key], key);
  assert.ok(plugin.author.name);
  assert.equal(plugin.license, pkg.license);
  // userConfig options are strict objects: an unknown key stops the plugin from loading.
  const allowed = new Set(["type", "title", "description", "required", "default", "options", "multiple", "sensitive", "min", "max"]);
  const config = userConfig();
  assert.deepEqual(Object.keys(config).sort(), ["godot", "project"]);
  for (const [key, option] of Object.entries(config)) {
    assert.match(key, /^[A-Za-z_]\w*$/);
    for (const k of Object.keys(option)) assert.ok(allowed.has(k), `userConfig.${key}.${k} is not a userConfig field`);
    assert.ok(["string", "number", "boolean", "directory", "file"].includes(option.type), key);
    assert.ok(option.title && option.description, key);
    assert.equal(option.required, false, `${key} must stay optional: the tools work without it`);
  }
  assert.equal(config.project.type, "directory");
  assert.equal(config.godot.type, "file");
  assert.equal(readFileSync(join(root, PLUGIN, "LICENSE"), "utf8"), readFileSync(join(root, "LICENSE"), "utf8"));
  const words = read(`${PLUGIN}/README.md`).replace(/```[\s\S]*?```/g, "").split(/\s+/).filter(Boolean);
  assert.ok(words.length >= 40);
});

test("the plugin starts this package's MCP server, with GODOT from the plugin settings", () => {
  const { mcpServers } = json(`${PLUGIN}/.mcp.json`);
  assert.deepEqual(Object.keys(mcpServers), ["gameoptimizer"]);
  const server = mcpServers.gameoptimizer;
  assert.deepEqual({ command: server.command, args: server.args }, SERVER);
  assert.equal(server.env.GODOT, "${user_config.godot}");
  for (const [name, value] of Object.entries(server.env)) {
    const key = /^\$\{user_config\.(\w+)\}$/.exec(value)?.[1];
    assert.ok(key && userConfig()[key], `env ${name}: ${value} is not a declared user setting`);
  }
});

test("the Gemini CLI extension starts the same server and loads GEMINI.md", () => {
  const ext = json("gemini-extension.json");
  assert.equal(ext.name, pkg.name);
  assert.match(ext.name, /^[a-z0-9-]+$/);
  assert.ok(ext.description);
  assert.deepEqual(Object.keys(ext.mcpServers), ["gameoptimizer"]);
  assert.deepEqual(ext.mcpServers.gameoptimizer, SERVER);
  assert.equal(ext.contextFileName, "GEMINI.md");
  assert.ok(read("GEMINI.md").length > 200);
  // Gemini CLI may hand an extension's server only the variables its settings declare.
  for (const s of ext.settings ?? []) {
    assert.ok(s.name && s.description, JSON.stringify(s));
    assert.match(s.envVar, /^[A-Za-z_][A-Za-z0-9_]*$/);
  }
  assert.ok((ext.settings ?? []).some((s) => s.envVar === "GODOT"));
});

test("every skill has a name, a description that says when to use it in English and Dutch, and valid frontmatter", () => {
  assert.deepEqual(readdirSync(join(root, PLUGIN, "skills")).sort(), SKILLS);
  for (const skill of SKILLS) {
    const file = `${PLUGIN}/skills/${skill}/SKILL.md`;
    const fm = frontmatter(read(file), file);
    assert.equal(fm.name, skill, file);
    assert.match(fm.description, /^Use when /, file);
    assert.match(fm.description, /Also in Dutch: "[^"]+"(, "[^"]+"){2,}\.$/, file);
    // Claude Code cuts the listing of a skill at 1536 characters.
    assert.ok(fm.description.length <= 1536, file);
    assert.ok(fm["argument-hint"], file);
    assert.ok(read(file).includes("$ARGUMENTS"), file);
  }
  const fm = frontmatter(read("skills/gameoptimizer/SKILL.md"), "skills/gameoptimizer/SKILL.md");
  assert.equal(fm.name, "gameoptimizer");
  assert.ok(fm.description);
});

test("the subagent and the commands have frontmatter Claude Code reads", () => {
  const supported = new Set(["name", "description", "model", "effort", "maxTurns", "tools", "disallowedTools", "skills", "memory", "background", "color"]);
  const agents = readdirSync(join(root, PLUGIN, "agents"));
  assert.deepEqual(agents, ["game-optimizer.md"]);
  for (const agent of agents) {
    const file = `${PLUGIN}/agents/${agent}`;
    const fm = frontmatter(read(file), file);
    for (const key of Object.keys(fm)) assert.ok(supported.has(key), `${file}: ${key} is ignored in plugin agents`);
    assert.equal(fm.name, basename(agent, ".md"));
    assert.ok(fm.description.length >= 80, file);
    assert.equal(fm.model, "inherit");
  }
  const server = Object.keys(json(`${PLUGIN}/.mcp.json`).mcpServers)[0];
  for (const command of readdirSync(join(root, PLUGIN, "commands"))) {
    const file = `${PLUGIN}/commands/${command}`;
    const fm = frontmatter(read(file), file);
    assert.ok(fm.description && fm["argument-hint"], file);
    assert.ok(read(file).includes("$ARGUMENTS"), file);
    // A skill and a command of the same name: the skill wins and the command never runs.
    assert.ok(!SKILLS.includes(basename(command, ".md")), `${file} has the name of a skill`);
    for (const tool of (fm["allowed-tools"] ?? "").split(/[\s,]+/).filter((t) => t.startsWith("mcp__"))) {
      assert.match(tool, new RegExp(`^mcp__plugin_gameoptimizer_${server}__optimizer_[a-z_]+$`), file);
    }
  }
});

test("user settings named in skills, agents and commands are declared", () => {
  for (const file of walk(PLUGIN).filter((f) => f.endsWith(".md"))) {
    for (const [, key] of read(file).matchAll(/\$\{user_config\.(\w+)\}/g)) assert.ok(userConfig()[key], `${file}: user_config.${key}`);
  }
});

test("the plugin, the skills, GEMINI.md and llms.txt name only tools the server has", async () => {
  const { TOOLS } = await import("../src/tools.mjs");
  const names = new Set(TOOLS.map((t) => t.name));
  const missing = agentDocs().flatMap((file) => toolMentions(read(file)).filter((n) => !names.has(n)).map((n) => `${file}: ${n}`));
  assert.deepEqual(missing, [], `tools named but not in TOOLS (src/tools.mjs): ${missing.join("; ")}`);
});

test("calls written as optimizer_x {input, ...} use inputs the tool has, and real fixes and explain topics", async () => {
  const { TOOLS, toolByName, FIXES } = await import("../src/tools.mjs");
  const commands = new Map(TOOLS.map((t) => [t.cli?.command ?? t.name.replace(/^optimizer_/, ""), t]));
  const bad = [];
  for (const file of agentDocs()) {
    const text = read(file);
    for (const { tool, keys } of callMentions(text)) {
      const def = toolByName.get(tool);
      if (!def) continue; // reported by the test above
      for (const key of keys) if (!(key in (def.inputSchema.properties ?? {}))) bad.push(`${file}: ${tool} has no input "${key}"`);
    }
    for (const [, fix] of text.matchAll(/(?<![A-Za-z_])"?fix"?: "([a-z_]+)"/g)) if (!FIXES[fix]) bad.push(`${file}: no fix "${fix}"`);
    for (const [, topic] of text.matchAll(/topic: "([^"<]+)"/g)) {
      if (toolByName.get("optimizer_explain").handler({ topic }).found === false) bad.push(`${file}: no explain topic "${topic}"`);
    }
    // Command lines: `npx -y github:owner/repo <command> ... --option`.
    for (const m of text.matchAll(new RegExp(`npx -y github:${REPO} ([a-z-]+)([^\\n\`]*)`, "g"))) {
      if (m[1] === "mcp" || m[1] === "tools") continue;
      const def = commands.get(m[1]);
      if (!def) {
        bad.push(`${file}: no command "${m[1]}"`);
        continue;
      }
      for (const [, opt] of m[2].matchAll(/--([a-z][a-z-]*)/g)) {
        const name = opt.replace(/-/g, "_").replace(/^no_/, "");
        if (opt !== "json" && opt !== "project" && !(name in (def.inputSchema.properties ?? {}))) bad.push(`${file}: ${m[1]} has no option --${opt}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("every gameoptimizer.json shown to agents is one optimizer_check accepts", async () => {
  const { checkConfig } = await import("../src/config.mjs");
  let shown = 0;
  for (const file of agentDocs()) {
    for (const [, body] of read(file).matchAll(/```json\n([\s\S]*?)```/g)) {
      const data = JSON.parse(body);
      if (!["budgets", "ignore", "target"].some((k) => k in data)) continue;
      assert.doesNotThrow(() => checkConfig(data, file), file);
      shown++;
    }
  }
  assert.ok(shown >= 1, "the ci skill shows a gameoptimizer.json");
});

test("the plugin's optimize skill covers every tool and fix of skills/gameoptimizer", async () => {
  const { FIXES } = await import("../src/tools.mjs");
  const plugin = read(`${PLUGIN}/skills/optimize/SKILL.md`);
  const core = read("skills/gameoptimizer/SKILL.md");
  const fixes = (text) => new Set(Object.keys(FIXES).filter((f) => text.includes(`\`${f}\``) || new RegExp(`(?<![A-Za-z_])"?fix"?: "${f}"`).test(text)));
  for (const tool of toolMentions(core)) assert.ok(toolMentions(plugin).includes(tool), `optimize skill does not name ${tool}`);
  for (const fix of fixes(core)) assert.ok(fixes(plugin).has(fix), `optimize skill does not name the ${fix} fix`);
});

// One-click installs. The direct links (cursor://, vscode:) work on a web page; GitHub drops them from a README, so
// the README uses the https forms that redirect to them. Both must carry exactly the server config.

/** Every install link in a text, decoded to {client, name, config}. */
function installLinks(text) {
  const t = text.replaceAll("&amp;", "&");
  const out = [];
  const cursor = (name, config) => out.push({ client: "cursor", name: decodeURIComponent(name), config: JSON.parse(Buffer.from(decodeURIComponent(config), "base64").toString("utf8")) });
  for (const m of t.matchAll(/cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=([^&"'\s)<]+)&config=([A-Za-z0-9+/=%]+)/g)) cursor(m[1], m[2]);
  for (const m of t.matchAll(/https:\/\/cursor\.com\/(?:[a-z-]+\/)?install-mcp\?name=([^&"'\s)<]+)&config=([A-Za-z0-9+/=%]+)/g)) cursor(m[1], m[2]);
  const vscode = (link) => {
    const m = /^(vscode(?:-insiders)?):mcp\/install\?(.+)$/.exec(link);
    assert.ok(m, `not a VS Code install link: ${link}`);
    const config = JSON.parse(decodeURIComponent(m[2]));
    out.push({ client: m[1], name: config.name, config });
  };
  for (const m of t.matchAll(/(?<![\w%])(vscode(?:-insiders)?:mcp\/install\?[^"'\s)<]+)/g)) vscode(m[1]);
  for (const m of t.matchAll(/https:\/\/insiders\.vscode\.dev\/redirect\?url=([^"'\s)&<]+)/g)) vscode(decodeURIComponent(m[1]));
  return out;
}

function assertServerLink({ client, name, config }) {
  assert.equal(name, "gameoptimizer", client);
  if (client === "cursor") assert.deepEqual(config, SERVER);
  else assert.deepEqual(config, { name: "gameoptimizer", type: "stdio", ...SERVER });
}

test("the one-click links for the README decode to the server config", () => {
  // The links handed to the README and the website; recompute them here when the server command changes.
  const links = installLinks([
    "cursor://anysphere.cursor-deeplink/mcp/install?name=gameoptimizer&amp;config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImdpdGh1YjpsYWFpZWxpY2h0ZXIvZ29kb3R3cmlnaHQtZ2FtZW9wdGltaXplciIsIm1jcCJdfQ==",
    "https://cursor.com/en/install-mcp?name=gameoptimizer&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImdpdGh1YjpsYWFpZWxpY2h0ZXIvZ29kb3R3cmlnaHQtZ2FtZW9wdGltaXplciIsIm1jcCJdfQ%3D%3D",
    '"vscode:mcp/install?%7B%22name%22%3A%22gameoptimizer%22%2C%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22github%3Alaaielichter%2Fgodotwright-gameoptimizer%22%2C%22mcp%22%5D%7D"',
    '"vscode-insiders:mcp/install?%7B%22name%22%3A%22gameoptimizer%22%2C%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22github%3Alaaielichter%2Fgodotwright-gameoptimizer%22%2C%22mcp%22%5D%7D"',
    "https://insiders.vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522gameoptimizer%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522github%253Alaaielichter%252Fgodotwright-gameoptimizer%2522%252C%2522mcp%2522%255D%257D",
    "https://insiders.vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522gameoptimizer%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522github%253Alaaielichter%252Fgodotwright-gameoptimizer%2522%252C%2522mcp%2522%255D%257D",
  ].join("\n"));
  assert.deepEqual(links.map((l) => l.client), ["cursor", "cursor", "vscode", "vscode-insiders", "vscode", "vscode-insiders"]);
  links.forEach(assertServerLink);
  // And a link with another command is caught.
  const wrong = installLinks(`cursor://anysphere.cursor-deeplink/mcp/install?name=gameoptimizer&config=${Buffer.from(JSON.stringify({ command: "npx", args: ["-y", "gameoptimizer", "mcp"] })).toString("base64")}`);
  assert.throws(() => assertServerLink(wrong[0]));
});

test("every one-click link in the README, the website and the plugin installs this server", () => {
  const files = ["README.md", `${PLUGIN}/README.md`, ...walk("docs").filter((f) => f.endsWith(".html"))];
  for (const file of files) for (const link of installLinks(read(file))) assertServerLink(link);
});
