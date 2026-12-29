import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const invalid = { error: { type: "new_api_error", message: "private-message", code: "" } };
const choice = (button: number, reconnect = false) => ({
  NODE_OPTIONS: "--import=" + new URL("./fixtures/windows-login-prompt.mjs", import.meta.url).href,
  TOKENPLAN_NO_BROWSER: "0", TOKENPLAN_SETUP_INTERACTIVE: process.platform === "win32" ? "0" : "1",
  TOKENPLAN_REQUIRE_PROFILE: reconnect ? "1" : "0", TEST_LOGIN_CHOICE: String(button),
});

// РИСК: сервер и выбор в окне подтверждения локальные. Настоящие процессы
// CLI пользуются отдельным профилем, но не открывают сайт и не запускают HUD.
async function fixture(t: TestContext, paste = false) {
  const root = mkdtempSync(join(tmpdir(), "tp-session-"));
  const home = join(root, "profile one");
  const other = join(root, "other");
  mkdirSync(home);
  mkdirSync(other);
  const dir = join(home, "tokenplan");
  const key = join(dir, "credential.json");
  const marker = join(dir, "signed-out");
  const catalog = join(dir, "models.json");
  const profile = join(home, "tokenplan.config.toml");
  const desktop = join(home, "config.toml");
  const original = 'model = "native"\n';
  writeFileSync(profile, original);
  writeFileSync(desktop, original);
  const state = {
    issued: 0, denied: false, failModels: false, usageDenied: false, rejectRevoke: false,
    inactive: false, disconnect: false, revokeStatus: 0, onDelete: () => {}, onModels: (): void | Promise<void> => {}, expiry: false,
    events: [] as string[], revoke: [] as string[],
  };
  let base = "";
  const server = createServer(async (req, res) => {
    const reply = (data: unknown, status = 200) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    const action = req.method + " " + req.url;
    state.events.push(action);
    if (action === "POST /api/client/device/start") {
      return reply({ device_code: "private-code", user_code: "USER1",
        verification_url: base + "/device?user_code=USER1", expires_in: 30, interval: 1 });
    }
    if (action === "POST /api/client/device/token") {
      if (state.expiry) return reply({ error: "expired_token" }, 400);
      state.issued++;
      state.denied = false;
      return reply({ api_key: "session-key-" + state.issued, token_id: state.issued, device_label: "test" });
    }
    if (action === "GET /v1/models") {
      await state.onModels();
      if (state.denied) return reply(invalid, 401);
      if (state.failModels) return reply({ error: "private-message" }, 503);
      if (req.headers.authorization !== "Bearer session-key-" + state.issued) return reply({}, 401);
      return reply({ data: [{ id: "tp-" + state.issued, context_length: 100000 }] });
    }
    if (action.split("?")[0] === "GET /v1/codex/models") {
      if (req.headers.authorization !== "Bearer session-key-" + state.issued) return reply({}, 401);
      return reply({ models: [{ slug: "tp-" + state.issued, display_name: "Test", description: "Test",
        input_modalities: ["text"], supported_reasoning_levels: [], default_reasoning_level: null }] });
    }
    if (action === "GET /api/client/usage") return state.usageDenied ? reply(invalid, 401) : reply({});
    if (action.startsWith("DELETE /api/client/devices/")) {
      state.onDelete();
      state.revoke.push(req.url + " " + req.headers.authorization);
      if (state.disconnect) return res.destroy();
      if (state.revokeStatus) return reply({ error: "private-message" }, state.revokeStatus);
      if (state.rejectRevoke) return reply({ revoked: false, error: "private-message" });
      if (state.inactive) return reply(invalid, 401);
      return reply({ revoked: true });
    }
    return reply({}, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  const run = async (command: string, extra: NodeJS.ProcessEnv = {}, args: string[] = []) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env, CODEX_HOME: other, TOKENPLAN_NO_BROWSER: "1", TOKENPLAN_NO_HUD: "1",
      TOKENPLAN_NO_SHIM: "1", TOKENPLAN_NO_UPDATE_CHECK: "1", TOKENPLAN_API_URL: base,
      TOKENPLAN_REQUIRE_PROFILE: "0", TOKENPLAN_SETUP_REPORT: "0", ...extra,
    };
    delete env.TOKENPLAN_BASE_URL;
    delete env.TOKENPLAN_API_KEY;
    const code = await new Promise<number>((resolve, reject) => {
      const child = execFile(process.execPath, [cli, command, "--codex-home", home, ...args],
        { windowsHide: true, env, timeout: 25_000 }, (error, stdout, stderr) => {
          try {
            assert.doesNotMatch(stdout + stderr, /private-code|session-key-|private-message|USER1|\/device\?/);
            if (error && typeof error.code !== "number") throw error;
            resolve(error ? Number(error.code) : 0);
          } catch (e) { reject(e); }
        });
      child.stdin?.end(args.includes("--paste") ? "session-key-0\n" : "");
    });
    assert.equal(existsSync(join(other, "tokenplan")), false);
    return code;
  };
  assert.equal(await run("install", {}, paste ? ["--paste"] : []), 0);
  const files = [profile, desktop, profile + ".bak", desktop + ".bak-tokenplan"];
  if (process.platform === "win32") files.push(join(dir, "hud", "codex-hud.exe"));
  const installed = () => files.map(digest);
  return { run, state, key, catalog, marker, profile, desktop, original, installed, home };
}

test("real Codex app-server restarts after logout without a catalog and sees only the new account on login", {
  skip: !process.env.TOKENPLAN_REAL_CODEX_EXE,
}, async t => {
  const f = await fixture(t);
  const shim = fileURLToPath(new URL(process.platform === "win32" ? "../shim/codex.exe" : "../shim/codex", import.meta.url));
  // РИСК: используем app-server из Codex Desktop без графического окна и облачной учётной записи.
  const restart = async (expected: string[]) => {
    const app = spawn(shim, ["app-server", "--listen", "stdio://"], {
      cwd: f.home, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 25_000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: f.home, USERPROFILE: f.home,
        CODEX_HOME: f.home, GIT_ALLOW_PROTOCOL: "file", NO_PROXY: "127.0.0.1",
        HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1",
        TOKENPLAN_REAL_CODEX_EXE: process.env.TOKENPLAN_REAL_CODEX_EXE },
    });
    const closed = once(app, "close");
    const send = (o: object) => app.stdin.write(JSON.stringify(o) + "\n");
    try {
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "tokenplan_test", version: "1.0" } } });
      for await (const line of createInterface({ input: app.stdout })) {
        const reply = JSON.parse(line);
        if (reply.id === 1) {
          assert.ok(reply.result, "Codex could not initialize");
          send({ method: "initialized" });
          send({ id: 2, method: "model/list", params: {} });
        } else if (reply.id === 2) {
          assert.ok(reply.result, "Codex could not list models");
          const models: { model: string; isDefault: boolean }[] = reply.result.data;
          assert.ok(models.some(m => m.isDefault && !m.model.startsWith("tp-")));
          assert.deepEqual(models.filter(m => m.model.startsWith("tp-")).map(m => m.model), expected);
          return;
        }
      }
      assert.fail("Codex did not return model/list");
    } finally { app.stdin.end(); await closed; }
  };
  await restart(["tp-1"]);
  assert.equal(await f.run("logout"), 0);
  assert.equal(existsSync(f.catalog), false);
  for (const file of [f.profile, f.desktop]) assert.doesNotMatch(readFileSync(file, "utf8"), /model_catalog_json/);
  await restart([]);
  assert.equal(await f.run("login", choice(0)), 0);
  await restart(["tp-2"]);
});

