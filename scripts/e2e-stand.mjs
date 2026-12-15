#!/usr/bin/env node
// Reproducible live E2E for the Codex Desktop Tokenplan plugin on the local
// docker compose stand: test user + plan + OpenCode Go pool object, device
// login through the plugin, real /v1/responses, and usage growth.
//
// Run from the repository root after bringing up deploy/docker-compose.test.yml
// and the egress proxy container (see ../SKILL.md).
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const ROOT = process.env.TOKENPLAN_REPO || resolve(import.meta.dirname, "../../tokenplan");
const STAND = (process.env.TOKENPLAN_STAND_URL || "http://127.0.0.1:3001").replace(/\/+$/, "");
const PROXY = process.env.TOKENPLAN_PROXY_URL || "http://tp-e2e-proxy:3128";
const COMPOSE = join(ROOT, "deploy", "docker-compose.test.yml");
const PLUGIN_DIR = process.env.TOKENPLAN_PLUGIN_DIR || resolve(import.meta.dirname, "..");
const USERNAME = "codex-e2e";
const PASSWORD = "CodexE2e!Pass123";
const PLAN_TITLE = "E2E Codex Plan";
const log = (...args) => console.log(...args);

function fail(message) {
  throw new Error(message);
}

function readKeyFromEnv() {
  if (process.env.OPENCODE_GO_API_KEY) return process.env.OPENCODE_GO_API_KEY.trim();
  const file = join(ROOT, "deploy", ".env");
  if (!existsSync(file)) fail("OPENCODE_GO_API_KEY is not set and deploy/.env is missing");
  const line = readFileSync(file, "utf8").split(/\r?\n/).find((row) => row.startsWith("OPENCODE_GO_API_KEY="));
  if (!line) fail("OPENCODE_GO_API_KEY is missing in deploy/.env");
  return line.slice("OPENCODE_GO_API_KEY=".length).trim();
}

function standRootPassword() {
  if (!existsSync(COMPOSE)) fail(`compose file missing: ${COMPOSE}`);
  const match = readFileSync(COMPOSE, "utf8").match(/STAND_ROOT_PASSWORD[=:]\s*(\S+)/);
  if (!match) fail("STAND_ROOT_PASSWORD not found in deploy/docker-compose.test.yml");
  return match[1].trim();
}

