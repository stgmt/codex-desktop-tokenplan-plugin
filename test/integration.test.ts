import assert from "node:assert/strict";
import { runWindowsInstaller } from "../src/windows-update.ts";
import { createHash } from "node:crypto";
import { lstatSync, symlinkSync, rmdirSync } from "node:fs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseProfile } from "../src/profile.ts";
import { VERSION } from "../src/version.ts";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const interruptProfile = `--import=${new URL("./fixtures/interrupt-profile-write.mjs", import.meta.url).href}`;
const API_KEY = "tp-test-key-123";

let server: Server;
let apiBase = "";
let tokenPolls = 0;
let modelsReject = false;
let deniedDevice: "none" | "catalog" | "both" = "none";
let modelResponse: unknown;
let gatewayDown = false;
let revokeUnavailable = false;
let revokeUnconfirmed = false;
let denial: "none" | "delete" | "both" = "none";
const invalidKey = { error: { type: "new_api_error", message: "Invalid token", code: "" } };
let rejectDuplicateRevoke = false;
let deviceLimit = false;
let pollMode: "normal" | "pendingForever" | "destroyFirst" = "normal";
let startExpiresIn = 30;
let modelId = "tp-model-1";
const revoked: string[] = [];
const seenPaths: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    seenPaths.push(`${req.method} ${req.url}`);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    };
    if (req.method === "POST" && req.url === "/api/client/device/start") {
      tokenPolls = 0;
      json(200, {
        device_code: "dev-code-1",
        user_code: "USER1",
        verification_url: `${apiBase}/device?user_code=USER1`,
        expires_in: startExpiresIn,
        interval: 1,
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/client/device/token") {
      if (deviceLimit) {
        json(429, { error: "device_limit" });
        return;
      }
      if (pollMode === "pendingForever") {
        tokenPolls += 1;
        json(400, { error: "authorization_pending" });
        return;
      }
      if (pollMode === "destroyFirst") {
        tokenPolls += 1;
        if (tokenPolls === 1) {
          req.socket.destroy();
          return;
        }
        if (tokenPolls === 2) {
          json(400, { error: "authorization_pending" });
          return;
        }
        json(200, { api_key: API_KEY, token_id: 424242, device_label: "test-device" });
        return;
      }
      tokenPolls += 1;
      if (tokenPolls === 1) {
        // Bare 429, Retry-After, no JSON body: the poller must wait and continue.
        res.writeHead(429, { "retry-after": "1" }).end();
        return;
      }
      if (tokenPolls === 2) {
        json(400, { error: "authorization_pending" });
        return;
      }
      // Как настоящий шлюз: token_id — JSON-число (TokenID int в omp_device.go).
      json(200, { api_key: API_KEY, token_id: 424242, device_label: "test-device" });
      return;
    }
    // РИСК: это локальная выдача каталога для настоящего app-server, не проверка подписки.
    if (req.method === "GET" && req.url?.split("?")[0] === "/v1/codex/models") {
      if (req.headers.authorization !== `Bearer ${API_KEY}`) { json(401, invalidKey); return; }
      json(200, { models: [{ slug: modelId, display_name: "Tokenplan One", description: "Test", input_modalities: ["text"], supported_reasoning_levels: [], default_reasoning_level: null }] });
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      if (deniedDevice !== "none") { json(401, invalidKey); return; }
      if (gatewayDown) {
        json(500, { error: "server_error" });
        return;
      }
      if (modelsReject || req.headers.authorization !== `Bearer ${API_KEY}`) {
        json(401, { error: "unauthorized" });
        return;
      }
      json(200, modelResponse ?? { data: [{ id: modelId, name: "Tokenplan One", context_length: 200_000 }] });
      return;
    }
    if (req.method === "GET" && req.url === "/api/client/usage") {
      if (deniedDevice === "both") {
        deniedDevice = "none"; // the next device login receives an accepted key
        json(401, invalidKey);
        return;
      }
      if (denial === "both") { json(401, invalidKey); return; }
      if (req.headers.authorization !== `Bearer ${API_KEY}`) {
        json(401, { error: "unauthorized" });
        return;
      }
      json(200, {
        account: { plan: "Pro", period_end: "2027-01-01T00:00:00Z" },
        weekly: { used_percent: 20, limit_percent: 50, resets_at: "2026-12-21T00:00:00Z" },
        monthly: { used_percent: 40, limit_percent: 100, resets_at: "2027-01-01T00:00:00Z" },
      });
      return;
    }
    if (req.method === "DELETE" && req.url?.startsWith("/api/client/devices/")) {
      if (denial !== "none") { json(401, invalidKey); return; }
      if (revokeUnavailable) { json(503, {error: "unavailable"}); return; }
      if (revokeUnconfirmed) { json(200, {revoked: false}); return; }
      if (rejectDuplicateRevoke && revoked.length) { json(401, {error:"invalid_token"}); return; }
      if (req.headers.authorization !== `Bearer ${API_KEY}`) { json(401, {}); return; }
      revoked.push(decodeURIComponent(req.url.slice("/api/client/devices/".length)));
      json(200, {revoked: true});
      return;
    }
    json(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

function runCli(codexHome: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliEnv(codexHome, args, {});
}

function runCliEnv(codexHome: string, args: string[], overrides: Record<string, string>, input = "", cli = CLI): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: codexHome, TOKENPLAN_API_URL: apiBase, TOKENPLAN_NO_BROWSER: "1", TOKENPLAN_NO_HOOK_TRUST: "1", TOKENPLAN_NO_SHIM: "1", TOKENPLAN_NO_HUD: "1", TOKENPLAN_NO_UPDATE_CHECK: "1", ...overrides };
    delete env.TOKENPLAN_BASE_URL;
    delete env.TOKENPLAN_API_KEY;
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

// РИСК: независимые процессы поставляемого CLI читают настоящие временные профили.
// Локальный шлюз моделирует ответы о подписке, он не проводит списания.
const usageChanges = ["key", "server", "token", "logout", "revoked", "ambiguous-401", "error", "disconnect"] as const;
const inactiveUsage = {
  account: { has_active_subscription: false },
  weekly: { used_percent: 0 }, monthly: { used_percent: 0 },
};
async function usagePair(t: TestContext, change?: typeof usageChanges[number] | "inactive") {
  const root = mkdtempSync(join(tmpdir(), "tp-usage-pair-"));
  const homes = [join(root, "first"), join(root, "second")];
  const keys = ["test-only-usage-first", "test-only-usage-second"];
  const credential = (home: string) => join(home, "tokenplan/credential.json");
  const first = credential(homes[0]!);
  const switchUser = () => cpSync(credential(homes[1]!), first);
  let firstRequests = 0;
  const gateway = createServer((request, response) => {
    const user = keys.findIndex(key => request.headers.authorization === `Bearer ${key}`);
    if (user < 0 || request.method !== "GET" || request.url !== "/api/client/usage") {
      response.writeHead(401).end("{}");
      return;
    }
    if (user === 0) {
      firstRequests++;
      const current = JSON.parse(readFileSync(first, "utf8"));
      if (change === "key") switchUser();
      if (change === "server") writeFileSync(first, JSON.stringify({ ...current, gateway_base: gateway_base + "/other" }));
      if (change === "token") writeFileSync(first, JSON.stringify({ ...current, token_id: null }));
      if (change === "logout") rmSync(first);
      if (change === "disconnect") { response.destroy(); return; }
      if (change === "revoked") {
        response.writeHead(401, { "content-type": "application/json; charset=utf-8" })
          .end(JSON.stringify({ error: { ...invalidKey.error, message: "Usage-A test-only-usage-first" } }));
        return;
      }
      if (change === "ambiguous-401" || change === "error") {
        response.writeHead(change === "ambiguous-401" ? 401 : 503).end(JSON.stringify({ error: "Usage-A test-only-usage-first" }));
        return;
      }
    }
    const snapshot = change === "inactive" ? inactiveUsage : {
      account: { has_active_subscription: true, plan: user === 0 ? "Usage-A" : "Usage-B" },
      weekly: { limit_percent: 50, used_percent: user === 0 ? 11 : 100 / 15_000_000 },
      monthly: { used_percent: user === 0 ? 33 : 44 },
    };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(snapshot));
  });
  t.after(() => {
    gateway.close();
    gateway.closeAllConnections();
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const gateway_base = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`;
  for (const [user, home] of homes.entries()) {
    mkdirSync(join(home, "tokenplan"), { recursive: true });
    writeFileSync(credential(home), JSON.stringify({ version: 1, api_key: keys[user], token_id: "1", gateway_base }));
  }
  return { first: homes[0]!, second: homes[1]!, switchUser, firstRequests: () => firstRequests };
}

test("usage hides placeholder zero windows for an inactive subscription in text and JSON", async t => {
  const pair = await usagePair(t, "inactive");
  const text = await runCli(pair.first, "usage");
  assert.equal(text.code, 0);
  assert.equal(text.stdout.trim(), "Активировать Токенплан");
  assert.doesNotMatch(text.stdout, /2025|Expired|%/);
  assert.equal(text.stderr, "");
  const raw = await runCli(pair.first, "usage", "--json");
  assert.equal(raw.code, 0);
  assert.deepEqual(JSON.parse(raw.stdout), { account: inactiveUsage.account, weekly: null, monthly: null });
});

test("usage keeps concurrent CODEX_HOME profiles separate and follows a replacement key", async t => {
  const pair = await usagePair(t);
  const [a, b] = await Promise.all([runCli(pair.first, "usage"), runCli(pair.second, "usage", "--json")]);
  assert.equal(a.code, 0);
  assert.equal(b.code, 0);
  assert.match(a.stdout, /Usage-A[\s\S]*78%[\s\S]*67%/);
  assert.doesNotMatch(a.stdout, /Usage-B/);
  assert.equal(JSON.parse(b.stdout).account.plan, "Usage-B");
  assert.equal(JSON.parse(b.stdout).weekly.used_percent, 100 / 15_000_000);
  assert.equal(JSON.parse(b.stdout).monthly.used_percent, 44);
  assert.doesNotMatch(a.stdout + b.stdout + a.stderr + b.stderr, /test-only-usage-/);
  pair.switchUser();
  const changed = await runCli(pair.first, "usage");
  assert.equal(changed.code, 0);
  assert.match(changed.stdout, /Usage-B[\s\S]*99%[\s\S]*56%/);
});

for (const change of usageChanges) {
  test(`usage suppresses stale data after ${change} during a request`, async t => {
    for (const mode of [[], ["--json"]]) {
      const pair = await usagePair(t, change);
      const result = await runCli(pair.first, "usage", ...mode);
      assert.equal(pair.firstRequests(), 1);
      assert.doesNotMatch(result.stdout + result.stderr, /Usage-A|test-only-usage-/);
      if (change === "revoked") assert.match(result.stderr, /Войдите заново через меню Tokenplan или команду login/);
      if (change === "ambiguous-401") {
        assert.match(result.stderr, /Не удалось получить остаток Tokenplan/);
        assert.doesNotMatch(result.stderr, /установщик|Ключ Tokenplan отклонён/);
      }
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
    }
  });
}

test("unsafe model server is rejected before device login or reading a pasted key", async () => {
  const home = mkdtempSync(join(tmpdir(), "tp-insecure-"));
  try {
    const before = seenPaths.length;
    for (const extra of [[], ["--paste"]]) {
      const result = await runCliEnv(home, ["install", "--base-url", "http://unsafe.invalid/v1", ...extra], {});
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /HTTPS/);
      assert.doesNotMatch(result.stderr, /Paste your/);
    }
    assert.equal(before, seenPaths.length);
  } finally { rmSync(home, {recursive:true, force:true}); }
});

test("Windows picker: fail closed, restore override on HUD failure, run real CLI without PowerShell on PATH", {
  skip: process.platform !== "win32" || process.env.TOKENPLAN_VM_PICKER !== "1",
}, async () => {
  assert.equal(process.env.COMPUTERNAME, "WIN-Q4A4QIAU8CU");
  const shell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const ps = (cmd: string) => execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", cmd], {encoding:"utf8"}).trim();
  const current = () => ps("[Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User')");
  assert.equal(current(), "");
  const home = mkdtempSync(join(tmpdir(), "tp-picker-"));
  const opts = {TOKENPLAN_NO_SHIM:"0", Path:join(process.env.SystemRoot!, "System32")};
  const shim = join(home, "tokenplan", "shim");
  const hud = join(home, "tokenplan", "hud");
  try {
    mkdirSync(join(home,"tokenplan"));
    for (const bad of [shim, hud]) {
      writeFileSync(bad, "not a directory");
      const failed = await runCliEnv(home, ["install"], opts);
      assert.notEqual(failed.code, 0, `installation silently accepted ${bad}`);
      assert.equal(current(), "");
      assert.ok(!existsSync(join(home,"tokenplan","credential.json")));
      assert.equal(readFileSync(bad,"utf8"), "not a directory");
      rmSync(bad);
    }
    const result = await runCliEnv(home, ["install"], opts);
    assert.equal(result.code, 0, result.stderr);
    const installed = current();
    assert.ok(installed.startsWith(shim + "\\codex-") && installed.endsWith(".exe"));
    assert.match(execFileSync(installed, ["--version"], {encoding:"utf8", timeout:15000, env:{...process.env,CODEX_HOME:home}}), /codex-cli/);
    const beforeList = seenPaths.length;
    const app = spawn(installed, ["app-server"], {env:{...process.env,CODEX_HOME:home},timeout:30000});
    const closed = once(app, "close");
    app.stderr.resume();
    const send = (message: object) => app.stdin.write(JSON.stringify(message) + "\n");
    let listed = false;
    try {
      send({id:1,method:"initialize",params:{clientInfo:{name:"tokenplan_test",version:"1.0"}}});
      for await (const line of createInterface({input:app.stdout})) {
        const reply = JSON.parse(line);
        if (reply.id === 1) {
          assert.ok(reply.result, `initialize: ${reply.error?.code}`);
          send({method:"initialized"});
          send({id:2,method:"model/list",params:{}});
        } else if (reply.id === 2) {
          assert.ok(reply.result, `model/list: ${reply.error?.code}`);
          const models: {model:string;isDefault:boolean}[] = reply.result.data;
          assert.equal(models.filter(m => m.model === modelId && !m.isDefault).length, 1);
          assert.ok(models.some(m => m.model !== modelId && m.isDefault));
          listed = true;
          break;
        }
      }
      assert.ok(listed, "Codex app-server did not return model/list");
      assert.ok(seenPaths.slice(beforeList).includes("GET /v1/codex/models?client_version=shim"));
    } finally {
      app.stdin.end();
      await closed;
    }
    assert.equal((await runCliEnv(home, ["uninstall"], opts)).code, 0);
    assert.equal(current(), "");
  } finally {
    if (current().startsWith(shim + "\\codex-")) ps("[Environment]::SetEnvironmentVariable('CODEX_CLI_PATH',$null,'User')");
    rmSync(home, {recursive:true, force:true});
  }
});

// РИСК: в CI путь CLI подставлен вместо AppX. В обоих окружениях вход
// локальный, проверка регистрации не запускает мастер и панель.
test("Windows registration with real Codex: RC, rollback, update and removal", {
  skip: !process.env.TOKENPLAN_CI_RC,
}, async t => {
  assert.equal(process.platform, "win32");
  const appx = process.env.TOKENPLAN_VM_APPX === "1";
  if (!appx) assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  const base = mkdtempSync(join(tmpdir(), "tp-codex-ci-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const home = join(base, "profile"), root = join(base, "Tokenplan test"), stage = join(base, "stage");
  const location = join(base, "Codex CLI");
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const driver = join(repository, "test", "fixtures", "ci-setup.mjs");
  if (!appx) cpSync(process.env.TOKENPLAN_REAL_CODEX_EXE!, join(location, "app", "resources", "codex.exe"));
  mkdirSync(home);
  const config = join(home, "config.toml"), key = join(home, "tokenplan", "credential.json");
  const marker = join(root, "connected-profile.json");
  const cli = join("plugins", "codex-desktop-tokenplan", "dist", "cli.js");
  const cached = (version: string) => join(home, "plugins", "cache", "tokenplan", "codex-desktop-tokenplan", version, "dist", "cli.js");
  writeFileSync(config, 'model = "native"\n');
  for (const [source, dest] of [[process.env.TOKENPLAN_CI_RC!, root], [repository, stage]] as const) {
    for (const item of ["plugins/codex-desktop-tokenplan", ".agents/plugins/marketplace.json", "LICENSE", "NOTICE"]) {
      cpSync(join(source, item), join(dest, item), { recursive: true });
    }
    cpSync(join(source, "scripts", "windows-setup.mjs"), join(dest, "windows-setup.mjs"));
    cpSync(process.execPath, join(dest, "runtime", "node.exe"));
  }
  const run = (action: string, env: Record<string, string> = {}) => promisify(execFile)(process.execPath, [driver,
    action === "upgrade" ? stage : root, location, action, root], {
    env: { ...process.env, ...env, CODEX_HOME: home, GIT_ALLOW_PROTOCOL: "file", TOKENPLAN_API_URL: apiBase, TOKENPLAN_BASE_URL: apiBase + "/v1", TOKENPLAN_NO_BROWSER: "1",
      TOKENPLAN_NO_SHIM: "1", TOKENPLAN_NO_HUD: "1", TOKENPLAN_NO_UPDATE_CHECK: "1" }, timeout: 120000,
  });
  const start = seenPaths.length;
  revoked.length = 0;
  await run("install");
  const rc = readFileSync(join(root, cli)), device = readFileSync(key), prior = readFileSync(config);
  assert.ok(readFileSync(cached("1.4.0-rc.1")).equals(rc));
  modelResponse = { data: [] };
  try { await assert.rejects(run("upgrade"), { code: 21 }); } finally { modelResponse = undefined; }
  assert.ok(readFileSync(join(root, cli)).equals(rc) && readFileSync(cached("1.4.0-rc.1")).equals(rc));
  assert.ok(readFileSync(config).equals(prior) && readFileSync(key).equals(device));
  assert.equal(JSON.parse(readFileSync(marker, "utf8")).phase, "active");
  // РИСК: прерывание дочернего CLI после первого файла, не выключение Windows.
  await assert.rejects(run("upgrade", { NODE_OPTIONS: interruptProfile }), { code: 1 });
  assert.equal(JSON.parse(readFileSync(marker, "utf8")).phase, "applying");
  assert.ok(readFileSync(config).equals(prior) && readFileSync(key).equals(device));
  assert.match(readFileSync(join(home, "tokenplan.config.toml"), "utf8"), /supports_websockets = false/);
  await run("upgrade");
  assert.equal(JSON.parse(readFileSync(marker, "utf8")).phase, "active");
  assert.match(readFileSync(config, "utf8"), /supports_websockets = false/);
  const incoming = readFileSync(join(stage, cli));
  const version = JSON.parse(readFileSync(join(stage, "plugins/codex-desktop-tokenplan/.codex-plugin/plugin.json"), "utf8")).version;
  assert.ok(!incoming.equals(rc) && readFileSync(cached(version)).equals(incoming));
  assert.ok(readFileSync(join(root, cli)).equals(incoming) && readFileSync(key).equals(device));
  assert.equal(seenPaths.slice(start).filter(path => path === "POST /api/client/device/start").length, 1);
  assert.deepEqual(revoked, []);
  await run("uninstall");
  assert.deepEqual(revoked, ["424242"]);
  assert.ok(!existsSync(key) && !existsSync(marker));
  assert.equal(parseProfile(readFileSync(config, "utf8")).model, "native");
  assert.doesNotMatch(readFileSync(config, "utf8"), /codex-desktop-tokenplan@tokenplan|model_providers\.tokenplan/);
});

// Dedicated Windows VM only: the package registers a per-user uninstaller.
// РИСК: loopback simulates device approval, not a live subscription or visible HUD.
// Hosted CI uses a separate test-only Inno package with a known CLI location;
// the isolated Windows 11 run uses AppX and a dedicated installer identity.
test("Windows setup: reject failed login, retry, enable in Codex and uninstall", {
  skip: process.platform !== "win32" || !process.env.TOKENPLAN_VM_SETUP,
}, async (t) => {
  const setup = process.env.TOKENPLAN_VM_SETUP!;
  // РИСК: в ВМ с уже установленным RC используем отдельный AppId, каталог
  // и тестовый путь прежнего ярлыка. Существующую RC не заменяем.
  const sha = process.env.TOKENPLAN_VM_ISOLATED_SHA256;
  const isolated = sha !== undefined;
  if (isolated) {
    assert.match(sha, /^[a-f0-9]{64}$/i);
    assert.match(setup, /[\\/]tokenplan-isolated-test-only\.exe$/i);
    assert.equal(createHash("sha256").update(readFileSync(setup)).digest("hex"), sha.toLowerCase());
  }
  const normalApp = join(process.env.LOCALAPPDATA!, "Programs", isolated ? "TokenplanCodexIsolatedTest" : "TokenplanCodex");
  const updates = join(process.env.LOCALAPPDATA!, isolated ? "TokenplanCodexIsolatedTest" : "TokenplanCodex", "updates");
  assert.ok(!existsSync(normalApp), "refusing to touch an existing installation");
  const shell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const ps = (cmd: string) => execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " + cmd], {encoding:"utf8"}).trim();
  const uninstallKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Tokenplan.CodexDesktop" + (isolated ? ".IsolatedTest" : "") + "_is1";
  const shortcutKey = "HKCU:\\Software\\Tokenplan.CodexDesktop" + (isolated ? ".IsolatedTest" : "");
  assert.equal(ps(`Test-Path -LiteralPath '${shortcutKey}'`), "False", "refusing to overwrite an existing shortcut record");
  assert.equal(ps(`Test-Path -LiteralPath '${uninstallKey}'`), "False", "refusing to overwrite an existing registration");
  // A fresh user profile may not yet have a physical Programs folder.
  const programs = ps("[Environment]::GetFolderPath('Programs','DoNotVerify')");
  assert.ok(isAbsolute(programs), "Windows did not provide the per-user Programs path");
  const menuName = isolated ? "Codex с Tokenplan (тест).lnk" : "Codex с Tokenplan.lnk";
  const menuPath = join(programs, menuName);
  assert.ok(!existsSync(menuPath), "refusing to overwrite an existing Start menu item");
  const shortcutDigest = () => createHash("sha256").update(readFileSync(menuPath)).digest("hex");
  const receipt = () => ps(`(Get-ItemProperty -LiteralPath '${shortcutKey}').TokenplanShortcutSHA256`).toLowerCase();
  const noReceipt = () => assert.equal(ps(`Test-Path -LiteralPath '${shortcutKey}'`), "False");
  const noShortcut = () => {
    assert.ok(!existsSync(menuPath), "setup must leave only the ordinary Codex launcher");
    noReceipt();
  };
  const displayVersion = () => ps(`(Get-ItemProperty -LiteralPath '${uninstallKey}').DisplayVersion`);
  const home = mkdtempSync(join(tmpdir(), "tp-inno-"));
  const app = join(home, "Tokenplan test");
  const config = join(home, "config.toml");
  writeFileSync(config, 'model = "native-model"\n');
  const exec = (file: string, command?: string[], interrupt = false) => new Promise<number | null>((resolve, reject) => {
    const env = { ...process.env, CODEX_HOME: home, TOKENPLAN_API_URL: apiBase, TOKENPLAN_BASE_URL: apiBase + "/v1", GIT_ALLOW_PROTOCOL: "file",
      ...(interrupt && { NODE_OPTIONS: interruptProfile, TEST_STOP_AFTER_BACKUP: "1" }),
      TOKENPLAN_NO_BROWSER: "1", TOKENPLAN_NO_SHIM: "1", TOKENPLAN_NO_HUD: "1", TOKENPLAN_NO_UPDATE_CHECK: "1" };
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") Reflect.deleteProperty(env, key);
    Object.assign(env, { Path: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` });
    const args = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"];
    if (file === setup) args.push(`/DIR=${app}`);
    const child = spawn(file, command ?? args, {env, stdio: "ignore", timeout: 90000});
    child.once("error", reject);
    child.once("exit", resolve);
  });
  const foreign = join(home, "tokenplan", "user-data.txt");
  const autoSetup = (from: string) => exec(setup, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", `/DIR=${app}`, `/TPAUTO=${from}`]);
  assert.equal(await autoSetup("1.5.6"), 7, "an automatic update must not perform an initial installation");
  assert.equal(existsSync(app), false);
  assert.equal(existsSync(menuPath), false);
  assert.equal(ps(`Test-Path -LiteralPath '${uninstallKey}'`), "False");
  const profile = join(home, "tokenplan.config.toml");
  mkdirSync(join(home, "tokenplan"));
  writeFileSync(foreign, "keep me");
  writeFileSync(profile, 'model = "custom"\n');
  const uninstallSetup = async (expectFailure = false) => {
    const records = readdirSync(app).filter(file => /^unins\d+\.dat$/i.test(file));
    assert.equal(records.length, 1);
    const uninstaller = join(app, records[0]!.replace(/\.dat$/i, ".exe"));
    const code = await exec(uninstaller);
    if (expectFailure) {
      assert.notEqual(code, null);
      assert.notEqual(code, 0);
      assert.ok(existsSync(uninstaller) && existsSync(join(app, records[0]!)));
      return;
    }
    assert.equal(code, 0);
    // Inno schedules its own executable for asynchronous deletion on Windows.
    const until = Date.now() + 15000;
    while (existsSync(uninstaller) && Date.now() < until) await delay(200);
    assert.ok(!existsSync(uninstaller), "uninstaller remained after cleanup");
  };
  t.after(async () => {
    modelsReject = false;
    deniedDevice = "none";
    if (existsSync(app) && readdirSync(app).some(file => /^unins\d+\.dat$/i.test(file))) await uninstallSetup();
  });
  if (isolated) {
    // РИСК: запущен настоящий app-server из пакета Desktop, без окна Electron.
    const bin = join(ps("(Get-AppxPackage OpenAI.Codex).InstallLocation"), "app/resources/codex.exe");
    const active = join(home, "open-codex");
    mkdirSync(active);
    const child = spawn(bin, ["app-server", "--listen", "stdio://"], {
      cwd: active, stdio: ["pipe", "ignore", "ignore"], timeout: 60000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: active,
        HOME: active, CODEX_HOME: active, GIT_ALLOW_PROTOCOL: "file" },
    });
    const closed = once(child, "close");
    try {
      await once(child, "spawn");
      assert.equal(await exec(setup), 7, "installer did not reject an active Desktop CLI");
      assert.equal(child.exitCode, null);
      assert.ok(!existsSync(app) && !existsSync(menuPath));
    } finally {
      child.stdin.end();
      await closed;
    }
  }
  modelsReject = true;
  try { assert.equal(await exec(setup), 20); } finally { modelsReject = false; }
  assert.ok(!existsSync(menuPath), "failed login must not leave a broken Start menu item");
  assert.ok(!existsSync(join(home, "tokenplan", "credential.json")));
  assert.doesNotMatch(readFileSync(config, "utf8"), /codex-desktop-tokenplan@tokenplan/);
  await uninstallSetup();
  assert.equal(readFileSync(foreign, "utf8"), "keep me");
  assert.equal(readFileSync(profile, "utf8"), 'model = "custom"\n');
  modelResponse = {data: []};
  revoked.length = 0;
  try { assert.equal(await exec(setup), 21); } finally { modelResponse = undefined; }
  assert.deepEqual(revoked, ['424242']);
  assert.ok(!existsSync(join(home, 'tokenplan', 'credential.json')));
  assert.ok(!existsSync(join(app, 'connected-profile.json')));
  assert.doesNotMatch(readFileSync(config, 'utf8'), /codex-desktop-tokenplan@tokenplan/);
  await uninstallSetup();
  if (isolated) {
    // РИСК: прерываем CLI после настоящей записи копии, ответы кабинета локальные.
    assert.equal(await exec(setup, undefined, true), 20);
    assert.equal(JSON.parse(readFileSync(join(app, "connected-profile.json"), "utf8")).phase, "connecting");
    await uninstallSetup(true);
    deniedDevice = "both";
  }
  const firstLogin = seenPaths.length;
  revoked.length = 0;
  assert.equal(await exec(setup), 0);
  assert.ok(lstatSync(updates).isDirectory(), "the installer must prepare a real update directory");
  const hudTarget = join(home, "tokenplan", "hud", "codex-hud.exe");
  assert.ok(existsSync(hudTarget));
  noShortcut();
  // РИСК: прежние версии воспроизводим настоящими .lnk и значениями HKCU
  // в одноразовой Windows. Старый установщик в этом сценарии не запускается.
  const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";
  const makeLink = (target: string, args: string) => {
    mkdirSync(programs, { recursive: true });
    // WScript can misinterpret Cyrillic on a non-Russian Windows installation.
    const staged = join(home, "previous-entry.lnk");
    ps(`$link=(New-Object -ComObject WScript.Shell).CreateShortcut(${quote(staged)}); ` +
      `$link.TargetPath=${quote(target)}; $link.WorkingDirectory=Split-Path -Parent ${quote(target)}; ` +
      `$link.Arguments=${quote(args)}; $link.Save()`);
    cpSync(staged, menuPath);
    rmSync(staged);
  };
  const seedOldShortcut = (openDesktop: boolean) => {
    noShortcut();
    makeLink(hudTarget, openDesktop ? "--daemon --open-desktop" : "--daemon");
    const digest = shortcutDigest();
    ps(`New-Item -Path '${shortcutKey}' | Out-Null; ` +
      `Set-ItemProperty -LiteralPath '${shortcutKey}' -Name TokenplanShortcutSHA256 -Value '${digest}'; ` +
      (openDesktop ? `Set-ItemProperty -LiteralPath '${shortcutKey}' -Name TokenplanDesktopShortcutSHA256 -Value '${digest}'` : ""));
    assert.equal(receipt(), digest);
    return digest;
  };
  // Codex returns the long marketplace path even when Windows supplies an 8.3 TEMP.
  // Reopen the same installation before changing any package files.
  assert.equal(await exec(join(app, 'runtime', 'node.exe'), [join(app, 'windows-setup.mjs'), 'install']), 0,
    'existing marketplace must match its own installation directory');
  // РИСК: предыдущая сборка отличается манифестом и байтами CLI, регистрация в Codex настоящая.
  const installed = join(app, "plugins", "codex-desktop-tokenplan");
  const manifest = join(installed, ".codex-plugin", "plugin.json");
  const original = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(displayVersion(), original.version);
  // A second source with the same manifest must not take over the first marketplace.
  const other = join(home, 'Tokenplan test copy');
  const otherSetup = join(other, 'windows-setup.mjs');
  const otherHome = join(home, 'other home');
  mkdirSync(otherHome);
  cpSync(join(app, 'windows-setup.mjs'), otherSetup);
  cpSync(manifest, join(other, 'plugins', 'codex-desktop-tokenplan', '.codex-plugin', 'plugin.json'));
  const beforeConflict = readFileSync(config);
  const registration = join(app, 'connected-profile.json');
  const beforeRegistration = readFileSync(registration);
  const beforeConflictRequests = seenPaths.length;
  // Keep the loopback server running while checking for unexpected requests.
  const runSetup = promisify(execFile);
  for (const [script, target, reason] of [
    [otherSetup, home, 'Уже подключён другой источник Tokenplan'],
    [join(app, 'windows-setup.mjs'), otherHome, 'Tokenplan настроен для другого профиля Codex'],
  ] as const) {
    await assert.rejects(runSetup(join(app, 'runtime', 'node.exe'), [script, 'install'], {
      env: {...process.env, CODEX_HOME:target, TOKENPLAN_API_URL:apiBase, TOKENPLAN_BASE_URL:apiBase + "/v1", TOKENPLAN_NO_BROWSER:'1',
        TOKENPLAN_NO_SHIM:'1', TOKENPLAN_NO_HUD:'1', TOKENPLAN_NO_UPDATE_CHECK:'1'},
      timeout: 30000, encoding: 'utf8', windowsHide: true,
    }), (e: {code?:number; stderr?:string}) => e.code === 1 && !!e.stderr?.includes(reason));
    assert.ok(readFileSync(config).equals(beforeConflict));
    assert.ok(readFileSync(registration).equals(beforeRegistration));
    assert.equal(seenPaths.length, beforeConflictRequests);
    assert.ok(!existsSync(join(other, 'connected-profile.json')));
    assert.deepEqual(readdirSync(otherHome), []);
  }
  const cli = join(installed, "dist", "cli.js");
  const previous = readFileSync(cli, "utf8") + "\n// prior build\n";
  writeFileSync(cli, previous);
  writeFileSync(manifest, JSON.stringify({...original, version:"1.4.0-rc.0"}));
  const marker = join(app, "connected-profile.json");
  const prior = JSON.parse(readFileSync(marker, "utf8"));
  for (const file of prior.files) {
    file.hash = createHash("sha256").update(readFileSync(join(app, file.path))).digest("hex");
  }
  writeFileSync(marker, JSON.stringify(prior));
  assert.equal(await exec(join(app, "runtime", "node.exe"), [join(app, "windows-setup.mjs"), "install"]), 0);
  const cache = join(home, "plugins", "cache", "tokenplan", "codex-desktop-tokenplan", "1.4.0-rc.0", "dist", "cli.js");
  assert.equal(readFileSync(cache, "utf8") === previous, true, "previous CLI missing from Codex");
  const beforeUpgrade = readFileSync(config);
  const priorKey = readFileSync(join(home, 'tokenplan', 'credential.json'));
  const previousShortcut = seedOldShortcut(true);
  ps(`Set-ItemProperty -LiteralPath '${uninstallKey}' -Name DisplayVersion -Value '1.4.0-rc.0'`);
  for (const expected of [20, 21]) {
    const beforeReject = seenPaths.length;
    modelsReject = expected === 20;
    modelResponse = expected === 21 ? {data: []} : undefined;
    try { assert.equal(await exec(setup), expected); } finally {
      modelsReject = false;
      modelResponse = undefined;
    }
    assert.ok(seenPaths.slice(beforeReject).includes('GET /v1/models'));
    assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, '1.4.0-rc.0');
    assert.equal(displayVersion(), '1.4.0-rc.0');
    assert.equal(shortcutDigest(), previousShortcut, "failed upgrade modified the old shortcut");
    assert.equal(receipt(), previousShortcut, "failed upgrade lost the old receipt");
    assert.ok(readFileSync(cli, 'utf8') === previous && readFileSync(cache, 'utf8') === previous);
    assert.ok(readFileSync(config).equals(beforeUpgrade));
    assert.ok(readFileSync(join(home, 'tokenplan', 'credential.json')).equals(priorKey));
    assert.equal((await runCli(home, 'doctor')).code, 0);
  }
  assert.equal(await exec(setup), 0);
  assert.equal(JSON.parse(readFileSync(manifest, "utf8")).version, original.version);
  assert.equal(displayVersion(), original.version);
  noShortcut();
  assert.ok(readFileSync(join(home, "tokenplan", "credential.json")).equals(priorKey),
    "a successful upgrade must keep the existing device credential");
  assert.equal(seenPaths.slice(firstLogin).filter(p => p === "POST /api/client/device/start").length, 1);
  assert.deepEqual(revoked, []);
  const current = parseProfile(readFileSync(config, "utf8"));
  const plugins = current.plugins as Record<string, {enabled: boolean}>;
  assert.equal(plugins["codex-desktop-tokenplan@tokenplan"]?.enabled, true);
  const runtime = join(app, "runtime", "node.exe");
  const providers = current.model_providers as Record<string, {auth: {command: string}}>;
  assert.equal(providers.tokenplan?.auth.command, runtime);
  assert.ok(existsSync(runtime));
  // РИСК: прежний релиз воспроизводим файлами в изолированной установке CI.
  // Сам установщик, журнал, регистрация, ярлык и CLI настоящие.
  const autoCycle = async (loggedOut: boolean) => {
    const from = original.version === "1.5.6" ? "1.5.5" : "1.5.6";
    const key = join(home, "tokenplan", "credential.json");
    const signedOut = join(home, "tokenplan", "signed-out");
    const saved = [profile, config, loggedOut ? signedOut : key].map(path => ({ path, bytes: readFileSync(path) }));
    const before = seenPaths.length;
    const recorded = seedOldShortcut(loggedOut);
    if (loggedOut) makeLink(process.execPath, "--version");
    const link = shortcutDigest();
    if (loggedOut) assert.notEqual(link, recorded);
    const prior = JSON.parse(readFileSync(marker, "utf8"));
    const previousCli = readFileSync(cli, "utf8") + "\n// automatic update fixture\n";
    writeFileSync(cli, previousCli);
    writeFileSync(manifest, JSON.stringify({ ...original, version: from }));
    for (const record of prior.files) {
      record.hash = createHash("sha256").update(readFileSync(join(app, record.path))).digest("hex");
    }
    writeFileSync(marker, JSON.stringify(prior));
    ps(`Set-ItemProperty -LiteralPath '${uninstallKey}' -Name DisplayVersion -Value '${from}'`);
    if (!loggedOut) {
      assert.equal(await autoSetup("1.5.4"), 7);
      assert.equal(displayVersion(), from);
      const currentHud = readFileSync(hudTarget);
      writeFileSync(hudTarget, "unexpected-file");
      try {
        assert.equal(await autoSetup(from), 7);
        assert.equal(displayVersion(), from);
        assert.equal(JSON.parse(readFileSync(manifest, "utf8")).version, from);
        assert.equal(readFileSync(cli, "utf8") === previousCli, true);
        assert.equal(readFileSync(hudTarget, "utf8"), "unexpected-file");
      } finally { writeFileSync(hudTarget, currentHud); }
      const installedProfile = readFileSync(profile);
      writeFileSync(profile, 'model = "foreign"\n');
      try {
        assert.equal(await autoSetup(from), 20);
        assert.equal(displayVersion(), from);
        assert.equal(readFileSync(cli, "utf8") === previousCli, true);
        assert.equal(readFileSync(profile, "utf8"), 'model = "foreign"\n');
        assert.equal(JSON.parse(readFileSync(marker, "utf8")).phase, "active");
      } finally { writeFileSync(profile, installedProfile); }
    }
    // Exercise the same PowerShell handoff as the installed update worker.
    assert.equal(shortcutDigest(), link, "a rejected update changed the shortcut");
    assert.equal(receipt(), recorded);
    // Inno remembers the test installation directory from the first setup.
    const setupHash = createHash("sha256").update(readFileSync(setup)).digest("hex");
    const result = await runWindowsInstaller(setup, setupHash, from, {
      ...process.env, CODEX_HOME:home, TOKENPLAN_API_URL:apiBase, TOKENPLAN_BASE_URL:apiBase + "/v1",
      GIT_ALLOW_PROTOCOL:"file", TOKENPLAN_NO_BROWSER:"1", TOKENPLAN_NO_SHIM:"1",
      TOKENPLAN_NO_HUD:"1", TOKENPLAN_NO_UPDATE_CHECK:"1",
    });
    assert.equal(result, 0);
    assert.equal(await autoSetup(from), 7, "a second installer must not reapply the same version");
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).version, original.version);
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).phase, "active");
    assert.equal(displayVersion(), original.version);
    if (loggedOut) {
      assert.equal(shortcutDigest(), link, "automatic upgrade modified a user replacement");
      noReceipt();
    } else noShortcut();
    assert.equal(seenPaths.length, before, "automatic upgrade attempted an account or catalog request");
    for (const { path, bytes } of saved) assert.ok(readFileSync(path).equals(bytes), "automatic upgrade changed the session or Codex configuration");
    assert.equal(existsSync(key), !loggedOut);
  };
  await autoCycle(false);
  // РИСК: новый файл следующего выпуска добавлен в копию пакета, не в исходный журнал Inno.
  const stage = join(home, "candidate");
  for (const file of ["plugins", "windows-setup.mjs"]) cpSync(join(app, file), join(stage, file), {recursive:true});
  const extra = join("plugins", "codex-desktop-tokenplan", "dist", "added", "release.txt");
  mkdirSync(join(stage, "plugins", "codex-desktop-tokenplan", "dist", "added"));
  writeFileSync(join(stage, extra), "upgrade only");
  const upgrade = () => exec(runtime, [join(stage, "windows-setup.mjs"), "upgrade", app]);
  const added = join(app, extra);
  const addedDir = join(installed, "dist", "added");
  const outside = join(home, "unrelated");
  mkdirSync(outside);
  symlinkSync(outside, addedDir, "junction");
  try {
    assert.equal(await upgrade(), 1);
    assert.ok(!existsSync(join(outside, "release.txt")));
  } finally { rmdirSync(addedDir); }
  mkdirSync(addedDir);
  writeFileSync(added, "personal");
  assert.equal(await upgrade(), 1);
  assert.equal(readFileSync(added,"utf8"), "personal");
  rmSync(added);
  assert.equal(await upgrade(), 0);
  writeFileSync(added, "edited");
  assert.equal(await upgrade(), 1);
  assert.equal(readFileSync(added,"utf8"), "edited");
  writeFileSync(added, "upgrade only");
  assert.equal(await upgrade(), 0);
  assert.equal(readFileSync(added,"utf8"), "upgrade only");
  const personal = join(app,"notes.txt");
  writeFileSync(personal,"not installed by Tokenplan");
  assert.ok(readFileSync(join(home, "prompts", "tokenplanusage.md"), "utf8").includes(runtime));
  assert.ok(existsSync(join(home, "tokenplan", "hud", "codex-hud.exe")));
  assert.equal((await runCli(home, "doctor")).code, 0);
  const savedProfile = readFileSync(profile);
  const savedConfig = readFileSync(config);
  const removalShortcut = seedOldShortcut(true);
  writeFileSync(profile, 'model = "foreign"\n');
  try {
    await uninstallSetup(true);
    assert.equal(readFileSync(profile, "utf8"), 'model = "foreign"\n');
    assert.ok(readFileSync(config).equals(savedConfig));
    assert.ok(existsSync(runtime) && existsSync(join(app, "connected-profile.json")));
    assert.deepEqual(revoked, []);
  } finally { writeFileSync(profile, savedProfile); }
  const attrib = join(process.env.SystemRoot!, "System32", "attrib.exe");
  const backup = `${profile}.bak`;
  const savedBackup = readFileSync(backup);
  const installedKey = join(home, "tokenplan", "credential.json");
  const savedKey = readFileSync(installedKey);
  const checkStoppedBeforeRevoke = async () => {
    const start = seenPaths.length;
    await uninstallSetup(true);
    assert.deepEqual(seenPaths.slice(start).filter(path => path.startsWith("DELETE ")), []);
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).phase, "active");
    assert.ok(readFileSync(installedKey).equals(savedKey));
    assert.ok(readFileSync(profile).equals(savedProfile));
    assert.ok(readFileSync(config).equals(savedConfig));
  };
  writeFileSync(backup, 'model = "other"\n');
  try {
    await checkStoppedBeforeRevoke();
    assert.equal(readFileSync(backup, "utf8"), 'model = "other"\n');
  } finally { writeFileSync(backup, savedBackup); }
  execFileSync(attrib, ["+R", installedKey]);
  try { await checkStoppedBeforeRevoke(); }
  finally { execFileSync(attrib, ["-R", installedKey]); }
  renameSync(backup, `${backup}.saved`);
  mkdirSync(backup);
  try {
    await uninstallSetup(true);
    assert.deepEqual(revoked, []);
    assert.ok(readFileSync(config).equals(savedConfig));
  } finally {
    rmSync(backup, {recursive:true});
    renameSync(`${backup}.saved`, backup);
  }
  execFileSync(attrib, ["+R", marker]);
  try {
    await uninstallSetup(true);
    assert.deepEqual(revoked, []);
    assert.ok(readFileSync(config).equals(savedConfig));
  } finally { execFileSync(attrib, ["-R", marker]); }
  revokeUnavailable = true;
  try { await uninstallSetup(true); } finally { revokeUnavailable = false; }
  assert.ok(existsSync(runtime) && existsSync(join(app, "connected-profile.json")));
  assert.equal((await runCli(home, "doctor")).code, 0);
  execFileSync(attrib, ["+R", profile]);
  try {
    await uninstallSetup(true);
    assert.deepEqual(revoked, ["424242"]);
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).phase, "profile");
    assert.ok(!existsSync(join(home, "tokenplan", "credential.json")));
  } finally { execFileSync(attrib, ["-R", profile]); }
  // A directory in place of a package file must never be deleted recursively.
  renameSync(added, `${added}.saved`);
  mkdirSync(added);
  try {
    await uninstallSetup(true);
    assert.deepEqual(revoked, ["424242"]);
    assert.ok(!existsSync(join(home, "tokenplan", "credential.json")));
    assert.ok(existsSync(runtime) && existsSync(join(app, "connected-profile.json")));
  } finally {
    if (existsSync(added)) rmSync(added, {recursive:true});
    renameSync(`${added}.saved`, added);
  }
  assert.equal(shortcutDigest(), removalShortcut, "failed uninstall changed the old shortcut");
  assert.equal(receipt(), removalShortcut);
  await uninstallSetup();
  noShortcut();
  assert.equal(ps(`Test-Path -LiteralPath '${uninstallKey}'`), "False");
  assert.equal(readFileSync(personal, "utf8"), "not installed by Tokenplan");
  assert.ok(!existsSync(added));
  assert.deepEqual(revoked, ["424242"]);
  assert.ok(!existsSync(join(home, "tokenplan", "credential.json")));
  assert.doesNotMatch(readFileSync(config, "utf8"), /codex-desktop-tokenplan@tokenplan/);
  assert.equal(parseProfile(readFileSync(config, "utf8")).model, "native-model");
  assert.equal(readFileSync(foreign, "utf8"), "keep me");
  assert.equal(readFileSync(profile, "utf8"), 'model = "custom"\n');
  assert.ok(!existsSync(runtime));
  assert.ok(!existsSync(join(app, "plugins")));
  assert.equal(await exec(setup), 0);
  noShortcut();
  assert.equal(await exec(runtime, [cli, "logout"]), 0);
  await autoCycle(true);
  const edited = readFileSync(menuPath);
  try {
    await uninstallSetup();
    assert.ok(readFileSync(menuPath).equals(edited), "uninstaller deleted a user replacement");
    assert.equal(ps(`Test-Path -LiteralPath '${shortcutKey}'`), "False");
  } finally {
    if (existsSync(menuPath) && readFileSync(menuPath).equals(edited)) rmSync(menuPath);
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// РИСК: проверяем доставку и удаление файлов HUD, запуск панели отключён.
test("Windows delivery: install, reinstall, refresh and remove the packaged Tokenplan HUD", {
  skip: process.platform !== "win32" || process.env.TOKENPLAN_VM_DELIVERY !== "1",
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-vm-"));
  const bundled = readFileSync(fileURLToPath(new URL("../plugins/codex-desktop-tokenplan/dist/hud/codex-hud.exe", import.meta.url)));
  const installed = join(home, "tokenplan", "hud", "codex-hud.exe");
  const config = join(home, "config.toml");
  try {
    assert.equal(bundled.subarray(0, 2).toString(), "MZ");
    writeFileSync(config, 'model = "native-model"\n');
    const previous = process.env.TOKENPLAN_PREVIOUS_CLI;
    if (previous) {
      const old = await runCliEnv(home, ["install"], {}, "", previous);
      assert.equal(old.code, 0, old.stderr);
      assert.ok(!existsSync(installed));
      const files = [config, join(home, "tokenplan", "credential.json"), join(home, "tokenplan", "models.json")];
      const saved = files.map(path => ({ path, bytes: readFileSync(path) }));
      modelsReject = true;
      try {
        const rejected = await runCliEnv(home, ["install", "--paste"], {}, "invalid-key\n");
        assert.notEqual(rejected.code, 0);
        for (const { path, bytes } of saved) assert.ok(readFileSync(path).equals(bytes), `failed upgrade changed ${path}`);
      } finally { modelsReject = false; }
      assert.equal((await runCliEnv(home, ["doctor"], {}, "", previous)).code, 0);
    }
    for (const command of ["install", "install", "refresh", "doctor", "usage", "uninstall"]) {
      const result = await runCli(home, command);
      assert.equal(result.code, 0, `${command}: ${result.stderr}`);
      if (command === "install") {
        assert.match(result.stdout, /HUD pill installed/);
        assert.ok(readFileSync(installed).equals(bundled), "installed HUD differs from marketplace package");
      }
      if (command === "usage") assert.match(result.stdout, /На неделю осталось 60%/);
    }
    assert.ok(!existsSync(installed));
    assert.ok(!existsSync(join(home, "tokenplan", "credential.json")));
    assert.ok(!existsSync(join(home, "prompts", "tokenplanusage.md")));
    assert.match(readFileSync(config, "utf8"), /native-model/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Windows automatic install updates the stopped HUD without network or changes to auth, profile or catalog", {
  skip: process.platform !== "win32",
}, async t => {
  const home = mkdtempSync(join(tmpdir(), "tp-automatic-binaries-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const root = join(home, "app");
  const installed = join(root, "plugins/codex-desktop-tokenplan");
  const cli = join(installed, "dist/cli.js");
  cpSync(CLI, cli);
  cpSync(new URL("../dist/hud/codex-hud.exe", import.meta.url), join(installed, "dist/hud/codex-hud.exe"));
  // РИСК: подставлен ответ проверяющего процесса, системный Codex не запускается.
  const check = join(root, "windows-setup.mjs");
  writeFileSync(check, 'process.exit(process.argv[2] === "check" ? 0 : 2);');
  const run = (args: string[], env: Record<string, string> = {}) => runCliEnv(home, args, env, "", cli);
  const hud = join(home, "tokenplan", "hud", "codex-hud.exe");
  const session = join(home, "tokenplan", "credential.json");
  const marker = join(home, "tokenplan", "signed-out");
  const catalog = join(home, "tokenplan", "models.json");
  const profile = join(home, "tokenplan.config.toml");
  const desktop = join(home, "config.toml");
  const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  assert.equal((await run(["install"])).code, 0);
  const updated = sha(hud);
  // РИСК: предыдущий файл панели и сообщение мастера имитируются локально.
  // Реальные процессы не запускаются, системная настройка выбора моделей не меняется.
  const priorHud = join(home, "prior");
  writeFileSync(priorHud, "MZ-prior-hud");
  const install = (restore = false) => run(["install"], {
    TOKENPLAN_SETUP_REPORT: "1", TOKENPLAN_REQUIRE_PROFILE: "1", TOKENPLAN_SETUP_INTERACTIVE: "0",
    TOKENPLAN_SETUP_AUTO: JSON.stringify({ previous: "1.0.0", priorHud, hudHash: sha(priorHud), shimHash: "0".repeat(64), restore }),
  });
  for (const disconnected of [false, true]) {
    if (disconnected) {
      assert.equal((await run(["logout"])).code, 0);
      assert.equal(existsSync(session), false);
    }
    const stable = [profile, desktop, ...(disconnected ? [marker] : [session, catalog])];
    const original = stable.map(sha);
    const calls = seenPaths.length;
    writeFileSync(hud, "foreign");
    assert.equal((await install()).code, 1);
    assert.equal(readFileSync(hud, "utf8"), "foreign");
    cpSync(priorHud, hud);
    writeFileSync(check, 'process.exit(1);');
    assert.equal((await install()).code, 1, "opening Codex before deployment must abort");
    assert.equal(sha(hud), sha(priorHud));
    writeFileSync(check, 'process.exit(process.argv[2] === "check" ? 0 : 2);');
    assert.equal((await install()).code, 0);
    assert.equal(sha(hud), updated);
    assert.equal((await install(true)).code, 0);
    assert.equal(sha(hud), sha(priorHud));
    assert.equal((await install(true)).code, 0, "a second restore must accept the already restored HUD");
    assert.equal(sha(hud), sha(priorHud));
    assert.deepEqual(stable.map(sha), original);
    assert.equal(existsSync(session), !disconnected);
    assert.equal(existsSync(catalog), !disconnected);
    assert.equal(seenPaths.length, calls);
  }

  // РИСК: путь HKCU читается и пишется в отдельный файл. Прерывание CLI
  // после смены пути, файлы панели и обоих исполняемых файлов настоящие.
  const oldPicker = join(home, "tokenplan", "shim", "codex-1.0.0.exe");
  const newPicker = join(home, "tokenplan", "shim", `codex-${VERSION}.exe`);
  const selected = join(home, "picker-path");
  const shell = join(home, "test-picker.mjs");
  const shim = new URL("../shim/codex.exe", import.meta.url);
  cpSync(shim, join(installed, "shim/codex.exe"));
  cpSync(shim, oldPicker);
  writeFileSync(selected, oldPicker);
  writeFileSync(shell, `
    import { readFileSync, writeFileSync } from "node:fs";
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = child.spawnSync;
    child.spawnSync = (exe, args, opts) => {
      if (exe === process.execPath) return spawn(exe, args, opts);
      if (!exe.endsWith("powershell.exe")) throw Error("unexpected executable");
      const file = process.env.TEST_PICKER;
      const script = args.at(-1);
      let current = readFileSync(file, "utf8");
      if (script.includes("::SetEnvironmentVariable(")) {
        const quote = value => "'" + value.replaceAll("'", "''") + "'";
        if (!script.includes("-cne " + quote(current))) throw Error("wrong previous picker");
        current = current === process.env.TEST_OLD ? process.env.TEST_NEW : process.env.TEST_OLD;
        if (!script.includes("::SetEnvironmentVariable('CODEX_CLI_PATH', " + quote(current))) throw Error("wrong picker");
        writeFileSync(file, current);
        if (process.env.TEST_EXIT === "1") process.exit(86);
      }
      return { status: 0, stdout: current };
    };
    syncBuiltinESMExports();
  `);
  const change = (restore: boolean, abort = false) => run(["install"], {
    TOKENPLAN_NO_SHIM: "0", NODE_OPTIONS: "--import=" + pathToFileURL(shell).href,
    TEST_OLD: oldPicker, TEST_NEW: newPicker, TEST_PICKER: selected, TEST_EXIT: abort ? "1" : "0",
    TOKENPLAN_SETUP_REPORT: "1", TOKENPLAN_REQUIRE_PROFILE: "1", TOKENPLAN_SETUP_INTERACTIVE: "0",
    TOKENPLAN_SETUP_AUTO: JSON.stringify({ previous: "1.0.0", priorHud, hudHash: sha(priorHud), shimHash: sha(oldPicker), restore }),
  });
  assert.equal((await change(false, true)).code, 86);
  assert.equal(readFileSync(selected, "utf8"), newPicker);
  assert.equal(sha(hud), sha(priorHud));
  assert.equal((await change(true, true)).code, 86);
  assert.equal(readFileSync(selected, "utf8"), oldPicker);
  assert.ok(existsSync(newPicker));
  assert.equal((await change(true)).code, 0);
  assert.ok(!existsSync(newPicker));
  assert.equal((await change(true)).code, 0);
  assert.equal((await change(false)).code, 0);
  assert.equal(sha(hud), updated);
  assert.equal((await change(true)).code, 0);
  assert.equal(readFileSync(selected, "utf8"), oldPicker);
  assert.equal(sha(hud), sha(priorHud));
  assert.ok(!existsSync(newPicker));
});

test("install (device flow through a bare 429), usage, auth, usage prompt and uninstall", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-"));
  if (process.platform === "win32") {
    mkdirSync(join(home, "tokenplan", "hud"), { recursive: true });
    writeFileSync(join(home, "tokenplan", "hud", "codex-hud.exe"), "old-daemon");
  }
  try {
    const installed = await runCli(home, "install");
    assert.equal(installed.code, 0, installed.stderr);
    assert.ok(!installed.stdout.includes(API_KEY), "install stdout must not contain the api key");
    assert.ok(!installed.stderr.includes(API_KEY), "install stderr must not contain the api key");
    assert.match(installed.stdout, /Restart Codex Desktop/);
    const promptPath = join(home, "prompts", "tokenplanusage.md");
    assert.ok(existsSync(promptPath), "usage custom prompt must be installed");
    const promptText = readFileSync(promptPath, "utf8");
    assert.match(promptText, /node ".*cli\.js" usage/);
    assert.ok(!/tokenplan_usage|mcp/i.test(promptText), "usage prompt must not rely on MCP");
    const hudExePath = join(home, "tokenplan", "hud", "codex-hud.exe");
    if (process.platform === "win32") {
      assert.match(installed.stdout, /Tokenplan HUD pill installed/);
      const source = readFileSync(new URL("../dist/hud/codex-hud.exe", import.meta.url));
      assert.equal(source.subarray(0, 2).toString(), "MZ");
      assert.ok(readFileSync(hudExePath).equals(source), "reinstall must replace the old daemon");
    } else assert.ok(!existsSync(hudExePath));

    const credentialPath = join(home, "tokenplan", "credential.json");
    assert.ok(existsSync(credentialPath));
    assert.ok(seenPaths.includes("POST /api/client/device/start"), "device start must hit the universal /api/client path");
    assert.ok(seenPaths.includes("POST /api/client/device/token"), "device token must hit the universal /api/client path");
    assert.ok(!seenPaths.some((p) => p.includes("/api/omp/")), "no legacy /api/omp path may be called");
    const credential = JSON.parse(readFileSync(credentialPath, "utf8")) as Record<string, unknown>;
    assert.equal(credential.api_key, API_KEY);
    assert.equal(credential.token_id, "424242");
    assert.equal(credential.gateway_base, `${apiBase}/v1`);

    const catalogPath = join(home, "tokenplan", "models.json");
    const catalog = JSON.parse(readFileSync(catalogPath, "utf8")) as { models: { slug: string }[] };
    assert.deepEqual(
      catalog.models.map((m) => m.slug),
      ["tp-model-1"],
    );

    const profilePath = join(home, "tokenplan.config.toml");
    const profileText = readFileSync(profilePath, "utf8");
    assert.ok(!profileText.includes(API_KEY), "profile must not contain the api key");
    const profile = parseProfile(profileText);
    assert.equal(profile.model_provider, "tokenplan");
    assert.equal(profile.model_catalog_json, undefined);
    const provider = (profile.model_providers as Record<string, Record<string, unknown>>).tokenplan!;
    assert.equal(provider.wire_api, "responses");
    assert.equal(provider.requires_openai_auth, false);
    assert.equal(provider.model_catalog_url, `${apiBase}/v1/codex/models`);
    assert.deepEqual(JSON.parse(JSON.stringify(provider.auth)), { command: "node", args: [CLI, "auth"] });

    const usage = await runCli(home, "usage");
    assert.equal(usage.code, 0, usage.stderr);
    assert.match(usage.stdout, /На неделю осталось 60%/);
    assert.match(usage.stdout, /На месяц осталось 60%/);
    assert.doesNotMatch(usage.stdout, /потолок|сброс/);
    assert.ok(!usage.stdout.includes(API_KEY));

    const auth = await runCli(home, "auth");
    assert.equal(auth.code, 0, auth.stderr);
    assert.equal(auth.stdout.trim(), API_KEY);

    const doctor = await runCli(home, "doctor");
    assert.equal(doctor.code, 0, doctor.stderr);
    assert.match(doctor.stdout, /PASS credential/);
    assert.match(doctor.stdout, /PASS profile/);

    const removed = await runCli(home, "uninstall");
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(existsSync(profilePath), false);
    assert.equal(existsSync(credentialPath), false);
    assert.equal(existsSync(promptPath), false);
    assert.equal(existsSync(join(home, "tokenplan")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install distinguishes empty model lists from invalid responses without exposing data", async () => {
  // РИСК: проверяем клиент на локальных ответах, а не доступность моделей подписки.
  for (const [response, reason] of [
    [{data: []}, 'список моделей пуст'],
    [{data: [{name: API_KEY}, null]}, 'записей: 2, нет пригодных идентификаторов'],
    [{error: API_KEY}, 'ответ не содержит списка моделей'],
  ] as const) {
    const home = mkdtempSync(join(tmpdir(), 'tp-model-response-'));
    modelResponse = response;
    revoked.length = 0;
    try {
      const failed = await runCli(home, 'install');
      assert.equal(failed.code, 21);
      assert.ok(failed.stderr.includes(reason), failed.stderr);
      assert.ok(!failed.stderr.includes(API_KEY));
      assert.deepEqual(revoked, ['424242']);
      assert.ok(!existsSync(join(home, 'tokenplan', 'credential.json')));
    } finally {
      modelResponse = undefined;
      rmSync(home, {recursive:true, force:true});
    }
  }
});

test("install revokes the just-issued numeric device when key validation fails", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-revoke-"));
  modelsReject = true;
  revoked.length = 0;
  try {
    const failed = await runCli(home, "install");
    assert.notEqual(failed.code, 0, failed.stdout);
    assert.deepEqual(revoked, ["424242"], "just-issued device must be revoked so its slot is not burned");
    assert.equal(existsSync(join(home, "tokenplan", "credential.json")), false);
  } finally {
    modelsReject = false;
    rmSync(home, { recursive: true, force: true });
  }
});

test("refresh uses the stored gateway base and hook mode survives an outage", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-refresh-"));
  try {
    const installed = await runCli(home, "install");
    assert.equal(installed.code, 0, installed.stderr);
    const catalogPath = join(home, "tokenplan", "models.json");
    modelId = "tp-model-2";
    const deadEnv = { TOKENPLAN_API_URL: "http://127.0.0.1:1" };
    const refreshed = await runCliEnv(home, ["refresh", "--hook"], deadEnv);
    assert.equal(refreshed.code, 0, refreshed.stderr);
    assert.ok(readFileSync(catalogPath, "utf8").includes("tp-model-2"), "refresh must hit the stored gateway, not the dead env URL");
    const before = readFileSync(catalogPath, "utf8");
    gatewayDown = true;
    const hookDown = await runCli(home, "refresh", "--hook");
    assert.equal(hookDown.code, 0, hookDown.stderr);
    assert.equal(readFileSync(catalogPath, "utf8"), before);
    const plainDown = await runCli(home, "refresh");
    assert.notEqual(plainDown.code, 0);
  } finally {
    gatewayDown = false;
    modelId = "tp-model-1";
    rmSync(home, { recursive: true, force: true });
  }
});

test("install revokes the just-issued device when a post-login write fails", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-writefail-"));
  revoked.length = 0;
  try {
    writeFileSync(join(home, "tokenplan.config.toml"), "model_provider = [[[\n");
    const res = await runCli(home, "install");
    assert.notEqual(res.code, 0, res.stdout);
    assert.deepEqual(revoked, ["424242"], "post-login failure must revoke so the slot is not burned");
    assert.equal(existsSync(join(home, "tokenplan", "credential.json")), false, "credential must not survive a failed install");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install times out when approval never comes", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-timeout-"));
  pollMode = "pendingForever";
  startExpiresIn = 2;
  try {
    const started = Date.now();
    const res = await runCli(home, "install");
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /Срок действия кода истёк/);
    assert.ok(Date.now() - started < 20_000, "deadline must bound the poll");
    assert.equal(existsSync(join(home, "tokenplan", "credential.json")), false);
  } finally {
    pollMode = "normal";
    startExpiresIn = 30;
    rmSync(home, { recursive: true, force: true });
  }
});

test("install survives a destroyed first poll connection without hot-looping", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-destroy-"));
  pollMode = "destroyFirst";
  try {
    const res = await runCli(home, "install");
    assert.equal(res.code, 0, res.stderr);
    assert.ok(tokenPolls > 0 && tokenPolls <= 4, `poll attempts must stay bounded by the interval, got ${tokenPolls}`);
  } finally {
    pollMode = "normal";
    rmSync(home, { recursive: true, force: true });
  }
});

test("unverified backup from previous CLI is preserved with actionable recovery", {skip: !process.env.TOKENPLAN_PREVIOUS_CLI}, async () => {
  const home = mkdtempSync(join(tmpdir(), "tp-prior-backup-"));
  const profile = join(home, "tokenplan.config.toml");
  const backup = `${profile}.bak`;
  const original = 'model = "custom"\n';
  try {
    writeFileSync(profile, original);
    const old = await runCliEnv(home, ["install"], {}, "", process.env.TOKENPLAN_PREVIOUS_CLI!);
    assert.equal(old.code, 0, old.stderr);
    const managed = readFileSync(profile, "utf8");
    const start = seenPaths.length;
    for (const action of ["install", "uninstall"]) {
      const result = await runCli(home, action);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /переместите.*\.bak.*после удаления/i);
      assert.equal(readFileSync(profile, "utf8"), managed);
      assert.equal(readFileSync(backup, "utf8"), original);
    }
    assert.deepEqual(seenPaths.slice(start), []);
    const saved = join(mkdtempSync(join(home, "recovery-")), "original.toml");
    renameSync(backup, saved);
    const removed = await runCli(home, "uninstall");
    assert.equal(removed.code, 0, removed.stderr);
    assert.ok(!existsSync(profile));
    renameSync(saved, profile);
    assert.equal(readFileSync(profile, "utf8"), original);
    const installed = await runCli(home, "install");
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(readFileSync(backup, "utf8"), original);
    const clean = await runCli(home, "uninstall");
    assert.equal(clean.code, 0, clean.stderr);
    assert.equal(readFileSync(profile, "utf8"), original);
    assert.ok(!existsSync(backup));
  } finally { rmSync(home, {recursive:true, force:true}); }
});

