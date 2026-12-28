import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

// РИСК: все ответы стенда, включая поставщика и расход, имитируются на loopback.
// Исполняем сам сценарий и поставляемый CLI, без реального аккаунта и оплаты.
test("stand approves the device privately and checks the exact plan returned by CLI usage --json", async t => {
  const script = fileURLToPath(new URL("../scripts/e2e-stand.mjs", import.meta.url));
  const proxy = "http://192.0.2.1:8081";
  const plan = "E2E Codex Plan";
  const events: string[] = [];
  let origin = "";
  let wrongPlan = false;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw && JSON.parse(raw);
    const url = new URL(req.url!, origin);
    const json = (data: unknown, status = 200) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    const ok = (data: unknown = {}) => json({ success: true, data });
    switch (url.pathname) {
      case "/api/owner/proxies": return ok([{ id: 21, url: proxy, alive: true, assigned_object: "codex-e2e" }]);
      case "/api/owner/proxies/21/probe": return ok({ probe: { ok: true } });
      case "/api/owner/pool-objects": return ok([]);
      case "/api/owner/pool-objects/codex-e2e": return ok({
        enabled: true, has_key: true, go_profile: true, proxy_ids: [21], pool: { model: "deepseek-flash" },
        base_url: "https://opencode.ai/zen/go",
        provider_usage: { windows: ["5h", "week", "month"].map(name => ({ name, percent: 5, freshness: "fresh" })) },
      });
      case "/api/option/":
      case "/api/user/":
      case "/api/subscription/admin/users/37/subscriptions": return ok();
      case "/api/user/search": return ok([{ id: 37, username: url.searchParams.get("keyword") }]);
      case "/api/subscription/admin/plans": return ok([{ id: 1, title: plan }]);
      case "/api/user/login": return ok({ access_token: "private-user" });
      case "/api/client/device/start":
        events.push("start");
        return json({
          device_code: "private-device", user_code: "LOCAL-42", verification_url: origin + "/device?user_code=LOCAL-42",
          interval: 1, expires_in: 3,
        });
      case "/api/client/device/approve":
        if (req.headers.authorization !== "Bearer private-user") return json({}, 403);
        if (!Number.isInteger(body.user_id) || body.user_id <= 0 || body.user_code !== "LOCAL-42") return json({ error: "invalid_request" }, 400);
        if (body.user_id !== 37) return json({ error: "account_changed" }, 409);
        events.push("approve");
        return json({ approved: true });
      case "/api/client/device/token":
        if (!events.includes("approve") || body.device_code !== "private-device") return json({ error: "access_denied" }, 403);
        events.push("token");
        return json({ api_key: "private-key", token_id: 17 });
    }
    if (req.headers.authorization !== "Bearer private-key") return json({}, 401);
    switch (url.pathname) {
      case "/v1/models":
        events.push("install");
        return json({ data: [{ id: "deepseek-flash" }] });
      case "/v1/responses":
        events.push("response");
        return json({ object: "response" });
      case "/api/client/usage": {
        const cli = req.headers["user-agent"]?.startsWith("codex-desktop-tokenplan-plugin/");
        events.push(cli ? "cli" : "usage");
        return json({ account: { plan: wrongPlan && cli ? plan + " plus" : plan }, monthly: { used_percent: events.includes("response") ? 1 : 0 } });
      }
      case "/api/client/devices/17":
        if (req.method !== "DELETE") return json({}, 405);
        events.push("cleanup");
        return json({ revoked: true });
      default: return json({}, 404);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  for (wrongPlan of [false, true]) {
    events.length = 0;
    const result = await new Promise<{ code: number | string; output: string }>(resolve => {
      execFile(process.execPath, [script], {
        timeout: 20000, windowsHide: true, env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TOKENPLAN_STAND_URL: origin,
          TOKENPLAN_OWNER_SESSION: "private-owner", TOKENPLAN_PROXY_URL: proxy, OPENCODE_GO_API_KEY: "private-provider",
          TOKENPLAN_GO_SCOPE: "loopback", TOKENPLAN_GO_PRICE_USD: "10",
        },
      }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? "failed" : 0, output: stdout + stderr }));
    });
    assert.doesNotMatch(result.output, /private-|LOCAL-42|user_code=/);
    assert.equal(result.code, wrongPlan ? 1 : 0, result.output);
    assert.deepEqual(events, ["start", "approve", "token", "install", "usage", "response", "usage", "cli", "cleanup"]);
  }
});
