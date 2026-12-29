import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runWindowsInstaller } from "../src/windows-update.ts";
import { test, type TestContext } from "node:test";

import { checkForUpdate, newerVersion, readRelease, type UpdateHost } from "../src/update.ts";

const {privateKey, publicKey} = generateKeyPairSync("ec", {namedCurve:"prime256v1"});
const body = "sample Windows setup";
function release(version = "1.6.0", bytes = Buffer.byteLength(body)) {
  const sha256 = createHash("sha256").update(body).digest("hex");
  const payload = ["Tokenplan-Codex-Windows-x64-v1", version, bytes, sha256].join("\n");
  const signature = sign("sha256", Buffer.from(payload), {key:privateKey, dsaEncoding:"ieee-p1363"}).toString("base64");
  return {version, bytes, sha256, signature};
}

test("only newer stable numeric versions qualify", () => {
  for (const v of ["1.5.5", "1.5.6", "0.9.9", "1.5.6-rc.1", "1.6.0-beta", "1.6", "1.06.0", "../1.6.1", "v2.0.0", "9999999.1.1"]) {
    assert.equal(newerVersion(v,"1.5.6"), false, v);
  }
  assert.ok(newerVersion("1.11.0", "1.9.9"));
  assert.ok(newerVersion("2.0.0", "1.99.99"));
});

test("production updater rejects a test signer and changed release fields", () => {
  const ok = release();
  assert.throws(() => readRelease(JSON.stringify(ok)), /signature/);
  for (const item of [{...ok, version:"1.6.1"}, {...ok, bytes:1}, {...ok, sha256:"0".repeat(64)},
      {...ok, signature:""}, {...ok, signature:Buffer.alloc(64).toString("base64")},
      release("1.6.1-rc.0"), release("1.6.1", 0), release("1.6.2", 500*1024*1024)]) {
    assert.throws(() => readRelease(JSON.stringify(item), publicKey));
  }
});

// РИСК: сетевой ответ и граница запуска Inno подменены. Файлы, поток, проверка подписи и контроль после ожидания настоящие.
async function fixture(t: TestContext) {
  const cache = await mkdtemp(join(tmpdir(),"tp-release-"));
  t.after(() => rm(cache,{recursive:true,force:true,maxRetries:20,retryDelay:250}));
  const state = {
    requests: [] as string[], events: [] as string[], active:true, installed:0,
    metadata:JSON.stringify(release()), payload:body, closed:true, failure:false, redirect:"",
  };
  const host: UpdateHost = {
    cache, current:"1.5.6",
    stillInstalled:async () => state.active,
    report:async name => {state.events.push(name);},
    waitUntilClosed:async () => state.closed,
    install:async (file, target) => {
      state.installed++;
      assert.equal(state.events.at(-1), "installing");
      assert.equal(await readFile(file, "utf8"), body);
      assert.equal(target.version, "1.6.0");
      return state.failure ? "not-installed" : "installed";
    },
  };
  const run = () => checkForUpdate(host,async (url, opts) => {
    assert.equal(opts.redirect, "manual");
    assert.ok(opts.signal);
    assert.ok(!new Headers(opts.headers).has("authorization"));
    state.requests.push(url);
    if (url.endsWith(".json")) return new Response(state.metadata);
    if (state.redirect && url.startsWith("https://github.com/")) return Response.redirect(state.redirect);
    return new Response(state.payload);
  }, publicKey);
  return {state,host,run};
}

test("download can finish during work, but handoff waits for exit and checks the published version again", async t => {
  const {state,host,run} = await fixture(t);
  state.redirect = "https://release-assets.githubusercontent.com/releases/sample";
  host.waitUntilClosed = async () => {
    assert.equal(state.installed,0);
    assert.equal(state.events.at(-1),"waiting-for-exit");
    assert.equal((await readdir(host.cache)).length,1);
    return true;
  };
  await run();
  assert.equal(state.installed,1);
  assert.deepEqual(state.events,["checking","downloading","waiting-for-exit","installing","installed"]);
  const base="https://github.com/stgmt/codex-desktop-tokenplan-plugin/releases/";
  const feed=base+"latest/download/tokenplan-windows.json";
  assert.deepEqual(state.requests,[feed,base+"download/v1.6.0/Tokenplan-Codex-1.6.0-x64.exe",state.redirect,feed]);
});