test("install and uninstall reject added, missing or replaced profile backups", async () => {
  for (const original of [null, 'model = "before"\n']) {
    const home = mkdtempSync(join(tmpdir(), "tp-backup-check-"));
    const profile = join(home, "tokenplan.config.toml");
    const backup = `${profile}.bak`;
    revoked.length = 0;
    try {
      if (original) writeFileSync(profile, original);
      assert.equal((await runCli(home, "install")).code, 0);
      const managed = readFileSync(profile, "utf8");
      if (original) {
        rmSync(backup);
        assert.notEqual((await runCli(home, "uninstall")).code, 0);
      }
      writeFileSync(backup, "# foreign");
      for (const action of ["install", "uninstall"]) {
        assert.notEqual((await runCli(home, action)).code, 0);
        assert.equal(readFileSync(profile, "utf8"), managed);
        assert.equal(readFileSync(backup, "utf8"), "# foreign");
        assert.deepEqual(revoked, []);
      }
      if (original) writeFileSync(backup, original); else rmSync(backup);
      assert.equal((await runCli(home, "uninstall")).code, 0);
      assert.equal(existsSync(profile) ? readFileSync(profile, "utf8") : null, original);
    } finally { rmSync(home, {recursive:true, force:true}); }
  }
});

test("Windows read-only credential must stop uninstall before revoking the device", {skip: process.platform !== "win32"}, async () => {
  const home = mkdtempSync(join(tmpdir(), "tp-readonly-key-"));
  const key = join(home, "tokenplan", "credential.json");
  const attrib = join(process.env.SystemRoot!, "System32", "attrib.exe");
  revoked.length = 0;
  rejectDuplicateRevoke = true;
  try {
    assert.equal((await runCli(home, "install")).code, 0);
    const before = seenPaths.length;
    execFileSync(attrib, ["+R", key]);
    try {
      assert.notEqual((await runCli(home, "uninstall")).code, 0);
      assert.deepEqual(seenPaths.slice(before).filter(p => p.startsWith("DELETE ")), []);
      assert.deepEqual(revoked, []);
    } finally { execFileSync(attrib, ["-R", key]); }
    assert.equal((await runCli(home, "uninstall")).code, 0);
    assert.deepEqual(revoked, ["424242"]);
    assert.ok(!existsSync(key));
  } finally {
    rejectDuplicateRevoke = false;
    rmSync(home, {recursive:true, force:true});
  }
});

