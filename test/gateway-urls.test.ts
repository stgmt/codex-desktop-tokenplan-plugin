import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { DeviceKeyDenied, deviceStart, fetchUsage, formatUsage, newerTagNotice, pollDeviceToken, revokeDevice } from "../src/gateway.ts";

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

test("update notice requires a newer stable installer, not an arbitrary tag or marketplace upgrade", async () => {
  const release = {tag_name:"v1.4.0", draft:false, prerelease:false, assets:[{name:"Tokenplan-Codex-1.4.0-x64.exe"}]};
  // РИСК: имитируем метаданные GitHub; доступность файла проверяется после публикации.
  stubFetch([() => jsonResponse(200, release)]);
  for (const installed of ["1.4.0-rc.1", "1.3.10"]) {
    const notice = await newerTagNotice(installed);
    assert.match(notice ?? "", /Tokenplan-Codex-1\.4\.0-x64\.exe/);
    assert.match(notice ?? "", /https:\/\/github\.com\/stgmt\/codex-desktop-tokenplan-plugin\/releases\/tag\/v1\.4\.0/);
    assert.doesNotMatch(notice ?? "", /marketplace/);
  }
  assert.ok(calls.every(c => c.url === "https://api.github.com/repos/stgmt/codex-desktop-tokenplan-plugin/releases/latest"));
  for (const installed of ["1.4.0", "1.4.1", "1.10.0", "2.0.0-rc.1"]) assert.equal(await newerTagNotice(installed), null);
  for (const invalid of [{draft:true}, {prerelease:true}, {tag_name:"v1.4.0-rc.2"}, {assets:[]}, {tag_name:"v1.5.0"}]) {
    stubFetch([() => jsonResponse(200, {...release,...invalid})]);
    assert.equal(await newerTagNotice("1.3.0"), null);
  }
  stubFetch([() => jsonResponse(404,{})]);
  assert.equal(await newerTagNotice("1.3.0"), null);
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

// РИСК: используем форматы ошибок локального контроллера, без входа в аккаунт.
test("device login returns localized actions without forwarding the gateway body", async () => {
  const start = { deviceCode: "dc-1", userCode: "U1", verificationUrl: "https://gw.example/device?user_code=U1", expiresIn: 10, interval: 1 };
  for (const [status, error, code, advice] of [
    [403, "access_denied", "LOGIN_DENIED", /подтвердите вход в браузере/],
    [400, "expired_token", "LOGIN_EXPIRED", /получить новый код/],
    [429, "device_limit", "DEVICE_LIMIT", /Отключите ненужное устройство/],
    [500, "private-response", "LOGIN_UNAVAILABLE", /Проверьте интернет/],
  ] as const) {
    stubFetch([() => jsonResponse(status, { error, message: "private-response" })]);
    await assert.rejects(pollDeviceToken("https://gw.example", start), (failure: Error & { code?: string }) => {
      assert.equal(failure.code, code);
      assert.match(failure.message, advice);
      assert.doesNotMatch(failure.message, /private-response|dc-1|user_code/);
      return true;
    });
  }
});

test("device revoke deletes the universal /api/client devices path with the bearer key", async () => {
  stubFetch([(call) => (call.url.endsWith("/api/client/devices/7") ? jsonResponse(200, { revoked: true }) : undefined)]);
  assert.equal(await revokeDevice("https://gw.example", "key-1", "7"), "revoked");
  assert.equal(calls[0]!.method, "DELETE");
  assert.equal(calls[0]!.url, "https://gw.example/api/client/devices/7");
  assert.equal(calls[0]!.headers.authorization, "Bearer key-1");
});

test("an HTTP success without a confirmed device revocation never authorizes cleanup", async () => {
  // РИСК: проверяем контракт ответов, а не доступность сервера или факт отзыва на нём.
  for (const response of [
    new Response("<html>login</html>", {headers: {"content-type": "text/html"}}),
    new Response('{"revoked":true}'),
    new Response("{", {headers: {"content-type": "application/json"}}),
    new Response(null, {status: 204}),
    jsonResponse(202, {revoked:true}), jsonResponse(200, {}),
    jsonResponse(200, {revoked:false}), jsonResponse(200, {revoked:"true"}),
  ]) {
    calls.length = 0;
    stubFetch([() => response]);
    await assert.rejects(revokeDevice("https://gw.example", "key-1", "7", {confirmInactive:true}), /revoke failed/);
    assert.deepEqual(calls.map(c => c.method), ["DELETE"]);
  }
});

test("usage distinguishes tiny nonzero charges from zero without changing raw percentages", async () => {
  const tiny = 100 / 15_000_000;
  const raw = { weekly: { used_percent: tiny }, monthly: { used_percent: 0.0999 } };
  stubFetch([() => jsonResponse(200, raw)]);
  const usage = await fetchUsage("https://gw.example", "key-1");
  assert.match(formatUsage(usage), /За последние 7 дней потрачено <0,1% месячного бюджета\nЗа месяц потрачено <0,1% · осталось >99,9%/);
  assert.deepEqual(usage.raw, raw);
  const boundaries = { weekly: { usedPercent: 0 }, monthly: { usedPercent: 0.1 }, raw: {} };
  assert.match(formatUsage(boundaries), /За последние 7 дней потрачено 0% месячного бюджета\nЗа месяц потрачено 0,1% · осталось 99,9%/);
  boundaries.monthly.usedPercent = 99.9;
  assert.match(formatUsage(boundaries), /За месяц потрачено 99,9% · осталось 0,1%/);
  boundaries.monthly.usedPercent = 99.99;
  assert.match(formatUsage(boundaries), /За месяц потрачено >99,9% · осталось <0,1%/);
});

test("usage accepts rolling and old weekly windows, hides artificial resets and clamps the remaining budget", async () => {
  for (const weekly of [{ used_percent: 67, window_days: 7 }, { used_percent: 67, limit_percent: 50, resets_at: "2030-01-08" }]) {
    const raw = { account: { plan: "Про", has_active_subscription: true, period_end: "2030-01-20T00:00:00Z" },
      weekly, monthly: { used_percent: 75.6, resets_at: "2030-01-09" } };
    stubFetch([() => jsonResponse(200, raw)]);
    const usage = await fetchUsage("https://gw.example", "key-1");
    const text = formatUsage(usage);
    assert.match(text, /За последние 7 дней потрачено 67% месячного бюджета/);
    assert.match(text, /За месяц потрачено 75,6% · осталось 24,4%/);
    assert.match(text, /2030-01-20/);
    assert.doesNotMatch(text, /сброс|потолок|50%|2030-01-0/);
    assert.deepEqual(usage.raw, raw);
  }
  assert.match(formatUsage({ weekly: {}, monthly: { usedPercent: 101 }, raw: {} }), /осталось 0%/);
});

test("usage reports only confirmed wallet units and links to the balance for an unknown funding source", async () => {
  for (const account of [
    { billing_source: "wallet", wallet_units: 12.45, expected: "12,45" }, { billing_source: "wallet", wallet_units: 0, expected: "0" },
    { billing_source: "wallet", wallet_units: 0.000002, expected: "0,000002" }, { billing_source: "wallet", wallet_units: -1 },
    {}, { wallet_units: 2 }, { billing_source: "wallet" }, { billing_source: "wallet", wallet_units: "42" },
  ]) {
    const { expected, ...details } = account;
    const raw = { account: { ...details, has_active_subscription: false, period_end: "2030-01-20" },
      weekly: { used_percent: 20 }, monthly: { used_percent: 50 } };
    stubFetch([() => jsonResponse(200, raw)]);
    const usage = await fetchUsage("https://gw.example", "key-1");
    const text = formatUsage(usage);
    if (expected !== undefined) {
      assert.equal(text, "Кошелёк Tokenplan · осталось " + expected + " ед.");
    } else {
      assert.match(text, /Проверить баланс.*https:\/\/tokenplan\.aipomogator\.ru\/wallet/);
    }
    assert.doesNotMatch(text, /2030|%/);
    assert.deepEqual(usage.raw, raw);
  }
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
  assert.equal(calls[0]!.headers["x-tokenplan-usage-view"], "remaining");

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

test("usage recommends login only for a confirmed gateway denial", async () => {
  stubFetch([() => jsonResponse(401, tokenDenied)]);
  await assert.rejects(fetchUsage("https://gw.example", "device-secret"), DeviceKeyDenied);
  for (const response of [
    new Response("<html>device-secret</html>", { status: 401 }),
    new Response(JSON.stringify(tokenDenied), { status: 401, headers: { "content-type": "text/plain" } }),
    new Response("{", { status: 401, headers: { "content-type": "application/json" } }),
    jsonResponse(401, {}),
    jsonResponse(401, { error: "device-secret" }),
    jsonResponse(401, { error: { ...tokenDenied.error, code: "other" } }),
    jsonResponse(401, { error: { ...tokenDenied.error, message: " " } }),
    jsonResponse(403, tokenDenied),
  ]) {
    stubFetch([() => response]);
    await assert.rejects(fetchUsage("https://gw.example", "device-secret"), (err: unknown) =>
      err instanceof Error && !(err instanceof DeviceKeyDenied) &&
      err.message === `GET /api/client/usage failed (${response.status})`);
  }
});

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
