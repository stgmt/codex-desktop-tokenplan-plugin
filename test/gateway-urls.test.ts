import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { deviceStart, fetchUsage, pollDeviceToken, revokeDevice } from "../src/gateway.ts";

interface Recorded {
  url: string;
  method: string;
  body?: string | undefined;
  headers: Record<string, string>;
}

const calls: Recorded[] = [];
const originalFetch = globalThis.fetch;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Подменяем fetch: тест фиксирует адреса универсального API, а не сеть.
function stubFetch(handlers: Array<(call: Recorded) => Response | undefined>): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const headers: Record<string, string> = {};
    const raw = init?.headers as Record<string, string> | undefined;
    if (raw) for (const [key, value] of Object.entries(raw)) headers[key.toLowerCase()] = value;
    const call: Recorded = { url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined, headers };
    calls.push(call);
    for (const handler of handlers) {
      const response = handler(call);
      if (response) return response;
    }
    return jsonResponse(404, { error: "not_found" });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  calls.length = 0;
});

test("device start posts to the universal /api/client route", async () => {
  stubFetch([(call) => (call.url.endsWith("/api/client/device/start")
    ? jsonResponse(200, { device_code: "dc-1", user_code: "U1", verification_url: "https://gw.example/device?user_code=U1", expires_in: 600, interval: 1 })
    : undefined)]);
  const start = await deviceStart("https://gw.example");
  assert.equal(start.deviceCode, "dc-1");
  assert.equal(start.verificationUrl, "https://gw.example/device?user_code=U1");
  assert.equal(start.interval, 1);
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.url, "https://gw.example/api/client/device/start");
});

test("device start rejects unrelated approval URLs without disclosing either code", async () => {
  const api = "https://gw.example";
  for (const url of ["http://localhost:3000/device", "file:///device", "javascript:alert(1)",
    "https://user:pass@gw.example/device", "https://gw.example:444/device", "https://gw.example.invalid/device",
    `${api}/redirect`, `${api}/device?user_code=OTHER`, "malformed"]) {
    stubFetch([() => jsonResponse(200, {device_code:"DEVICESECRET", user_code:"USERSECRET", verification_url:`${url}?user_code=USERSECRET`})]);
    await assert.rejects(deviceStart(api), (e: Error) => {
      assert.match(e.message, /адрес подтверждения/);
      assert.doesNotMatch(e.message, /SECRET|pass/);
      return true;
    });
  }
});

test("device start refuses remote plaintext before sending a request", async () => {
  stubFetch([]);
  await assert.rejects(deviceStart("http://gw.example"), /HTTPS/);
  assert.equal(calls.length, 0);
});

test("device token poll posts the code to the universal /api/client route", async () => {
  stubFetch([(call) => (call.url.endsWith("/api/client/device/token")
    ? jsonResponse(200, { api_key: "key-1", token_id: 7, device_label: "pc" })
    : undefined)]);
  const token = await pollDeviceToken("https://gw.example", {
    deviceCode: "dc-1",
    userCode: "U1",
    verificationUrl: "https://gw/device?user_code=U1",
    expiresIn: 30,
    interval: 1,
  });
  assert.equal(token.apiKey, "key-1");
  assert.equal(token.tokenId, "7", "numeric token_id is normalized");
  assert.equal(calls[0]!.url, "https://gw.example/api/client/device/token");
  assert.deepEqual(JSON.parse(calls[0]!.body ?? "{}"), { device_code: "dc-1" });
});

test("device revoke deletes the universal /api/client devices path with the bearer key", async () => {
  stubFetch([(call) => (call.url.endsWith("/api/client/devices/7") ? jsonResponse(200, { revoked: true }) : undefined)]);
  await revokeDevice("https://gw.example", "key-1", "7");
  assert.equal(calls[0]!.method, "DELETE");
  assert.equal(calls[0]!.url, "https://gw.example/api/client/devices/7");
  assert.equal(calls[0]!.headers.authorization, "Bearer key-1");
});

test("usage reads the universal /api/client path and labels its failure", async () => {
  stubFetch([(call) => (call.url.endsWith("/api/client/usage")
    ? jsonResponse(200, {
      account: { plan: "Pro", period_end: "2027-01-01T00:00:00Z" },
      weekly: { used_percent: 20, limit_percent: 50, resets_at: "2026-12-21T00:00:00Z" },
      monthly: { used_percent: 40, limit_percent: 100, resets_at: "2027-01-01T00:00:00Z" },
    })
    : undefined)]);
  const usage = await fetchUsage("https://gw.example", "key-1");
  assert.equal(usage.plan, "Pro");
  assert.equal(calls[0]!.url, "https://gw.example/api/client/usage");

  stubFetch([(call) => (call.url.endsWith("/api/client/usage") ? jsonResponse(500, { error: "server_error" }) : undefined)]);
  await assert.rejects(fetchUsage("https://gw.example", "key-1"), /GET \/api\/client\/usage failed/);
});

test("no gateway call targets a legacy /api/omp path", async () => {
  stubFetch([() => jsonResponse(200, { device_code: "dc-2", user_code: "U2", verification_url: "https://gw.example/device?user_code=U2", expires_in: 10, interval: 1 })]);
  await deviceStart("https://gw.example");
  assert.ok(calls.length > 0);
  for (const call of calls) assert.doesNotMatch(call.url, /\/api\/omp\//);
});

const tokenDenied = { error: { type: "new_api_error", message: "Invalid token", code: "" } };

test("only uninstall can confirm an inactive credential on the same origin", async () => {
  stubFetch([() => jsonResponse(401, tokenDenied)]);
  await assert.rejects(revokeDevice("https://gw.example", "device-secret", "8"), /401/);
  assert.equal(calls.length, 1, "rollback must remain strict");
  assert.equal(await revokeDevice("https://gw.example/", "device-secret", "8", { confirmInactive: true }), "inactive");
  assert.deepEqual(calls.slice(1).map(c => [c.method, c.url, c.headers.authorization]), [
    ["DELETE", "https://gw.example/api/client/devices/8", "Bearer device-secret"],
    ["GET", "https://gw.example/api/client/usage", "Bearer device-secret"],
  ]);
});

test("ambiguous denials, temporary failures and active credentials do not allow cleanup", async () => {
  for (const [first, second] of [
    [401, 200], [401, 403], [401, 404], [401, 429], [401, 503], [401, 0],
    [403, 401], [404, 401], [429, 401], [500, 401], [302, 401], [0, 401],
  ] as const) {
    calls.length = 0;
    stubFetch([c => {
      const status = c.method === "DELETE" ? first : second;
      return status ? jsonResponse(status, tokenDenied) : new Response("login", { status: 401 });
    }]);
    await assert.rejects(revokeDevice("https://gw.example", "device-secret", "8", { confirmInactive: true }));
    assert.equal(calls.length, first === 401 ? 2 : 1);
  }
  for (const body of [{}, { error: "unauthorized" }, { error: { ...tokenDenied.error, code: "other" } }]) {
    stubFetch([() => jsonResponse(401, body)]);
    await assert.rejects(revokeDevice("https://gw.example", "device-secret", "8", { confirmInactive: true }));
  }
  stubFetch([c => {
    if (c.method === "GET") throw new Error("timeout");
    return jsonResponse(401, tokenDenied);
  }]);
  await assert.rejects(revokeDevice("https://gw.example", "device-secret", "8", { confirmInactive: true }));
});