test("repeat installation uses one device, failed revocation is retryable, pasted key is never revoked", async () => {
  const home = mkdtempSync(join(tmpdir(), "tp-device-lifecycle-"));
  const start = seenPaths.length;
  revoked.length = 0;
  try {
    for (let i = 0; i < 2; i++) {
      const result = await runCli(home, "install");
      assert.equal(result.code, 0, result.stderr);
    }
    assert.equal(seenPaths.slice(start).filter(p => p === "POST /api/client/device/start").length, 1);
    revokeUnavailable = true;
    const failed = await runCli(home, "uninstall");
    assert.notEqual(failed.code, 0);
    assert.ok(!failed.stderr.includes(API_KEY));
    assert.ok(existsSync(join(home, "tokenplan", "credential.json")));
    assert.equal((await runCli(home, "doctor")).code, 0);
    revokeUnavailable = false;
    const key = join(home, "tokenplan", "credential.json");
    const original = readFileSync(key);
    revokeUnconfirmed = true;
    try {
      assert.notEqual((await runCli(home, "uninstall")).code, 0);
      assert.ok(readFileSync(key).equals(original), "a retry needs the original device ID and key");
      assert.equal((await runCli(home, "doctor")).code, 0);
    } finally { revokeUnconfirmed = false; }
    assert.equal((await runCli(home, "uninstall")).code, 0);
    assert.deepEqual(revoked, ["424242"]);
    assert.equal((await runCliEnv(home, ["install", "--paste"], {}, API_KEY + "\n")).code, 0);
    assert.equal((await runCli(home, "uninstall")).code, 0);
    assert.deepEqual(revoked, ["424242"]);
  } finally {
    revokeUnavailable = false;
    rmSync(home, { recursive: true, force: true });
  }
});