for (const scenario of ["same", "older", "uninstalled", "reopened", "withdrawn", "handoff failure"] as const) {
  test("no unwanted installation or orphaned download: " + scenario, async t => {
    const {state,host,run} = await fixture(t);
    if (scenario === "same") state.metadata=JSON.stringify(release("1.5.6"));
    if (scenario === "older") state.metadata=JSON.stringify(release("0.1.2"));
    if (scenario === "uninstalled") host.waitUntilClosed=async () => {state.active=false;return true;};
    if (scenario === "reopened") state.closed=false;
    if (scenario === "withdrawn") host.waitUntilClosed=async () => {state.metadata=JSON.stringify(release("1.6.1"));return true;};
    if (scenario === "handoff failure") state.failure=true;
    await run();
    assert.equal(state.installed,scenario==="handoff failure" ? 1 : 0);
    if (scenario === "same" || scenario === "older") assert.equal(state.requests.length,1);
    assert.deepEqual(await readdir(host.cache),[]);
  });
}

for (const problem of ["unsafe host","http","loop","wrong length","excess data","wrong digest","changed on disk","truncated manifest","oversize manifest","unsigned"]) {
  test("rejects " + problem + " and removes the package", async t => {
    const {state,host,run} = await fixture(t);
    switch(problem) {
      case "unsafe host": state.redirect="https://github.com.example.org/download";break;
      case "http": state.redirect="http://release-assets.githubusercontent.com/item";break;
      case "loop": state.redirect="https://github.com/stgmt/codex-desktop-tokenplan-plugin/releases/download/loop";break;
      case "wrong length": state.payload=body.slice(1);break;
      case "excess data": state.payload=body+"!";break;
      case "wrong digest": state.payload=body.toUpperCase();break;
      case "changed on disk":
        host.waitUntilClosed=async () => {
          const dir=join(host.cache,(await readdir(host.cache))[0]!);
          await writeFile(join(dir,(await readdir(dir))[0]!),body.toUpperCase());
          return true;
        };break;
      case "truncated manifest":state.metadata="{";break;
      case "oversize manifest":state.metadata+=" ".repeat(2048);break;
      case "unsigned":state.metadata=JSON.stringify({...release(),signature:null});break;
    }
    await assert.rejects(run());
    assert.equal(state.installed,0);
    assert.deepEqual(await readdir(host.cache),[]);
  });
}

test("network failure does not launch setup", async t => {
  const {host,state}=await fixture(t);
  await assert.rejects(checkForUpdate(host, async () => new Response(null,{status:503})));
  assert.equal(state.installed,0);
  assert.deepEqual(await readdir(host.cache),[]);
});

test("Windows requires the child exit receipt and refuses a changed file", {
  skip: process.platform !== "win32",
}, async () => {
  // РИСК: используем системную утилиту, отвергающую ключи Inno. Полный цикл
  // с настоящим Inno проверяет отдельный сценарий Windows в integration.test.ts.
  const exe = join(process.env.SystemRoot!, "System32", "whoami.exe");
  const actual = createHash("sha256").update(await readFile(exe)).digest("hex");
  const expected = spawnSync(exe, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/TPAUTO=1.5.6"],
    {windowsHide:true, stdio:"ignore"}).status;
  assert.ok(expected !== null && expected !== 0);
  assert.equal(await runWindowsInstaller(exe, actual, "1.5.6", process.env), expected);
  await assert.rejects(runWindowsInstaller(exe, "0".repeat(64), "1.5.6", process.env));
});
