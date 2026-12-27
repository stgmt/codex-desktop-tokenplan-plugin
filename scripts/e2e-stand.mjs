#!/usr/bin/env node
// Reproducible live E2E for the Codex Desktop Tokenplan plugin on the local
// disposable stand: test user + plan + OpenCode Go pool object, device
// login through the plugin, real /v1/responses, and usage growth.
//
// Use only the external proxy assigned by the operator. See tokenplan-codex-e2e.
import { standConfig, connectStandObject } from "./e2e-owner.mjs";
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const ROOT = process.env.TOKENPLAN_REPO || resolve(import.meta.dirname, "../../tokenplan");
let STAND;
const COMPOSE = join(ROOT, "deploy", "docker-compose.test.yml");
const PLUGIN_DIR = process.env.TOKENPLAN_PLUGIN_DIR || resolve(import.meta.dirname, "..");
const USERNAME = "codex-" + crypto.randomUUID().slice(0, 8);
const PASSWORD = crypto.randomUUID();
const PLAN_TITLE = "E2E Codex Plan";
const log = (...args) => console.log(...args);

function fail(message) {
  throw new Error(message);
}

function readKeyFromEnv() {
  return process.env.OPENCODE_GO_API_KEY?.trim() || "";
}

function standRootPassword() {
  if (!existsSync(COMPOSE)) fail(`compose file missing: ${COMPOSE}`);
  const match = readFileSync(COMPOSE, "utf8").match(/STAND_ROOT_PASSWORD[=:]\s*(\S+)/);
  if (!match) fail("STAND_ROOT_PASSWORD not found in deploy/docker-compose.test.yml");
  return match[1].trim();
}