test("failed reinstall preserves the previously working credential", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-reinstall-"));
  try {
    assert.equal((await runCli(home, "install")).code, 0);
    const credentialPath = join(home, "tokenplan", "credential.json");
    const before = readFileSync(credentialPath, "utf8");

    modelsReject = true;
    const failed = await runCli(home, "install");
    assert.notEqual(failed.code, 0);
    assert.equal(readFileSync(credentialPath, "utf8"), before, "pre-existing credential must survive a failed reinstall");
    const auth = await runCli(home, "auth");
    assert.equal(auth.code, 0, auth.stderr);
    assert.equal(auth.stdout.trim(), API_KEY);
  } finally {
    modelsReject = false;
    rmSync(home, { recursive: true, force: true });
  }
});

test("install --paste with a rejected key preserves the previous credential and profile", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-paste-bad-"));
  try {
    assert.equal((await runCli(home, "install")).code, 0);
    const credentialPath = join(home, "tokenplan", "credential.json");
    const profilePath = join(home, "tokenplan.config.toml");
    const credBefore = readFileSync(credentialPath, "utf8");
    const profBefore = readFileSync(profilePath, "utf8");

    modelsReject = true;
    const failed = await runCliEnv(home, ["install", "--paste"], {}, "wrong-key\n");
    assert.notEqual(failed.code, 0);
    assert.equal(readFileSync(credentialPath, "utf8"), credBefore);
    assert.equal(readFileSync(profilePath, "utf8"), profBefore);
  } finally {
    modelsReject = false;
    rmSync(home, { recursive: true, force: true });
  }
});

