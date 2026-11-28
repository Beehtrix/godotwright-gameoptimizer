// MCP server over stdio (JSON-RPC 2.0, newline-delimited). No dependencies: any MCP client can start it with
// `npx -y github:laaielichter/godotwright-gameoptimizer mcp`.
import { createInterface } from "node:readline";
import { TOOLS, toolByName, validateArgs, applyDefaults } from "./tools.mjs";
import { OptimizerError } from "./project.mjs";
import { VERSION } from "./version.mjs";
import { RESOURCES, RESOURCE_TEMPLATES, readResource, PROMPTS, getPrompt, complete, InvalidParams } from "./mcp-extras.mjs";

const INSTRUCTIONS = `Performance optimizer for Godot 4 games. Loop: optimizer_audit (findings and a plan, no Godot needed) -> optimizer_bench label "baseline" -> one optimizer_fix at a time in the plan's order -> optimizer_bench with a new label -> optimizer_compare. Keep a fix when the verdict is an improvement with the picture unchanged; optimizer_undo it when it is a regression. optimizer_explain says why a finding costs performance. Every fix is journaled and reversible; dry_run shows what would change.`;

// Protocol versions this server speaks, newest first. initialize answers with the client's version when it is one of
// these, else with the newest (MCP lifecycle, version negotiation). 2025-03-26 is not one: it requires receiving
// JSON-RPC batches, which 2025-06-18 removed and this server answers with one Invalid Request error.
export const PROTOCOL_VERSIONS = ["2025-06-18", "2024-11-05"];

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const errorReply = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

/**
 * One incoming JSON-RPC message to its answer, or null when none is due. A notification (no id) is never answered
 * and runs nothing; a response from the client is not answered either. A batch array, a value that is not an object,
 * a request without a string method and an id that is not a string or a number get -32600 Invalid Request.
 */
export async function handle(msg) {
  if (!isObject(msg)) {
    return errorReply(null, -32600, Array.isArray(msg) ? "Invalid Request: JSON-RPC batches are not supported (MCP 2025-06-18 removed them); send one message per line." : "Invalid Request: a message must be a JSON object.");
  }
  const hasId = Object.hasOwn(msg, "id");
  const { id, method } = msg;
  const goodId = typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  if (method === undefined && hasId && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))) return null; // a response: this server sends no requests
  if (typeof method !== "string") return errorReply(goodId ? id : null, -32600, "Invalid Request: no method.");
  if (!hasId) return null; // a notification: notifications/initialized and notifications/cancelled need nothing here
  if (!goodId) return errorReply(null, -32600, `Invalid Request: the id must be a string or a number, got ${JSON.stringify(id)}.`);
  const fail = (code, message, data) => errorReply(id, code, message, data);
  try {
    return await route(msg, fail);
  } catch (e) {
    // Resources, prompts and completions throw InvalidParams for a bad request; anything else is our bug. Either
    // way the client gets an answer, and the server keeps running.
    return e instanceof InvalidParams ? fail(-32602, e.message, e.data) : fail(-32603, `Internal error: ${e?.message ?? e}`);
  }
}

async function route({ id, method, params }, fail) {
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      return reply({ protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0], capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false }, completions: {} }, serverInfo: { name: "godotwright-gameoptimizer", title: "Godotwright Game Optimizer", version: VERSION }, instructions: INSTRUCTIONS });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, ...(annotations ? { annotations } : {}) })) });
    case "tools/call": {
      const tool = toolByName.get(params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${params?.name}`);
      try {
        const given = params.arguments ?? {};
        if (!isObject(given)) throw new OptimizerError(`The arguments of ${tool.name} must be an object, got ${JSON.stringify(given)}.`);
        const args = validateArgs(tool, given);
        for (const req of tool.inputSchema.required ?? []) if (args[req] === undefined) throw new OptimizerError(`Missing required input "${req}".`);
        const result = await tool.handler(applyDefaults(tool, args));
        return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 1) }], structuredContent: result });
      } catch (e) {
        const message = e instanceof OptimizerError ? `${e.message}${e.hint ? `\n${e.hint}` : ""}` : `Internal error: ${e?.stack ?? e}`;
        return reply({ content: [{ type: "text", text: message }], isError: true });
      }
    }
    case "resources/list":
      return reply({ resources: RESOURCES.map(({ uri, name, title, description, mimeType }) => ({ uri, name, ...(title ? { title } : {}), ...(description ? { description } : {}), mimeType: mimeType ?? "text/markdown" })) });
    case "resources/templates/list":
      return reply({ resourceTemplates: RESOURCE_TEMPLATES });
    case "resources/read": {
      const uri = params?.uri;
      if (typeof uri !== "string" || !uri) return fail(-32602, "resources/read needs params.uri.");
      const r = readResource(uri);
      if (!r) return fail(-32002, `Resource not found: ${uri}`, { uri });
      return reply({ contents: [{ uri, mimeType: r.mimeType ?? "text/markdown", text: r.text }] });
    }
    case "prompts/list":
      return reply({ prompts: PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(args ? { arguments: args } : {}) })) });
    case "prompts/get": {
      const p = getPrompt(params?.name, params?.arguments ?? {});
      if (!p) return fail(-32602, `Unknown prompt: ${params?.name}`, { prompts: PROMPTS.map((x) => x.name) });
      return reply(p);
    }
    case "completion/complete":
      return reply({ completion: complete(params?.ref, params?.argument) });
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

export function serve(input = process.stdin, output = process.stdout) {
  return new Promise((done) => {
    const rl = createInterface({ input, crlfDelay: Infinity });
    let pending = 0;
    let closed = false;
    const finish = () => closed && pending === 0 && done();
    rl.on("line", async (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
        return;
      }
      pending++;
      try {
        const res = await handle(msg);
        if (res) output.write(JSON.stringify(res) + "\n");
      } catch (e) {
        // A reply that cannot be written (a result JSON cannot hold): the request still gets an answer, and no
        // throw leaves this listener, so one bad message never ends the server.
        const id = isObject(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null;
        try {
          if (id !== null) output.write(JSON.stringify(errorReply(id, -32603, `Internal error: ${e?.message ?? e}`)) + "\n");
        } catch {
          /* the output is gone */
        }
      } finally {
        pending--;
        finish();
      }
    });
    rl.on("close", () => {
      closed = true;
      finish();
    });
  });
}
