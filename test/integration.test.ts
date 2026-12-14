import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseProfile } from "../src/profile.ts";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const API_KEY = "tp-test-key-123";

let server: Server;
let apiBase = "";
let tokenPolls = 0;
let modelsReject = false;
let gatewayDown = false;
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
        verification_url: `${apiBase}/approve?user_code=USER1`,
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
    if (req.method === "GET" && req.url === "/v1/models") {
      if (gatewayDown) {
        json(500, { error: "server_error" });
        return;
      }
      if (modelsReject || req.headers.authorization !== `Bearer ${API_KEY}`) {
        json(401, { error: "unauthorized" });
        return;
      }
      json(200, { data: [{ id: modelId, name: "Tokenplan One", context_length: 200_000 }] });
      return;
    }
    if (req.method === "GET" && req.url === "/api/client/usage") {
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
      revoked.push(decodeURIComponent(req.url.slice("/api/client/devices/".length)));
      json(200, {});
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

function runCliEnv(codexHome: string, args: string[], overrides: Record<string, string>, input = ""): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: codexHome, TOKENPLAN_API_URL: apiBase, TOKENPLAN_NO_BROWSER: "1", TOKENPLAN_NO_HOOK_TRUST: "1", TOKENPLAN_NO_UPDATE_CHECK: "1", ...overrides };
    delete env.TOKENPLAN_BASE_URL;
    delete env.TOKENPLAN_API_KEY;
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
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