async function main() {
  if (!existsSync(join(PLUGIN_DIR, "dist", "cli.js"))) fail(`plugin dist is missing at ${PLUGIN_DIR}; set TOKENPLAN_PLUGIN_DIR`);
  const upstreamKey = readKeyFromEnv();
  const rootPassword = standRootPassword();
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-e2e-"));
  let cookie = "";
  let rootToken = "";
  const request = async (path, { method = "GET", body, token, cookieJar = true, headers = {} } = {}) => {
    const h = { "content-type": "application/json", ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (cookieJar && cookie) h.cookie = cookie;
    const response = await fetch(STAND + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookie = response.headers.getSetCookie?.() ?? [];
    if (cookieJar && setCookie.length) cookie = setCookie.map((value) => value.split(";")[0]).join("; ");
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep text */ }
    return { status: response.status, text, json };
  };

  try {
    log(`stand: ${STAND}`);
    const login = await request("/api/user/login", { method: "POST", body: { username: "root", password: rootPassword } });
    rootToken = login.json?.data?.access_token ?? "";
    if (login.status !== 200 || !rootToken) fail(`root login failed: ${login.status} ${login.text.slice(0, 200)}`);
    log("root login: ok");

    const option = await request("/api/option/", { method: "PUT", token: rootToken, body: { key: "SelfUseModeEnabled", value: "true" } });
    if (option.status !== 200) fail(`SelfUseModeEnabled failed: ${option.status} ${option.text.slice(0, 200)}`);
    log("self-use mode: ok");

    const created = await request("/api/user/", {
      method: "POST", token: rootToken,
      body: { username: USERNAME, password: PASSWORD, display_name: "Codex E2E", role: 1 },
    });
    if (created.status !== 200 && !/duplicate|уже|exists/i.test(created.text)) fail(`create user failed: ${created.status} ${created.text.slice(0, 200)}`);
    const search = await request(`/api/user/search?keyword=${USERNAME}`, { token: rootToken });
    const users = search.json?.data?.items ?? search.json?.data ?? [];
    const userId = Array.isArray(users) ? users.find((user) => user.username === USERNAME)?.id : null;
    if (!userId) fail(`test user not found: ${search.text.slice(0, 200)}`);

    let plans = await request("/api/subscription/admin/plans", { token: rootToken });
    let planList = plans.json?.data ?? [];
    planList = (Array.isArray(planList) ? planList : planList.items ?? []).map((entry) => entry.plan ?? entry);
    let planId = planList.find((plan) => plan.title === PLAN_TITLE)?.id ?? null;
    if (!planId) {
      const plan = await request("/api/subscription/admin/plans", {
        method: "POST", token: rootToken,
        body: { plan: { title: PLAN_TITLE, subtitle: "e2e", price_amount: 0, currency: "USD", duration_unit: "month", duration_value: 1, enabled: true, total_amount: 10_000_000, quota_reset_period: "never" } },
      });
      if (plan.status !== 200) fail(`create plan failed: ${plan.status} ${plan.text.slice(0, 200)}`);
      plans = await request("/api/subscription/admin/plans", { token: rootToken });
      planList = (plans.json?.data ?? []).map((entry) => entry.plan ?? entry);
      planId = planList.find((plan) => plan.title === PLAN_TITLE)?.id ?? null;
    }
    if (!planId) fail("E2E plan id is missing");
    const bind = await request(`/api/subscription/admin/users/${userId}/subscriptions`, { method: "POST", token: rootToken, body: { plan_id: planId } });
    if (bind.status !== 200) fail(`bind subscription failed: ${bind.status} ${bind.text.slice(0, 200)}`);
    log(`test user ${userId}, plan ${planId}, subscription: ok`);

    const poolName = "codex-e2e";
    const poolBody = {
      name: poolName, kind: "seat", transport: "opencode_go", timezone: "Europe/Moscow", slots: 1,
      key: upstreamKey, model: "deepseek-flash", proxies: [PROXY],
      subscription: { price_usd: 10, included_credits: 100, cycle_days: 30, renew_day: 1 },
      tariffs: [{ name: "base", in_usd: 0.15, cached_usd: 0.003, out_usd: 0.6 }],
      enabled: true,
    };
    const existingPool = await request(`/api/owner/pool-objects/${poolName}`, { token: rootToken });
    let pool;
    if (existingPool.status === 200) {
      const current = existingPool.json?.data?.object ?? existingPool.json?.data ?? {};
      pool = await request(`/api/owner/pool-objects/${poolName}`, {
        method: "PUT", token: rootToken, body: { ...poolBody, updated_at: current.updated_at },
      });
    } else {
      pool = await request("/api/owner/pool-objects", { method: "POST", token: rootToken, body: poolBody });
    }
    if (pool.status !== 200) fail(`pool object upsert failed: ${pool.status} ${pool.text.slice(0, 300)}`);
    log(`pool object ${poolName}: ok (proxy ${PROXY})`);

    const env = {
      ...process.env,
      CODEX_HOME: home,
      TOKENPLAN_API_URL: STAND,
      TOKENPLAN_NO_BROWSER: "1",
      TOKENPLAN_NO_HOOK_TRUST: "1",
      TOKENPLAN_NO_SHIM: "1",
      TOKENPLAN_NO_UPDATE_CHECK: "1",
    };
    const installer = spawn(process.execPath, [join(PLUGIN_DIR, "dist", "cli.js"), "install"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let approved = false;
    let approvalError = null;
    let approvalPromise = Promise.resolve();
    const approveDevice = async (userCode) => {
      const userLogin = await request("/api/user/login", { method: "POST", cookieJar: false, body: { username: USERNAME, password: PASSWORD } });
      const userToken = userLogin.json?.data?.access_token;
      if (!userToken) throw new Error(`test user login failed: ${userLogin.status}`);
      const approve = await request("/api/client/device/approve", { method: "POST", token: userToken, body: { user_code: userCode } });
      if (approve.status !== 200) throw new Error(`device approve failed: ${approve.status} ${approve.text.slice(0, 200)}`);
      log("device approve: ok");
    };
    installer.stdout.setEncoding("utf8");
    installer.stderr.setEncoding("utf8");
    installer.stderr.on("data", (chunk) => process.stderr.write(chunk));
    installer.stdout.on("data", (chunk) => {
      output += chunk;
      if (approved) return;
      const match = output.match(/user_code=([A-Z0-9]+)/);
      if (!match) return;
      approved = true;
      approvalPromise = approveDevice(match[1]).catch((error) => {
        approvalError = error;
        installer.kill();
      });
    });
    const installerCode = await new Promise((resolve) => installer.on("close", resolve));
    await approvalPromise;
    if (approvalError) fail(approvalError.message ?? String(approvalError));
    if (installerCode !== 0) fail(`plugin install failed with exit ${installerCode}\n${output}`);
    const credential = JSON.parse(readFileSync(join(home, "tokenplan", "credential.json"), "utf8"));
    const apiKey = credential.api_key;
    if (!apiKey) fail("plugin did not store an api key");
    log(`plugin install: ok (key length ${apiKey.length})`);

    const usageBefore = await request("/api/client/usage", { token: apiKey, cookieJar: false });
    if (usageBefore.status !== 200) fail(`usage before request failed: ${usageBefore.status}`);
    const before = usageBefore.json;
    const threadId = crypto.randomUUID();
    const response = await fetch(`${STAND}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, "thread-id": threadId, "session-id": threadId },
      body: JSON.stringify({ model: "deepseek-flash", input: "Reply with exactly OK", stream: false, max_output_tokens: 64 }),
    });
    const responseText = await response.text();
    if (response.status !== 200) fail(`responses request failed: ${response.status} ${responseText.slice(0, 500)}`);
    if (!responseText.includes('"object":"response"')) fail(`responses response is not a Responses object: ${responseText.slice(0, 300)}`);
    log("responses request: 200");

    const usageAfter = await request("/api/client/usage", { token: apiKey, cookieJar: false });
    if (usageAfter.status !== 200) fail(`usage after request failed: ${usageAfter.status}`);
    const after = usageAfter.json;
    const beforeWeekly = Number(before?.weekly?.used_percent ?? -1);
    const afterWeekly = Number(after?.weekly?.used_percent ?? -1);
    const beforeMonthly = Number(before?.monthly?.used_percent ?? -1);
    const afterMonthly = Number(after?.monthly?.used_percent ?? -1);
    if (!(afterWeekly > beforeWeekly || afterMonthly > beforeMonthly)) {
      fail(`usage did not grow: before week=${beforeWeekly} month=${beforeMonthly}, after week=${afterWeekly} month=${afterMonthly}`);
    }
    log(`usage grew: week ${beforeWeekly}% -> ${afterWeekly}%, month ${beforeMonthly}% -> ${afterMonthly}%`);

    const usageCli = spawn(process.execPath, [join(PLUGIN_DIR, "dist", "cli.js"), "usage"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let cliOut = "";
    usageCli.stdout.setEncoding("utf8");
    usageCli.stdout.on("data", (chunk) => (cliOut += chunk));
    const cliCode = await new Promise((resolve) => usageCli.on("close", resolve));
    if (cliCode !== 0 || !cliOut.includes(`План: ${PLAN_TITLE}`)) fail(`plugin usage command failed: exit ${cliCode}`);
    log("plugin usage command: ok");

    log("E2E PASS: login, catalog, model response and separate usage tracking");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`E2E FAIL: ${error?.message ?? error}`);
  process.exit(1);
});