test("uninstall preserves unmanaged profile and unrelated files before and after install", async () => {
  const home = mkdtempSync(join(tmpdir(), "tp-owner-"));
  try {
    const profile = join(home, "tokenplan.config.toml");
    const foreign = join(home, "tokenplan", "personal-notes.txt");
    mkdirSync(join(home, "tokenplan"));
    writeFileSync(foreign, "keep");
    writeFileSync(profile, 'model = "custom"\n');
    for (const command of ["uninstall", "install", "uninstall"]) {
      const result = await runCli(home, command);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(readFileSync(foreign, "utf8"), "keep");
      if (command === "uninstall") assert.equal(readFileSync(profile, "utf8"), 'model = "custom"\n');
    }
  } finally { rmSync(home, {recursive: true, force: true}); }
});

test("Windows HUD write failure rolls back provider, catalog, login and usage prompt", {skip: process.platform !== "win32"}, async () => {
  const home = mkdtempSync(join(tmpdir(), "tp-hud-failure-"));
  try {
    const config = join(home, "config.toml");
    const profile = join(home, "tokenplan.config.toml");
    const tokenplan = join(home, "tokenplan");
    mkdirSync(tokenplan);
    writeFileSync(join(tokenplan, "hud"), "not a directory");
    writeFileSync(config, 'model = "native"\n');
    writeFileSync(profile, 'model = "existing"\n');
    writeFileSync(join(tokenplan, "models.json"), "old catalog");
    writeFileSync(join(tokenplan, "credential.json"), "old credential");
    revoked.length = 0;
    const result = await runCliEnv(home, ["install"], { TOKENPLAN_SETUP_REPORT: "1" });
    assert.notEqual(result.code, 0, "HUD write failure must not report install success");
    assert.match(result.stderr, /^TOKENPLAN_SETUP=HUD_FAILED$/m);
    assert.deepEqual(revoked, ["424242"]);
    assert.equal(readFileSync(config, "utf8"), 'model = "native"\n');
    assert.equal(readFileSync(profile, "utf8"), 'model = "existing"\n');
    assert.equal(readFileSync(join(tokenplan, "models.json"), "utf8"), "old catalog");
    assert.equal(readFileSync(join(tokenplan, "credential.json"), "utf8"), "old credential");
    assert.ok(!existsSync(join(home, "prompts", "tokenplanusage.md")));
    assert.ok(!existsSync(`${profile}.bak`));
    assert.ok(!existsSync(`${config}.bak-tokenplan`));
  } finally { rmSync(home, {recursive: true, force: true}); }
});