test("logout, signed-out upgrade, Windows login and repeated login preserve Codex and the installed HUD", async t => {
  const f = await fixture(t);
  const installed = f.installed();
  const selector = { TOKENPLAN_EXPECT_CREDENTIAL_SHA256: digest(f.key) };
  assert.equal(await f.run("logout", selector), 0);
  assert.deepEqual(f.state.revoke, ["/api/client/devices/1 Bearer session-key-1"]);
  assert.equal(existsSync(f.key), false);
  assert.equal(existsSync(f.catalog), false);
  assert.equal(readFileSync(f.marker, "utf8"), "tokenplan-signed-out-v1\n");
  assert.deepEqual(f.installed(), installed);
  const n = f.state.events.length;
  assert.equal(await f.run("auth"), 1);
  assert.equal(await f.run("usage"), 1);
  assert.equal(await f.run("logout"), 0);
  assert.equal(await f.run("install", { TOKENPLAN_REQUIRE_PROFILE: "1" }), 0);
  assert.equal(f.state.events.length, n);
  assert.equal(existsSync(f.key), false);
  assert.equal(existsSync(f.catalog), false);
  assert.equal(await f.run("login", { ...choice(0), TOKENPLAN_EXPECT_CREDENTIAL_SHA256: "none" }), 0);
  assert.equal(existsSync(f.marker), false);
  assert.equal(JSON.parse(readFileSync(f.key, "utf8")).token_id, "2");
  assert.match(readFileSync(f.catalog, "utf8"), /tp-2/);
  assert.equal(await f.run("login", choice(2)), 0);
  assert.equal(f.state.issued, 2);
  assert.equal(await f.run("logout", selector), 3);
  assert.equal(f.state.revoke.length, 1);
  assert.deepEqual(f.installed(), installed);
  assert.equal(await f.run("logout"), 0);
  assert.equal(await f.run("uninstall"), 0);
  assert.equal(readFileSync(f.profile, "utf8"), f.original);
  assert.match(readFileSync(f.desktop, "utf8"), /native/);
  assert.doesNotMatch(readFileSync(f.desktop, "utf8"), /tokenplan/);
  assert.equal(existsSync(f.marker), false);
});

