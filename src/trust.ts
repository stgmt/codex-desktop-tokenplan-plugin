import { spawn } from "node:child_process";

import { isRefreshHook } from "./profile.ts";
import { table, type Table } from "./table.ts";

export interface TrustResult {
  trusted: boolean;
  reason?: string;
}

function findOurHook(value: unknown): Table | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findOurHook(item);
      if (found) return found;
    }
    return null;
  }
  const obj = table(value);
  const command = String(obj.command ?? obj.preview ?? "");
  const key = String(obj.key ?? obj.hookKey ?? obj.stateKey ?? obj.id ?? "");
  if (isRefreshHook(obj) || (command.includes("tokenplan") && command.includes("refresh"))) return obj;
  if (key.includes("tokenplan.config.toml")) return obj;
  for (const nested of Object.values(obj)) {
    const found = findOurHook(nested);
    if (found) return found;
  }
  return null;
}

function hookKeyAndHash(hook: Table): { key: string; hash: string } | null {
  const key =
    hook.key ?? hook.hookKey ?? hook.stateKey ?? hook.id ?? hook.identity;
  const hash =
    hook.trustedHash ?? hook.hash ?? hook.currentHash ?? hook.computedHash ?? hook.trusted_hash;
  if (typeof key === "string" && key !== "" && typeof hash === "string" && hash !== "") {
    return { key, hash };
  }
  return null;
}

// Best-effort programmatic hook trust via `codex app-server` stdio JSON-RPC:
// initialize -> notifications/initialized -> hooks/list -> config/value/write.
// Any failure is reported to the caller, which prints the manual instruction.
export function tryTrustHook(cwd: string, timeoutMs = 10_000, codexHome?: string): Promise<TrustResult> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      // Переопределение команды доступно для нестандартных установок codex и тестов.
      const command = process.env.TOKENPLAN_CODEX_COMMAND || "codex";
      let args = ["app-server"];
      try {
        const parsed = JSON.parse(process.env.TOKENPLAN_CODEX_ARGS ?? "") as unknown;
        if (Array.isArray(parsed) && parsed.every((a) => typeof a === "string")) args = parsed as string[];
      } catch {
        // остаётся дефолт app-server
      }
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...(codexHome ? { CODEX_HOME: codexHome } : {}) },
      });
    } catch (error) {
      resolve({ trusted: false, reason: (error as Error).message });
      return;
    }
    const finish = (result: TrustResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // already gone
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ trusted: false, reason: "timed out after 10s" }), timeoutMs);
    timer.unref?.();

    let buffer = "";
    const send = (message: Table) => child.stdin?.write(`${JSON.stringify(message)}\n`);

    child.on("error", (error) => finish({ trusted: false, reason: error.message }));
    child.on("exit", () => finish({ trusted: false, reason: "codex app-server exited early" }));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        let msg: Table;
        try {
          msg = JSON.parse(line) as Table;
        } catch {
          continue;
        }
        handle(msg).catch((error) => finish({ trusted: false, reason: (error as Error).message }));
      }
    });

    let stage = 0;
    async function handle(msg: Table): Promise<void> {
      if (msg.error) throw new Error(typeof msg.error === "object" ? JSON.stringify(msg.error) : String(msg.error));
      if (stage === 0 && msg.id === 1) {
        stage = 1;
        send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
        send({ jsonrpc: "2.0", id: 2, method: "hooks/list", params: { cwd } });
        return;
      }
      if (stage === 1 && msg.id === 2) {
        stage = 2;
        const hook = findOurHook(msg.result);
        if (!hook) throw new Error("our SessionStart hook was not returned by hooks/list");
        const found = hookKeyAndHash(hook);
        if (!found) throw new Error("hooks/list returned no trust key/hash for our hook");
        send({
          jsonrpc: "2.0",
          id: 3,
          method: "config/value/write",
          params: {
            // The key is a file path with dots; it must stay one quoted segment.
            keyPath: `hooks.state."${found.key.replace(/\\/g, "\\\\")}"`,
            value: { trusted_hash: found.hash },
            mergeStrategy: "replace",
          },
        });
        return;
      }
      if (stage === 2 && msg.id === 3) {
        finish({ trusted: true });
      }
    }

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "tokenplan-codex", version: "1.0.0" }, capabilities: {} },
    });
  });
}