test("invalid Desktop TOML on upgrade preserves catalog, profile, credentials and pre-install backups", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-upgrade-"));
  const previousModel = modelId;
  try {
    assert.equal((await runCli(home, "install")).code, 0);
    const config = join(home, "config.toml");
    const profile = join(home, "tokenplan.config.toml");
    writeFileSync(config, "model = [[[\n");
    writeFileSync(profile, 'model = "custom-before-upgrade"\n');
    const files = [config, profile, join(home, "tokenplan", "models.json"), join(home, "tokenplan", "credential.json")];
    const before = files.map(file => ({file, bytes: readFileSync(file)}));
    modelId = "new-version-model";
    revoked.length = 0;
    const failed = await runCli(home, "install");
    assert.notEqual(failed.code, 0);
    assert.deepEqual(revoked, [], "a failed upgrade must not revoke the existing device");
    for (const {file, bytes} of before) assert.ok(readFileSync(file).equals(bytes), `modified ${file}`);
    assert.ok(!existsSync(`${profile}.bak`));
    assert.ok(!existsSync(`${config}.bak-tokenplan`));
  } finally {
    modelId = previousModel;
    rmSync(home, { recursive: true, force: true });
  }
});

test("failed reinstall does not revoke the existing credential", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-restore-"));
  revoked.length = 0;
  try {
    assert.equal((await runCli(home, "install")).code, 0);
    const credentialPath = join(home, "tokenplan", "credential.json");
    const before = readFileSync(credentialPath, "utf8");
    writeFileSync(join(home, "tokenplan.config.toml"), "model_provider = [[[\n");
    const failed = await runCli(home, "install");
    assert.notEqual(failed.code, 0, failed.stdout);
    assert.deepEqual(revoked, [], "reuse does not create or revoke any device");
    assert.equal(readFileSync(credentialPath, "utf8"), before, "previous working credential must be restored");
    const auth = await runCli(home, "auth");
    assert.equal(auth.code, 0, auth.stderr);
    assert.equal(auth.stdout.trim(), API_KEY);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install writes no SessionStart hook; refresh rewrites the catalog file", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-refresh-"));
  try {
    assert.equal((await runCli(home, "install")).code, 0);
    const profile = parseProfile(readFileSync(join(home, "tokenplan.config.toml"), "utf8")) as Record<string, any>;
    assert.equal(profile.hooks, undefined);
    modelId = "tp-model-3";
    const res = await runCli(home, "refresh");
    assert.equal(res.code, 0, res.stderr);
    assert.ok(readFileSync(join(home, "tokenplan", "models.json"), "utf8").includes("tp-model-3"), "refresh must rewrite the catalog in the installed home");
  } finally {
    modelId = "tp-model-1";
    rmSync(home, { recursive: true, force: true });
  }
});