test("login requires two denials and a user decision, rolls back a rejected new key", async t => {
  const f = await fixture(t);
  const before = [f.key, f.catalog].map(digest);
  const reconnect = { ...choice(0, true), TOKENPLAN_EXPECT_CREDENTIAL_SHA256: digest(f.key) };
  assert.equal(await f.run("login", reconnect), 3);
  assert.equal(f.state.issued, 1);
  f.state.denied = true;
  assert.equal(await f.run("login", reconnect), 1);
  assert.equal(f.state.issued, 1);
  f.state.usageDenied = true;
  assert.equal(await f.run("login", choice(2, true)), 4);
  assert.deepEqual([f.key, f.catalog].map(digest), before);
  f.state.expiry = true;
  assert.equal(await f.run("login", choice(0, true)), 4);
  f.state.expiry = false;
  f.state.failModels = true;
  assert.equal(await f.run("login", choice(0, true)), 1);
  assert.deepEqual(f.state.revoke, ["/api/client/devices/2 Bearer session-key-2"]);
  assert.deepEqual([f.key, f.catalog].map(digest), before);
  f.state.failModels = false;
  f.state.denied = true;
  // РИСК: прерывание между записью метки выхода и удалением старого ключа.
  writeFileSync(f.marker, "tokenplan-signed-out-v1\n");
  assert.equal(await f.run("login", reconnect), 0);
  assert.equal(existsSync(f.marker), false);
  assert.equal(JSON.parse(readFileSync(f.key, "utf8")).token_id, "3");
});

test("parallel processes cannot replace, revoke or refresh the same session during login", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  assert.equal(await f.run("logout"), 0);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const started = new Promise<void>(resolve => { reached = resolve; });
  f.state.onModels = () => { reached(); return pending; };
  const request = f.run("login", { ...choice(0), TOKENPLAN_EXPECT_CREDENTIAL_SHA256: "none" });
  try {
    await Promise.race([started, request.then(() => assert.fail("login finished before catalog validation"))]);
    for (const command of ["login", "logout", "refresh", "install", "uninstall"]) {
      assert.equal(await f.run(command), 3, command);
    }
  } finally { release(); }
  assert.equal(await request, 0);
  assert.equal(f.state.issued, 2);
  assert.deepEqual(f.state.revoke, ["/api/client/devices/1 Bearer session-key-1"]);
  assert.equal(await f.run("logout"), 0);
});