async function main() {
  if (!existsSync(join(PLUGIN_DIR, "dist", "cli.js"))) fail(`plugin dist is missing at ${PLUGIN_DIR}; set TOKENPLAN_PLUGIN_DIR`);
  const cfg = standConfig(process.env);
  STAND = cfg.origin;
  const ownerSession = process.env.TOKENPLAN_OWNER_SESSION?.trim();
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-e2e-"));
  let cookie = "";
  let rootToken = "";
  let issued;
  const request = async (path, { method = "GET", body, token, cookieJar = true, headers = {} } = {}) => {
    const h = { "content-type": "application/json", ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (cookieJar && cookie) h.cookie = cookie;
    const response = await fetch(STAND + path, { method, headers: h, redirect: "error", signal: AbortSignal.timeout(60000), body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookie = response.headers.getSetCookie?.() ?? [];
    if (cookieJar && setCookie.length) cookie = setCookie.map((value) => value.split(";")[0]).join("; ");
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep text */ }
    return { status: response.status, text, json };
  };

  try {
    log(`stand: ${STAND}`);
    if (ownerSession) {
      rootToken = ownerSession;
    } else {
      const login = await request("/api/user/login", {method:"POST", body:{username:"root",password:standRootPassword()}});
      rootToken = login.json?.data?.access_token ?? "";
      if (login.status !== 200 || !rootToken) fail("Owner login failed: " + login.status);
    }
    const linked = await connectStandObject(cfg, (path, opts) => request(path, {...opts, token: rootToken}), readKeyFromEnv);
    log("owner object", linked.name, "proxy ID", linked.proxyId);
    const option = await request("/api/option/", { method: "PUT", token: rootToken, body: { key: "SelfUseModeEnabled", value: "true" } });
    if (option.status !== 200 || option.json?.success !== true) fail(`SelfUseModeEnabled failed: ${option.status}`);
    log("self-use mode: ok");

    const created = await request("/api/user/", {
      method: "POST", token: rootToken,
      body: { username: USERNAME, password: PASSWORD, display_name: "Codex E2E", role: 1 },
    });
    if (created.status !== 200 || created.json?.success !== true) fail(`create user failed: ${created.status}`);
    const search = await request(`/api/user/search?keyword=${USERNAME}`, { token: rootToken });
    const users = search.json?.data?.items ?? search.json?.data ?? [];
    const userId = Array.isArray(users) ? users.find((user) => user.username === USERNAME)?.id : null;
    if (!userId) fail(`test user not found:`);

    let plans = await request("/api/subscription/admin/plans", { token: rootToken });
    let planList = plans.json?.data ?? [];
    planList = (Array.isArray(planList) ? planList : planList.items ?? []).map((entry) => entry.plan ?? entry);
    let planId = planList.find((plan) => plan.title === PLAN_TITLE)?.id ?? null;
    if (!planId) {
      const plan = await request("/api/subscription/admin/plans", {
        method: "POST", token: rootToken,
        body: { plan: { title: PLAN_TITLE, subtitle: "e2e", price_amount: 0, currency: "USD", duration_unit: "month", duration_value: 1, enabled: true, total_amount: 10_000_000, quota_reset_period: "never" } },
      });
      if (plan.status !== 200 || plan.json?.success !== true) fail(`create plan failed: ${plan.status}`);
      plans = await request("/api/subscription/admin/plans", { token: rootToken });
      planList = (plans.json?.data ?? []).map((entry) => entry.plan ?? entry);
      planId = planList.find((plan) => plan.title === PLAN_TITLE)?.id ?? null;
    }
    if (!planId) fail("E2E plan id is missing");
    const bind = await request(`/api/subscription/admin/users/${userId}/subscriptions`, { method: "POST", token: rootToken, body: { plan_id: planId } });
    if (bind.status !== 200 || bind.json?.success !== true) fail(`bind subscription failed: ${bind.status}`);
    log(`test user ${userId}, plan ${planId}, subscription: ok`);

    const env = {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: home,
      TOKENPLAN_API_URL: STAND,
      TOKENPLAN_NO_BROWSER: "1",
      TOKENPLAN_NO_HOOK_TRUST: "1",
      TOKENPLAN_NO_SHIM: "1",
      TOKENPLAN_NO_UPDATE_CHECK: "1",
    };
    const installer = spawn(process.execPath, [join(PLUGIN_DIR, "dist", "cli.js"), "install"], { env, timeout: 90000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    let approved = false;
    let approvalError = null;
    let approvalPromise = Promise.resolve();
    const approveDevice = async (userCode) => {
      const userLogin = await request("/api/user/login", { method: "POST", cookieJar: false, body: { username: USERNAME, password: PASSWORD } });
      const userToken = userLogin.json?.data?.access_token;
      if (!userToken) throw new Error(`test user login failed: ${userLogin.status}`);
      const approve = await request("/api/client/device/approve", { method: "POST", token: userToken, cookieJar: false, body: { user_code: userCode, user_id: userId } });
      if (approve.status !== 200 || approve.json?.approved !== true) throw new Error(`device approve failed: ${approve.status}`);
      log("device approve: ok");
    };
    installer.stdout.setEncoding("utf8");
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
    if (installerCode !== 0) fail(`plugin install failed with exit ${installerCode}`);
    const credential = JSON.parse(readFileSync(join(home, "tokenplan", "credential.json"), "utf8"));
    const apiKey = credential.api_key;
    issued = credential;
    if (!apiKey) fail("plugin did not store an api key");
    log(`plugin install: ok (key length ${apiKey.length})`);

    const usageBefore = await request("/api/client/usage", { token: apiKey, cookieJar: false });
    if (usageBefore.status !== 200) fail(`usage before request failed: ${usageBefore.status}`);
    const before = usageBefore.json;
    // This HTTP stand verifies usage only. The native session smoke runs the app-server.
    const threadId = crypto.randomUUID();
    const response = await fetch(`${STAND}/v1/responses`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(90000),
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, "User-Agent": "tokenplan-stand/1.0", "thread-id": threadId },
      body: JSON.stringify({ model: "deepseek-flash", input: "Reply with exactly OK", stream: false, max_output_tokens: 64 }),
    });
    const responseText = await response.text();
    if (response.status !== 200) fail(`responses request failed: ${response.status}`);
    if (JSON.parse(responseText)?.object !== "response") fail(`responses response is not a Responses object`);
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

    const usageCli = spawn(process.execPath, [join(PLUGIN_DIR, "dist", "cli.js"), "usage"], { env, timeout: 90000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    let cliOut = "";
    usageCli.stdout.setEncoding("utf8");
    usageCli.stdout.on("data", (chunk) => (cliOut += chunk));
    const cliCode = await new Promise((resolve) => usageCli.on("close", resolve));
    if (cliCode !== 0 || !cliOut.includes(`План: ${PLAN_TITLE}`)) fail(`plugin usage command failed: exit ${cliCode}`);
    log("plugin usage command: ok");


  } finally {
    try {
      if (issued?.api_key && issued?.token_id) {
        const revoked = await request("/api/client/devices/" + encodeURIComponent(issued.token_id),
          {method: "DELETE", token: issued.api_key, cookieJar: false});
        if (revoked.status !== 200 || revoked.json?.revoked !== true) fail("Device cleanup failed.");
      }
    } finally {
      rmSync(home, {recursive:true, force:true});
    }
  }
  log("HTTP smoke passed. Multi-user Codex acceptance is separate.");
}

main().catch((error) => {
  console.error(`E2E FAIL: ${error?.message ?? error}`);
  process.exit(1);
});