test("install (device flow through a bare 429), usage, auth, mcp and uninstall", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-"));
  try {
    const installed = await runCli(home, "install");
    assert.equal(installed.code, 0, installed.stderr);
    assert.ok(!installed.stdout.includes(API_KEY), "install stdout must not contain the api key");
    assert.ok(!installed.stderr.includes(API_KEY), "install stderr must not contain the api key");
    assert.match(installed.stdout, /needs manual approval/);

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
    assert.equal(profile.model_catalog_json, catalogPath);
    const provider = (profile.model_providers as Record<string, Record<string, unknown>>).tokenplan!;
    assert.equal(provider.wire_api, "responses");
    assert.equal(provider.requires_openai_auth, false);
    assert.deepEqual(JSON.parse(JSON.stringify(provider.auth)), { command: "node", args: [CLI, "auth"] });

    const usage = await runCli(home, "usage");
    assert.equal(usage.code, 0, usage.stderr);
    assert.match(usage.stdout, /Неделя: 20% \(месячного лимита, потолок 50%\)/);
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
    assert.equal(existsSync(join(home, "tokenplan")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp server answers initialize, tools/list and tools/call usage", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-"));
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home, TOKENPLAN_API_URL: apiBase, TOKENPLAN_NO_BROWSER: "1", TOKENPLAN_NO_HOOK_TRUST: "1", TOKENPLAN_NO_UPDATE_CHECK: "1" };
  delete env.TOKENPLAN_BASE_URL;
  const child = spawn(process.execPath, [CLI, "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
  try {
    const installed = await runCli(home, "install");
    assert.equal(installed.code, 0, installed.stderr);
    const replies: Record<string, unknown>[] = [];
    let buffer = "";
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("mcp timed out")), 15_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line) continue;
          replies.push(JSON.parse(line) as Record<string, unknown>);
          if (replies.length >= 3) {
            clearTimeout(timer);
            resolve();
          }
        }
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tokenplan_usage", arguments: {} } })}\n`);
    await done;
    const init = replies.find((r) => r.id === 1)!.result as { serverInfo: { name: string } };
    assert.equal(init.serverInfo.name, "tokenplan");
    const tools = (replies.find((r) => r.id === 2)!.result as { tools: { name: string }[] }).tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ["tokenplan_usage", "tokenplan_doctor"],
    );
    const call = replies.find((r) => r.id === 3)!.result as { content: { text: string }[] };
    assert.match(call.content[0]!.text, /потолок 50%/);
    assert.ok(!call.content[0]!.text.includes(API_KEY));
  } finally {
    child.kill();
    rmSync(home, { recursive: true, force: true });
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
    assert.match(res.stderr, /timed out waiting for browser approval/);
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

test("failed reinstall after login restores the previous credential", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-restore-"));
  revoked.length = 0;
  try {
    assert.equal((await runCli(home, "install")).code, 0);
    const credentialPath = join(home, "tokenplan", "credential.json");
    const before = readFileSync(credentialPath, "utf8");
    writeFileSync(join(home, "tokenplan.config.toml"), "model_provider = [[[\n");
    const failed = await runCli(home, "install");
    assert.notEqual(failed.code, 0, failed.stdout);
    assert.deepEqual(revoked, ["424242"], "just-issued device must be revoked on post-login failure");
    assert.equal(readFileSync(credentialPath, "utf8"), before, "previous working credential must be restored");
    const auth = await runCli(home, "auth");
    assert.equal(auth.code, 0, auth.stderr);
    assert.equal(auth.stdout.trim(), API_KEY);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("generated SessionStart hook command refreshes the catalog in the installed home", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-hookcmd-"));
  const otherHome = mkdtempSync(join(tmpdir(), "tokenplan-codex-hookcmd-other-"));
  try {
    assert.equal((await runCli(home, "install")).code, 0);
    const profile = parseProfile(readFileSync(join(home, "tokenplan.config.toml"), "utf8")) as Record<string, any>;
    const command = String(profile.hooks.SessionStart[0].hooks[0].command);
    assert.match(command, /^node '[^']*cli\.js' refresh --hook --codex-home '[^']+'$/, "hook command shape");
    const tokens = [...command.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]!);
    modelId = "tp-model-3";
    const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(tokens[0]!, tokens.slice(1), {
        env: { ...process.env, CODEX_HOME: otherHome, TOKENPLAN_API_URL: apiBase, TOKENPLAN_NO_UPDATE_CHECK: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (c: string) => (stdout += c));
      child.stderr.on("data", (c: string) => (stderr += c));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(readFileSync(join(home, "tokenplan", "models.json"), "utf8").includes("tp-model-3"), "--codex-home must target the installed home, not the env default");
  } finally {
    modelId = "tp-model-1";
    rmSync(home, { recursive: true, force: true });
    rmSync(otherHome, { recursive: true, force: true });
  }
});

test("Desktop install adds the SessionStart hook to config.toml and uninstall removes it", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-hook-desktop-"));
  const path = join(home, "config.toml");
  try {
    writeFileSync(path, 'model_provider = "original"\n');
    const installed = await runCliEnv(home, ["install", "--paste"], {}, API_KEY + "\n");
    assert.equal(installed.code, 0, installed.stderr);
    const config = parseProfile(readFileSync(path, "utf8")) as Record<string, any>;
    const command = String(config.hooks.SessionStart[0].hooks[0].command);
    assert.match(command, /refresh --hook --codex-home/);
    const removed = await runCli(home, "uninstall");
    assert.equal(removed.code, 0, removed.stderr);
    const after = parseProfile(readFileSync(path, "utf8")) as Record<string, any>;
    assert.equal(after.hooks, undefined);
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

test("Desktop uninstall does not delete auth for an edited provider", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-edited-desktop-"));
  const path = join(home, "config.toml");
  try {
    writeFileSync(path, 'model_provider = "original"\n');
    const installed = await runCliEnv(home, ["install", "--paste", "--no-hook"], {}, API_KEY + "\n");
    assert.equal(installed.code, 0, installed.stderr);
    const edited = readFileSync(path, "utf8").replace(/^name = .*$/m, 'name = "Edited provider"');
    writeFileSync(path, edited);
    const result = await runCli(home, "uninstall");
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /provider was modified/);
    assert.equal(readFileSync(path, "utf8"), edited);
    assert.ok(existsSync(join(home, "tokenplan", "credential.json")));
    assert.ok(existsSync(join(home, "config.toml.bak-tokenplan")));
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
    assert.match(res.stderr, /device limit reached/);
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

function writeFakeCodex(mode: "ok" | "exit"): { dir: string; logPath: string; scriptPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "fake-codex-"));
  const logPath = join(dir, "log.jsonl");
  const scriptPath = join(dir, "fake-codex.mjs");
  const src = [
    'import { appendFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    'const log = (v) => appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(v) + "\\n");',
    'log({ event: "start", codexHome: process.env.CODEX_HOME ?? null });',
    'if (process.env.FAKE_CODEX_MODE === "exit") { log({ event: "exit" }); process.exit(1); }',
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "for await (const line of rl) {",
    "  if (!line.trim()) continue;",
    "  const msg = JSON.parse(line);",
    '  log({ event: "msg", method: msg.method ?? null, id: msg.id ?? null, params: msg.params ?? null });',
    '  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
    '  else if (msg.method === "hooks/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { hooks: [{ key: "C:\\\\x\\\\config.toml:session_start:0:0", trustedHash: "abc123hash", command: "node tokenplan refresh --hook" }] } }) + "\\n");',
    '  else if (msg.method === "config/value/write") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
    "}",
    "",
  ].join("\n");
  writeFileSync(scriptPath, src);
  return { dir, logPath, scriptPath };
}

test("install trusts the SessionStart hook through the app-server RPC", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-trust-"));
  const fake = writeFakeCodex("ok");
  try {
    const res = await runCliEnv(home, ["install"], {
      TOKENPLAN_NO_HOOK_TRUST: "0",
      TOKENPLAN_CODEX_COMMAND: process.execPath,
      TOKENPLAN_CODEX_ARGS: JSON.stringify([fake.scriptPath, "app-server"]),
      FAKE_CODEX_LOG: fake.logPath,
      FAKE_CODEX_MODE: "ok",
    });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Hook trust: trusted/);
    const events = readFileSync(fake.logPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
    const start = events.find((e) => e.event === "start");
    assert.equal(start?.codexHome, home, "trust RPC must run against the installed CODEX_HOME");
    const methods = events.map((e) => e.method);
    assert.ok(methods.indexOf("notifications/initialized") >= 0 && methods.indexOf("notifications/initialized") < methods.indexOf("hooks/list"), "initialized must precede hooks/list");
    const write = events.find((e) => e.method === "config/value/write");
    assert.ok(write, "config/value/write must be sent");
    assert.equal(write.params.keyPath, 'hooks.state."C:\\\\x\\\\config.toml:session_start:0:0"');
    assert.equal(write.params.value.trusted_hash, "abc123hash");
    assert.equal(write.params.mergeStrategy, "replace");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("install with an exiting fake codex falls back to the manual instruction", async () => {
  const home = mkdtempSync(join(tmpdir(), "tokenplan-codex-trust-exit-"));
  const fake = writeFakeCodex("exit");
  try {
    const res = await runCliEnv(home, ["install"], {
      TOKENPLAN_NO_HOOK_TRUST: "0",
      TOKENPLAN_CODEX_COMMAND: process.execPath,
      TOKENPLAN_CODEX_ARGS: JSON.stringify([fake.scriptPath, "app-server"]),
      FAKE_CODEX_LOG: fake.logPath,
      FAKE_CODEX_MODE: "exit",
    });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /needs manual approval/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(fake.dir, { recursive: true, force: true });
  }
});
