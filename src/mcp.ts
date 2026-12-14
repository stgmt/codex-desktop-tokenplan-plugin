import { createInterface } from "node:readline";

import { effectiveApiBase, readCredential, INSTALL_HINT } from "./credential.ts";
import { pathsFor } from "./credential.ts";
import { runDoctor } from "./doctor.ts";
import { fetchUsage, formatUsage, type GatewayConfig } from "./gateway.ts";
import { VERSION } from "./version.ts";

type Table = Record<string, unknown>;

const TOOLS = [
  {
    name: "tokenplan_usage",
    description:
      "Show Tokenplan subscription usage: plan, period end, weekly usage as a percent of the monthly limit (weekly cap), and monthly usage with reset dates.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tokenplan_doctor",
    description:
      "Check the Tokenplan Codex plugin setup: stored credential, key validation against GET /models, the tokenplan profile, and SessionStart hook trust state.",
    inputSchema: { type: "object", properties: {} },
  },
];

export interface McpOptions {
  codexHome: string;
  config: GatewayConfig;
}

async function callTool(name: string, options: McpOptions): Promise<{ text: string; isError: boolean }> {
  const p = pathsFor(options.codexHome);
  if (name === "tokenplan_usage") {
    const credential = await readCredential(p.credential);
    if (!credential) return { text: `No stored Tokenplan credential; ${INSTALL_HINT}.`, isError: true };
    try {
      const usage = await fetchUsage(effectiveApiBase(credential, options.config.apiBase), credential.api_key);
      return { text: formatUsage(usage), isError: false };
    } catch (error) {
      return { text: (error as Error).message, isError: true };
    }
  }
  if (name === "tokenplan_doctor") {
    const result = await runDoctor(options.codexHome, options.config);
    return { text: result.lines.join("\n"), isError: !result.ok };
  }
  return { text: `unknown tool: ${name}`, isError: true };
}

// Minimal stdio MCP server: newline-delimited JSON-RPC 2.0 on stdin/stdout.
export async function runMcp(options: McpOptions): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (message: Table) => process.stdout.write(`${JSON.stringify(message)}\n`);
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: Table;
    try {
      msg = JSON.parse(trimmed) as Table;
    } catch {
      continue;
    }
    const method = typeof msg.method === "string" ? msg.method : "";
    const id = msg.id as number | string | undefined;
    const params = msg.params !== null && typeof msg.params === "object" ? (msg.params as Table) : {};
    if (method.startsWith("notifications/")) continue;
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
    const replyError = (code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });
    try {
      if (method === "initialize") {
        reply({
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "tokenplan", version: VERSION },
        });
      } else if (method === "ping") {
        reply({});
      } else if (method === "tools/list") {
        reply({ tools: TOOLS });
      } else if (method === "tools/call") {
        const name = typeof params.name === "string" ? params.name : "";
        const { text, isError } = await callTool(name, options);
        reply({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
      } else if (id !== undefined) {
        replyError(-32601, `method not found: ${method}`);
      }
    } catch (error) {
      if (id !== undefined) replyError(-32603, (error as Error).message);
    }
  }
}
