import { createInterface } from "node:readline";

import { effectiveApiBase, readCredential, INSTALL_HINT } from "./credential.ts";
import { pathsFor } from "./credential.ts";
import { runDoctor } from "./doctor.ts";
import { fetchUsage, formatPercent, formatUsage, type GatewayConfig, type Usage, type UsageWindow } from "./gateway.ts";
import { VERSION } from "./version.ts";

type Table = Record<string, unknown>;

// MCP App widget for tokenplan_usage: Desktop renders the HTML resource in
// the chat where the tool was called. Text content stays as the fallback.
const USAGE_WIDGET_URI = "ui://tokenplan/usage";

const TOOLS = [
  {
    name: "tokenplan_usage",
    description:
      "Show Tokenplan subscription usage: plan, period end, weekly usage as a percent of the monthly limit (weekly cap), and monthly usage with reset dates.",
    inputSchema: { type: "object", properties: {} },
    _meta: {
      "ui/resourceUri": USAGE_WIDGET_URI,
      "openai/outputTemplate": USAGE_WIDGET_URI,
      ui: { resourceUri: USAGE_WIDGET_URI },
      "openai/ui": { preferredModelDisplayMode: "inline", resourceUri: USAGE_WIDGET_URI },
    },
  },
  {
    name: "tokenplan_doctor",
    description:
      "Check the Tokenplan Codex plugin setup: stored credential, key validation against GET /models, and the tokenplan profile.",
    inputSchema: { type: "object", properties: {} },
  },
];

const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const clampPercent = (value: number | undefined) =>
  value === undefined ? 0 : Math.min(100, Math.max(0, value));

function usageWindowRow(label: string, w: UsageWindow): string {
  const used = clampPercent(w.usedPercent);
  const cap = w.limitPercent;
  const capLine = cap !== undefined && cap < 100
    ? `<span class="cap" style="left:${cap}%" title="потолок ${formatPercent(cap)}%"></span>`
    : "";
  const reset = w.resetsAt ? ` · сброс ${escapeHtml(w.resetsAt.slice(0, 10))}` : "";
  const capText = cap !== undefined ? ` (потолок ${formatPercent(cap)}%)` : "";
  return `<div class="row"><div class="rowhead"><span>${label}</span><span class="pct">${formatPercent(w.usedPercent)}%${capText}</span></div>` +
    `<div class="track"><div class="fill" style="width:${used}%"></div>${capLine}</div>` +
    `<div class="reset">месячного лимита${reset}</div></div>`;
}

export function buildUsageWidgetHtml(usage: Usage): string {
  const plan = usage.plan ? `План: ${escapeHtml(usage.plan)}` : "Tokenplan";
  const period = usage.periodEnd ? `<div class="foot">Период подписки до ${escapeHtml(usage.periodEnd.slice(0, 10))}</div>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>` +
    `body{margin:0;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;background:#171717;color:#e5e5e5}` +
    `.card{background:#1f1f1f;border:1px solid #333;border-radius:12px;padding:14px 16px;max-width:480px}` +
    `.head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:10px}` +
    `.title{font-size:15px;font-weight:600}.plan{font-size:12px;color:#a3a3a3}` +
    `.row{margin:10px 0}.rowhead{display:flex;justify-content:space-between;font-size:13px;margin-bottom:5px}` +
    `.pct{color:#d4d4d4}.track{position:relative;height:10px;background:#2e2e2e;border-radius:5px;overflow:hidden}` +
    `.fill{height:100%;background:#4ade80;border-radius:5px}` +
    `.cap{position:absolute;top:0;bottom:0;width:2px;background:#facc15}` +
    `.reset{font-size:11px;color:#8a8a8a;margin-top:4px}.foot{font-size:11px;color:#8a8a8a;margin-top:10px}` +
    `</style></head><body><div class="card">` +
    `<div class="head"><span class="title">Tokenplan usage</span><span class="plan">${plan}</span></div>` +
    usageWindowRow("Неделя", usage.weekly) +
    usageWindowRow("Месяц", usage.monthly) +
    period +
    `</div></body></html>`;
}

async function fetchCurrentUsage(options: McpOptions): Promise<Usage> {
  const p = pathsFor(options.codexHome);
  const credential = await readCredential(p.credential);
  if (!credential) throw new Error(`No stored Tokenplan credential; ${INSTALL_HINT}.`);
  return fetchUsage(effectiveApiBase(credential, options.config.apiBase), credential.api_key);
}

export interface McpOptions {
  codexHome: string;
  config: GatewayConfig;
}

async function callTool(name: string, options: McpOptions): Promise<{ text: string; isError: boolean }> {
  const p = pathsFor(options.codexHome);
  if (name === "tokenplan_usage") {
    try {
      const usage = await fetchCurrentUsage(options);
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
          capabilities: { tools: {}, resources: {} },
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
      } else if (method === "resources/list") {
        reply({
          resources: [{
            uri: USAGE_WIDGET_URI,
            name: "Tokenplan usage",
            description: "Visual Tokenplan usage scale (weekly and monthly windows).",
            mimeType: "text/html",
          }],
        });
      } else if (method === "resources/read") {
        const uri = typeof params.uri === "string" ? params.uri : "";
        if (uri !== USAGE_WIDGET_URI) {
          replyError(-32002, `resource not found: ${uri}`);
        } else {
          const usage = await fetchCurrentUsage(options);
          reply({ contents: [{ uri, mimeType: "text/html", text: buildUsageWidgetHtml(usage) }] });
        }
      } else if (id !== undefined) {
        replyError(-32601, `method not found: ${method}`);
      }
    } catch (error) {
      if (id !== undefined) replyError(-32603, (error as Error).message);
    }
  }
}