test("Desktop install adds only the provider table; uninstall removes only it", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-desktop-"));
  const path = join(home, "config.toml");
  try {
    writeFileSync(path, 'model_provider = "original"\n');
    const installed = await runCliEnv(home, ["install", "--paste"], {}, API_KEY + "\n");
    assert.equal(installed.code, 0, installed.stderr);
    const config = parseProfile(readFileSync(path, "utf8")) as Record<string, any>;
    assert.equal(config.model_provider, "original", "native default must stay untouched");
    assert.equal(config.model_catalog_json, undefined);
    assert.equal(config.hooks, undefined);
    assert.equal(config.model_providers.tokenplan.model_catalog_url, `${apiBase}/v1/codex/models`);
    // Desktop writes this selection after "Gateway or custom provider" login.
    // Replacing the installer must not send the user back to ChatGPT sign-in.
    writeFileSync(path, 'web_search = "cached"\n' + readFileSync(path, "utf8")
      .replace('model_provider = "original"', 'model_provider = "tokenplan"'));
    const updated = await runCli(home, "install");
    assert.equal(updated.code, 0, updated.stderr);
    const reloaded = parseProfile(readFileSync(path, "utf8"));
    assert.equal(reloaded.model_provider, "tokenplan");
    assert.equal(reloaded.web_search, "cached");
    const removed = await runCli(home, "uninstall");
    assert.equal(removed.code, 0, removed.stderr);
    const after = parseProfile(readFileSync(path, "utf8")) as Record<string, any>;
    assert.equal(after.model_providers, undefined);
    assert.equal(after.model_provider, "original");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Desktop uninstall restores only still-owned settings", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-restore-desktop-"));
  const path = join(home, "config.toml");
  const original = 'model_provider = "original"\nmodel_catalog_json = "original.json"\n';
  try {
    writeFileSync(path, original);
    const installed = await runCliEnv(home, ["install", "--paste", "--no-hook"], {}, API_KEY + "\n");
    assert.equal(installed.code, 0, installed.stderr);
    writeFileSync(path, readFileSync(path, "utf8") + '\n[mcp_servers.after_install]\ncommand = "example"\n');
    const removed = await runCli(home, "uninstall");
    assert.equal(removed.code, 0, removed.stderr);
    const config = parseProfile(readFileSync(path, "utf8"));
    assert.equal(config.model_provider, "original");
    assert.equal(config.model_catalog_json, "original.json");
    assert.equal(config.model_providers, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(config.mcp_servers)), { after_install: { command: "example" } });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Desktop uninstall keeps a later provider selection and its catalog", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-switch-desktop-"));
  const path = join(home, "config.toml");
  try {
    writeFileSync(path, 'model_provider = "original"\nmodel_catalog_json = "original.json"\n');
    const installed = await runCliEnv(home, ["install", "--paste", "--no-hook"], {}, API_KEY + "\n");
    assert.equal(installed.code, 0, installed.stderr);
    // Install must not touch the pre-existing top-level keys at all.
    const afterInstall = parseProfile(readFileSync(path, "utf8")) as Record<string, any>;
    assert.equal(afterInstall.model_provider, "original");
    assert.equal(afterInstall.model_catalog_json, "original.json");
    writeFileSync(path, readFileSync(path, "utf8")
      .replace(/^model_provider = .*$/m, 'model_provider = "later"')
      .replace(/^model_catalog_json = .*$/m, 'model_catalog_json = "my-tokenplan-notes.json"')
      + '\n[model_providers.later]\nname = "Later"\n');
    const removed = await runCli(home, "uninstall");
    assert.equal(removed.code, 0, removed.stderr);
    const config = parseProfile(readFileSync(path, "utf8"));
    assert.equal(config.model_provider, "later");
    assert.equal(config.model_catalog_json, "my-tokenplan-notes.json");
    assert.deepEqual(JSON.parse(JSON.stringify(config.model_providers)), { later: { name: "Later" } });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("repeat installation without an original config cannot restore a dangling provider on uninstall", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-empty-desktop-"));
  const config = join(home, "config.toml");
  try {
    assert.equal((await runCliEnv(home, ["install", "--paste"], {}, API_KEY + "\n")).code, 0);
    writeFileSync(config, 'model = "native"\n' + readFileSync(config, "utf8"));
    for (const command of ["install", "uninstall"]) {
      const result = await runCli(home, command);
      assert.equal(result.code, 0, result.stderr);
    }
    assert.equal(parseProfile(readFileSync(config, "utf8")).model, "native");
    assert.equal(parseProfile(readFileSync(config, "utf8")).model_providers, undefined);
    assert.ok(!existsSync(`${config}.bak-tokenplan`));
    assert.ok(!existsSync(join(home, "tokenplan", "credential.json")));
  } finally { rmSync(home, {recursive:true, force:true}); }
});

// РИСК: реальная CLI опубликованного RC, но вход и каталог на loopback;
// это не запуск Inno, не реестр Windows и не проверка видимой панели.
for (const interrupted of [false, true]) test(interrupted
  ? "published RC: resume after interruption between profile files without overwriting a user's changes"
  : "published RC reinstalled without an original config upgrades in place and leaves no dead auth on removal", {
  skip: !process.env.TOKENPLAN_RC_CLI,
}, async () => {
  const rc = readFileSync(process.env.TOKENPLAN_RC_CLI!);
  assert.equal(createHash("sha256").update(rc).digest("hex"), "2fb677c555c5b77ad82d94dbbf82b194b22fc7a4212b1fe79a4db2b26adafda7");
  const base = mkdtempSync(join(tmpdir(), "tp-rc-upgrade-"));
  const home = join(base, "Профиль с пробелами");
  const config = join(home, "config.toml");
  const credential = join(home, "tokenplan", "credential.json");
  const dist = join(base, "app", "plugins", "codex-desktop-tokenplan", "dist");
  const cli = join(dist, "cli.js");
  const run = (action: string) => runCliEnv(home, [action], {}, "", cli);
  const start = seenPaths.length;
  revoked.length = 0;
  try {
    mkdirSync(home);
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "package.json"), '{"type":"module"}');
    writeFileSync(cli, rc);
    if (process.platform === "win32") {
      cpSync(fileURLToPath(new URL("../plugins/codex-desktop-tokenplan/dist/hud/codex-hud.exe", import.meta.url)), join(dist, "hud", "codex-hud.exe"));
    }
    for (let i = 0; i < 2; i++) {
      const installed = await run("install");
      assert.equal(installed.code, 0, installed.stderr);
    }
    assert.match(readFileSync(`${config}.bak-tokenplan`, "utf8"), /model_providers\.tokenplan/);
    const key = readFileSync(credential);
    const before = readFileSync(config, "utf8");
    writeFileSync(config, 'model = "native"\n' + before);
    cpSync(CLI, cli);
    if (interrupted) {
      const current = readFileSync(config, "utf8");
      assert.doesNotMatch(current, /supports_websockets/);
      const stopped = await runCliEnv(home, ["install"], { TOKENPLAN_REQUIRE_PROFILE: "1", NODE_OPTIONS: interruptProfile }, "", cli);
      assert.equal(stopped.code, 86, stopped.stderr);
      assert.match(readFileSync(join(home, "tokenplan.config.toml"), "utf8"), /supports_websockets = false/);
      assert.equal(readFileSync(config, "utf8"), current);
      const modified = current.replace(/^name = .*$/m, 'name = "Manual"');
      assert.notEqual(current, modified);
      writeFileSync(config, modified);
      const refused = await runCliEnv(home, ["install"], { TOKENPLAN_REQUIRE_PROFILE: "1" }, "", cli);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /provider was modified/);
      assert.equal(readFileSync(config, "utf8"), modified);
      writeFileSync(config, current);
    }
    const upgraded = await runCliEnv(home, ["install"], { TOKENPLAN_REQUIRE_PROFILE: "1" }, "", cli);
    assert.equal(upgraded.code, 0, upgraded.stderr);
    assert.ok(readFileSync(credential).equals(key), "upgrade replaced the connected device");
    assert.equal(seenPaths.slice(start).filter(path => path === "POST /api/client/device/start").length, 1);
    assert.deepEqual(revoked, []);
    assert.match(readFileSync(config, "utf8"), /supports_websockets = false/);
    const removed = await run("uninstall");
    assert.equal(removed.code, 0, removed.stderr);
    assert.deepEqual(revoked, ["424242"]);
    assert.equal(parseProfile(readFileSync(config, "utf8")).model, "native");
    assert.equal(parseProfile(readFileSync(config, "utf8")).model_providers, undefined);
    assert.ok(!existsSync(`${config}.bak-tokenplan`));
    assert.ok(!existsSync(credential));
  } finally { rmSync(base, { recursive: true, force: true, maxRetries: 5 }); }
});