test("HUD logout distinguishes a broken connection from server or profile refusal without losing the device", async t => {
  const f = await fixture(t);
  const selector = { TOKENPLAN_EXPECT_CREDENTIAL_SHA256: digest(f.key) };
  const snapshot = [f.key, f.catalog].map(digest);
  f.state.disconnect = true;
  assert.equal(await f.run("logout", selector), 6);
  f.state.disconnect = false;
  for (const status of [429, 503]) {
    f.state.revokeStatus = status;
    assert.equal(await f.run("logout", selector), 7);
  }
  assert.equal(await f.run("logout"), 1);
  f.state.revokeStatus = 403;
  assert.equal(await f.run("logout", selector), 1);
  assert.deepEqual([f.key, f.catalog].map(digest), snapshot);
  assert.equal(existsSync(f.marker), false);
  f.state.revokeStatus = 0;
  assert.equal(await f.run("logout", selector), 0);
  assert.equal(existsSync(f.key), false);
});

test("logout keeps retry data on an unconfirmed response, inactive device reports local-only exit", async t => {
  const f = await fixture(t);
  const before = [f.key, f.catalog].map(digest);
  f.state.rejectRevoke = true;
  assert.equal(await f.run("logout"), 1);
  f.state.rejectRevoke = false;
  f.state.inactive = true;
  assert.equal(await f.run("logout"), 1);
  assert.deepEqual([f.key, f.catalog].map(digest), before);
  assert.equal(existsSync(f.marker), false);
  f.state.usageDenied = true;
  assert.equal(await f.run("logout"), 5);
  assert.equal(existsSync(f.key), false);
  assert.equal(existsSync(f.catalog), false);
  assert.equal(await f.run("uninstall", { TOKENPLAN_REQUIRE_PROFILE: "1" }), 0);
  assert.equal(existsSync(f.marker), true, "Windows setup finishes its own cleanup journal");
});

test("a missing or corrupt key does not impersonate an intentional Windows logout", async t => {
  const f = await fixture(t);
  const n = f.state.events.length;
  for (const data of ["{private-message", null]) {
    if (data === null) rmSync(f.key);
    else writeFileSync(f.key, data);
    assert.equal(await f.run("logout"), 1);
    for (const action of ["install", "uninstall"]) assert.equal(await f.run(action, { TOKENPLAN_REQUIRE_PROFILE: "1" }), 1);
    assert.equal(existsSync(f.marker), false);
  }
  assert.equal(f.state.events.length, n);
});

test("logout never sends a pasted key to the device deletion endpoint", async t => {
  const f = await fixture(t, true);
  assert.equal(await f.run("logout"), 5);
  assert.deepEqual(f.state.revoke, []);
  assert.equal(existsSync(f.key), false);
  assert.equal(await f.run("login", choice(0)), 0);
});

test("a changed account cannot be removed or overwritten while the gateway replies", async t => {
  const f = await fixture(t);
  const swap = () => {
    writeFileSync(f.key, JSON.stringify({ ...JSON.parse(readFileSync(f.key, "utf8")), token_id: "88", api_key: "session-key-88" }));
    writeFileSync(f.catalog, "new-catalog");
  };
  f.state.onDelete = swap;
  assert.equal(await f.run("logout"), 3);
  assert.equal(JSON.parse(readFileSync(f.key, "utf8")).token_id, "88");
  assert.equal(readFileSync(f.catalog, "utf8"), "new-catalog");
  assert.equal(existsSync(f.marker), false);
  f.state.denied = f.state.usageDenied = true;
  f.state.onDelete = () => {};
  f.state.onModels = () => {
    if (f.state.issued === 2) writeFileSync(f.key, "private-message");
  };
  assert.equal(await f.run("login", choice(0, true)), 3);
  assert.equal(readFileSync(f.key, "utf8"), "private-message");
  assert.equal(readFileSync(f.catalog, "utf8"), "new-catalog");
  assert.deepEqual(f.state.revoke, ["/api/client/devices/1 Bearer session-key-1", "/api/client/devices/2 Bearer session-key-2"]);
});