// РИСК: прерывание после записи одного файла, с тестовым сервером вместо
// браузера. Исходные пользовательские профили и CLI — настоящие файлы.
for (const stage of ["backup", "profile"]) test(`interrupted first install after ${stage} preserves the original Desktop provider and the original CLI profile`, async t => {
  const home = mkdtempSync(join(tmpdir(), "tp-first-interrupt-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const config = join(home, "config.toml"), profile = join(home, "tokenplan.config.toml");
  const desktop = 'model = "native"\n[model_providers.tokenplan]\nname = "Original provider"\n';
  const prior = 'model = "original profile"\n';
  writeFileSync(config, desktop);
  writeFileSync(profile, prior);
  const start = seenPaths.length;
  const stopped = await runCliEnv(home, ["install"], { NODE_OPTIONS: interruptProfile, TEST_STOP_AFTER_BACKUP: stage === "backup" ? "1" : "0" });
  assert.equal(stopped.code, 86, stopped.stderr);
  assert.equal(readFileSync(config, "utf8"), desktop);
  if (stage === "backup") {
    assert.equal(readFileSync(profile, "utf8"), prior);
    assert.equal(readFileSync(profile + ".bak", "utf8"), prior);
    writeFileSync(profile, 'model = "edited"\n');
    assert.notEqual((await runCli(home, "install")).code, 0);
    assert.equal(readFileSync(profile + ".bak", "utf8"), prior);
    writeFileSync(profile, prior);
    writeFileSync(profile + ".bak", "foreign");
    assert.notEqual((await runCli(home, "install")).code, 0);
    assert.equal(readFileSync(profile + ".bak", "utf8"), "foreign");
    writeFileSync(profile + ".bak", prior);
  } else assert.match(readFileSync(profile, "utf8"), /supports_websockets = false/);
  const resumed = await runCli(home, "install");
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(readFileSync(`${config}.bak-tokenplan`, "utf8"), desktop);
  assert.equal(JSON.parse(readFileSync(join(home, "tokenplan/credential.json"), "utf8")).pending_profile_backup, undefined);
  const removed = await runCli(home, "uninstall");
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(readFileSync(profile, "utf8"), prior);
  assert.deepEqual(parseProfile(readFileSync(config, "utf8")), parseProfile(desktop));
  assert.equal(seenPaths.slice(start).filter(path => path === "POST /api/client/device/start").length, 1);
  assert.equal(seenPaths.slice(start).filter(path => path.startsWith("DELETE ")).length, 1);
});

// РИСК: шлюз и выбор пользователя имитируются локально. Проверяем настоящий CLI,
// сохранённые файлы и отсутствие открытия браузера или запросов к сервису.
test("Windows login keeps a working session and requires explicit approval after two denials", async t => {
  const home = mkdtempSync(join(tmpdir(), "tp-reconnect-"));
  t.after(() => {
    deniedDevice = "none";
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  const interactive = {
    NODE_OPTIONS: "--import=" + new URL("./fixtures/windows-login-prompt.mjs", import.meta.url).href,
    TOKENPLAN_NO_BROWSER: "0", TOKENPLAN_SETUP_INTERACTIVE: "1", TOKENPLAN_SETUP_REPORT: "1",
    TOKENPLAN_REQUIRE_PROFILE: "0", TEST_LOGIN_CHOICE: "2",
  };
  const install = async (extra: Record<string, string> = {}) => {
    const result = await runCliEnv(home, ["install"], { ...interactive, ...extra });
    assert.doesNotMatch(result.stdout + result.stderr, /USER1|dev-code-1|\/device\?|tp-test-key|old-test-key/);
    return result;
  };
  const profile = join(home, "tokenplan.config.toml");
  const credential = join(home, "tokenplan/credential.json");
  writeFileSync(profile, 'model = "original"\n');
  const first = await install();
  assert.equal(first.code, 1);
  assert.match(first.stderr, /TOKENPLAN_SETUP=LOGIN_DENIED/);
  assert.equal(tokenPolls, 0);
  assert.equal(existsSync(credential), false);
  assert.equal((await install({ TEST_LOGIN_CHOICE: "0" })).code, 0);
  interactive.TOKENPLAN_REQUIRE_PROFILE = "1";
  const start = seenPaths.length;
  const saved = readFileSync(credential, "utf8");
  assert.equal((await install()).code, 0);
  assert.equal(readFileSync(credential, "utf8"), saved);
  deniedDevice = "catalog";
  assert.match((await install()).stderr, /TOKENPLAN_SETUP=CREDENTIAL_INVALID/);
  deniedDevice = "both";
  assert.match((await install({ TOKENPLAN_SETUP_INTERACTIVE: "0" })).stderr, /TOKENPLAN_SETUP=CREDENTIAL_INVALID/);
  assert.equal(seenPaths.slice(start).includes("POST /api/client/device/start"), false);
  const originalProfile = readFileSync(profile, "utf8");
  const old = JSON.stringify({ ...JSON.parse(saved), api_key: "old-test-key", token_id: "777" });
  writeFileSync(credential, old);
  for (const [choice, reason] of [["2", "LOGIN_DENIED"], ["1", "BROWSER_FAILED"]] as const) {
    deniedDevice = "both";
    const rejected = await install({ TEST_LOGIN_CHOICE: choice });
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, new RegExp("TOKENPLAN_SETUP=" + reason));
    assert.equal(readFileSync(credential, "utf8"), old);
    assert.equal(readFileSync(profile, "utf8"), originalProfile);
  }
  assert.equal(seenPaths.slice(start).includes("POST /api/client/device/token"), false);
  deniedDevice = "both";
  const retried = await install({ TEST_LOGIN_CHOICE: "0" });
  assert.equal(retried.code, 0, retried.stderr);
  assert.equal(JSON.parse(readFileSync(credential, "utf8")).api_key, API_KEY);
  assert.equal(seenPaths.slice(start).some(p => p.startsWith("DELETE ")), false);
  assert.equal((await runCli(home, "uninstall")).code, 0);
  assert.equal(readFileSync(profile, "utf8"), 'model = "original"\n');
});

test("resuming an interrupted Windows login requires two confirmed denials before replacing the key", async t => {
  const home = mkdtempSync(join(tmpdir(), "tp-revoked-interrupt-"));
  t.after(() => {
    deniedDevice = "none";
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  const profile = join(home, "tokenplan.config.toml");
  writeFileSync(profile, 'model = "original"\n');
  const stopped = await runCliEnv(home, ["install"], { NODE_OPTIONS: interruptProfile, TEST_STOP_AFTER_BACKUP: "1" });
  assert.equal(stopped.code, 86, stopped.stderr);
  const resume = { TOKENPLAN_RESUME_LOGIN: "1" };
  const start = seenPaths.length;
  deniedDevice = "catalog";
  assert.notEqual((await runCliEnv(home, ["install"], resume)).code, 0);
  deniedDevice = "both";
  assert.notEqual((await runCli(home, "install")).code, 0);
  assert.equal(seenPaths.slice(start).includes("POST /api/client/device/start"), false);
  const retried = await runCliEnv(home, ["install"], resume);
  assert.equal(retried.code, 0, retried.stderr);
  assert.equal(seenPaths.slice(start).filter(p => p === "POST /api/client/device/start").length, 1);
  assert.equal(seenPaths.slice(start).some(p => p.startsWith("DELETE ")), false);
  assert.equal((await runCli(home, "uninstall")).code, 0);
  assert.equal(readFileSync(profile, "utf8"), 'model = "original"\n');
});

test("Desktop updates and uninstall keep manual changes to the installed provider", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-edited-desktop-"));
  const path = join(home, "config.toml");
  try {
    writeFileSync(path, 'model_provider = "original"\n');
    const installed = await runCliEnv(home, ["install", "--paste", "--no-hook"], {}, API_KEY + "\n");
    assert.equal(installed.code, 0, installed.stderr);
    const config = readFileSync(path, "utf8");
    for (const edited of [config.replace(/^name = .*$/m, 'name = "Edited provider"'), config.replace(/^supports_websockets = false$/m, "")]) {
      assert.notEqual(edited, config);
      writeFileSync(path, edited);
      for (const command of ["uninstall", "install"]) {
        const result = await runCli(home, command);
        assert.notEqual(result.code, 0, `${command} accepted a modified provider`);
        assert.match(result.stderr, /provider was modified/);
        assert.equal(readFileSync(path, "utf8"), edited);
        assert.ok(existsSync(join(home, "tokenplan", "credential.json")));
        assert.ok(existsSync(join(home, "config.toml.bak-tokenplan")));
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Desktop uninstall fails safely when current TOML cannot be read", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-invalid-desktop-"));
  const path = join(home, "config.toml");
  try {
    const original = 'model_provider = "original"\n';
    const invalid = 'broken = [[[';
    writeFileSync(path, original);
    const installed = await runCliEnv(home, ["install", "--paste", "--no-hook"], {}, API_KEY + "\n");
    assert.equal(installed.code, 0, installed.stderr);
    writeFileSync(path, invalid);
    assert.notEqual((await runCli(home, "uninstall")).code, 0);
    assert.equal(readFileSync(path, "utf8"), invalid);
    assert.equal(readFileSync(join(home, "config.toml.bak-tokenplan"), "utf8"), original);
    assert.ok(existsSync(join(home, "tokenplan.config.toml")));
    assert.ok(existsSync(join(home, "tokenplan", "credential.json")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

for (const backup of ["tokenplan.config.toml.bak", "config.toml.bak-tokenplan"]) {
  test(`first install preserves conflicting ${backup} and the current profile`, async () => {
    const home = mkdtempSync(join(tmpdir(), "tp-conflict-"));
    try {
      const profile = join(home, "tokenplan.config.toml");
      writeFileSync(profile, 'model = "current"\n');
      writeFileSync(join(home, backup), 'model = "other"\n');
      const start = seenPaths.length;
      assert.notEqual((await runCli(home, "install")).code, 0);
      assert.deepEqual(seenPaths.slice(start), []);
      assert.equal(readFileSync(profile, "utf8"), 'model = "current"\n');
      assert.equal(readFileSync(join(home, backup), "utf8"), 'model = "other"\n');
    } finally { rmSync(home, {recursive:true, force:true}); }
  });
}

test("uninstall restores the pre-existing profile from backup", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-restore-profile-"));
  const profilePath = join(home, "tokenplan.config.toml");
  const original = 'model_provider = "openai"\n';
  try {
    writeFileSync(profilePath, original);
    assert.equal((await runCli(home, "install")).code, 0);
    assert.ok(readFileSync(profilePath, "utf8").includes("tokenplan"), "install replaces the profile");
    assert.equal(readFileSync(join(home, "tokenplan.config.toml.bak"), "utf8"), original, "backup holds the pre-install profile");
    const removed = await runCli(home, "uninstall");
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(readFileSync(profilePath, "utf8"), original, "uninstall must return the original profile content");
    assert.equal(existsSync(join(home, "tokenplan.config.toml.bak")), false);
    assert.equal(existsSync(join(home, "tokenplan")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reinstall does not overwrite the pre-install profile backup", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-reinstall-"));
  const profilePath = join(home, "tokenplan.config.toml");
  const original = 'model_provider = "openai"\n';
  try {
    writeFileSync(profilePath, original);
    assert.equal((await runCli(home, "install")).code, 0);
    assert.equal((await runCli(home, "install")).code, 0, "second install (re-auth) must succeed");
    assert.equal(readFileSync(join(home, "tokenplan.config.toml.bak"), "utf8"), original, "backup must still hold the pre-plugin original");
    assert.equal((await runCli(home, "uninstall")).code, 0);
    assert.equal(readFileSync(profilePath, "utf8"), original, "uninstall after reinstall must return the original profile");
    assert.equal(existsSync(join(home, "tokenplan.config.toml.bak")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("doctor fails loudly on missing credential, invalid TOML and wrong provider", async () => {
  const homes: string[] = [];
  const freshHome = () => {
    const h = mkdtempSync(join(tmpdir(), "tokenplan-codex-doctor-"));
    homes.push(h);
    return h;
  };
  try {
    const noCred = await runCli(freshHome(), "doctor");
    assert.notEqual(noCred.code, 0);
    assert.match(noCred.stdout, /FAIL credential/);

    const badTomlHome = freshHome();
    assert.equal((await runCli(badTomlHome, "install")).code, 0);
    writeFileSync(join(badTomlHome, "tokenplan.config.toml"), "model_provider = [[[\n");
    const badToml = await runCli(badTomlHome, "doctor");
    assert.notEqual(badToml.code, 0);
    assert.match(badToml.stdout, /FAIL profile/);

    const wrongHome = freshHome();
    assert.equal((await runCli(wrongHome, "install")).code, 0);
    const profilePath = join(wrongHome, "tokenplan.config.toml");
    writeFileSync(profilePath, readFileSync(profilePath, "utf8").replace('model_provider = "tokenplan"', 'model_provider = "openai"'));
    const wrong = await runCli(wrongHome, "doctor");
    assert.notEqual(wrong.code, 0);
    assert.match(wrong.stdout, /does not select provider tokenplan/);
  } finally {
    for (const h of homes) rmSync(h, { recursive: true, force: true });
  }
});

test("install surfaces device_limit immediately instead of polling to the deadline", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-limit-"));
  deviceLimit = true;
  try {
    const started = Date.now();
    const res = await runCli(home, "install");
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /Достигнут лимит устройств/);
    assert.ok(Date.now() - started < 20_000, "must fail fast, not wait out the code TTL");
    assert.equal(existsSync(join(home, "tokenplan", "credential.json")), false);
  } finally {
    deviceLimit = false;
    rmSync(home, { recursive: true, force: true });
  }
});

test("install --paste trims the key, skips empty lines and never starts device flow", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-paste-"));
  const seenBefore = seenPaths.length;
  try {
    const res = await runCliEnv(home, ["install", "--paste"], {}, "\n   tp-test-key-123   \n");
    assert.equal(res.code, 0, res.stderr);
    const credential = JSON.parse(readFileSync(join(home, "tokenplan", "credential.json"), "utf8")) as Record<string, unknown>;
    assert.equal(credential.api_key, API_KEY);
    assert.ok(!seenPaths.slice(seenBefore).some((p) => p.includes("/api/client/device/start")), "paste must not start device flow");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install --paste with immediate EOF fails and stores nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-paste-eof-"));
  try {
    const res = await runCliEnv(home, ["install", "--paste"], {}, "");
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /no api key was provided on stdin/);
    assert.equal(existsSync(join(home, "tokenplan", "credential.json")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("uninstall retries an ambiguous 401 and removes only managed files after external revocation", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-denied-"));
  const cfg = join(home, "config.toml");
  const key = join(home, "tokenplan", "credential.json");
  try {
    writeFileSync(cfg, 'web_search = "live"\nmodel_provider = "openai"\n');
    const install = await runCli(home, "install");
    assert.equal(install.code, 0, install.stderr);
    const before = [readFileSync(cfg), readFileSync(key)];
    denial = "delete";
    const failed = await runCli(home, "uninstall");
    assert.notEqual(failed.code, 0);
    assert.deepEqual([readFileSync(cfg), readFileSync(key)], before);
    denial = "both";
    const removed = await runCliEnv(home, ["uninstall"], { TOKENPLAN_SETUP_REPORT: "1" });
    assert.equal(removed.code, 0, removed.stderr);
    assert.match(removed.stderr, /^Tokenplan: .*больше не принимает ключ/m);
    assert.match(removed.stderr, /^TOKENPLAN_SETUP=DEVICE_INACTIVE$/m);
    assert.ok(!(removed.stdout + removed.stderr).includes(API_KEY));
    assert.ok(!existsSync(key));
    assert.match(readFileSync(cfg, "utf8"), /web_search\s*=\s*"live"/);
    assert.doesNotMatch(readFileSync(cfg, "utf8"), /model_providers\.tokenplan/);
    assert.equal((await runCli(home, "uninstall")).code, 0);
  } finally {
    denial = "none";
    rmSync(home, { recursive: true, force: true });
  }
});
