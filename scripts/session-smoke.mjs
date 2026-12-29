// Run the real shim + app-server against a loopback Responses fixture.
// No live account, inherited provider keys or model-produced instructions.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { applyDesktopProvider, applyProfile, renderProfile } from "../src/profile.ts";

const binary = process.env.TOKENPLAN_REAL_CODEX_EXE;
assert.ok(binary, "Set TOKENPLAN_REAL_CODEX_EXE to the native Codex executable");
const root = resolve(import.meta.dirname, "..");
const home = mkdtempSync(join(tmpdir(), "tokenplan-thread-"));
// Background marketplace git ls-remote processes can outlive app-server and
// hold its working directory open on Windows. The fixture only uses local files.
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
  CODEX_HOME: home, NO_PROXY: "127.0.0.1", GIT_ALLOW_PROTOCOL: "file" };
const shim = join(home, process.platform === "win32" ? "shim.exe" : "shim");
const model = "deepseek-flash";
const alternative = "fixture-other";
const plain = "fixture-plain";
function entry(slug, levels, selected) {
  return {
    slug, display_name: "Tokenplan · " + slug, description: "Test model " + slug,
    input_modalities: ["text"], context_window: 64000, max_output_tokens: 4096,
    default_reasoning_level: selected,
    supported_reasoning_levels: levels.map(effort => ({ effort, description: "Test " + effort })),
    base_instructions: "Use the test instructions.", shell_type: "unified_exec", visibility: "list",
    supported_in_api: true, priority: 1, support_verbosity: false, default_verbosity: null,
    default_reasoning_summary: "none", apply_patch_tool_type: "freeform",
    truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: [],
  };
}
const catalog = [
  entry(model, ["low", "high", "max"], "low"),
  entry(alternative, ["high", "medium"], "medium"),
  entry(plain, [], null),
];
const calls = [];
let expectedUA;
// РИСК: локальный сервер имитирует каталог и ответы, а не работающую подписку.
const server = createServer(async (req, res) => {
  if (req.url.startsWith("/v1/codex/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ models: catalog }));
  }
  if (req.url !== "/v1/responses" || req.headers.authorization !== "Bearer local-fixture") {
    res.writeHead(404);
    return res.end();
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const { tools, model: sentModel, reasoning } = JSON.parse(raw);
  const h = req.headers;
  const n = calls.push({ model: sentModel, effort: reasoning?.effort,
    search: tools.some(t => ["web_search", "web_search_preview"].includes(t.type)), thread: h["thread-id"], session: h["session-id"],
    parent: h["x-codex-parent-thread-id"], ua: h["user-agent"], uaCount: req.headersDistinct["user-agent"]?.length, expectedUA });
  // Let the child start before completing the parent's follow-up.
  if (n === 2 && !h["x-codex-parent-thread-id"]) await delay(1500);
  const id = "resp_" + n;
  const item = n === 1
    ? { type: "function_call", id: "fc_1", call_id: "call_1", name: "spawn_agent",
        arguments: JSON.stringify({ message: "Reply OK. No tools." }) }
    : { type: "message", id: "msg_" + n, role: "assistant", content: [{ type: "output_text", text: "OK" }] };
  if (n === 1 && tools.some((tool) => tool.name === "multi_agent_v1")) item.namespace = "multi_agent_v1";
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, status: "completed", output: [item],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
  ]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  res.end();
});

async function chat(previous, fork = false, overrides = {}, label = fork ? "fork" : "start",
                    turns = [[{}, model, "low"]], initialEffort, expectedProvider = "tokenplan") {
  const proc = spawn(shim, ["app-server", "--listen", "stdio://"], {
    cwd: home, stdio: ["pipe", "pipe", "ignore"], timeout: 45000,
    env: { ...env, TOKENPLAN_REAL_CODEX_EXE: resolve(binary) },
  });
  const closed = once(proc, "close");
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let completed = false;
  function send(method, params, id) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
  }
  async function wait(predicate, rejectionId) {
    for (;;) {
      const row = await lines.next();
      assert.ok(!row.done, "Codex exited before completion");
      const message = JSON.parse(row.value);
      if (rejectionId !== undefined && message.id === rejectionId && message.error) return message;
      // Only our shim's fixed diagnostics, never raw server or chat content.
      const reason = message.error?.code === -32000 && message.error.message?.startsWith("cannot safely forward thread/")
        ? `, ${message.error.message}` : "";
      assert.ok(!message.error && message.method !== "error", `Codex protocol failure (${label}): ${message.id ?? message.method}, code ${message.error?.code}${reason}`);
      if (predicate(message)) return message;
    }
  }
  try {
    // РИСК: воспроизводим имя клиента из журнала Desktop 26.1218.6710.0
    // только в тесте на loopback. Сам User-Agent формирует настоящий Codex.
    send("initialize", { clientInfo: { name: "Codex Desktop", version: "26.1218.6710.0" },
      capabilities: { experimentalApi: true } }, 1);
    expectedUA = (await wait((m) => m.id === 1)).result.userAgent;
    send("initialized", {});
    if (!previous && overrides.modelProvider === null) {
      // The selected provider already supplies the model, so it need not be
      // one of the model ids appended to the native picker by the shim.
      send("model/list", { modelProvider: expectedProvider }, 4);
      const { data } = (await wait((m) => m.id === 4)).result;
      assert.ok(data.some(entry => entry.model === model), label + " provider model list");
    } else if (!previous) {
      send("model/list", {}, 4);
      const { data } = (await wait((m) => m.id === 4)).result;
      assert.equal(data.filter(m => m.model === model && m.isDefault === false).length, 1, "Tokenplan model missing from picker");
      const offered = data.find(m => m.model === model);
      assert.equal(offered.displayName, "Tokenplan · " + model);
      assert.equal(offered.id, model);
      for (const spec of catalog) {
        const picker = data.find(m => m.id === spec.slug);
        assert.equal(picker.displayName, spec.display_name);
        assert.equal(picker.description, spec.description);
        assert.equal(picker.defaultReasoningEffort, spec.default_reasoning_level ?? "none");
        assert.deepEqual(picker.supportedReasoningEfforts,
          spec.supported_reasoning_levels.map(({ effort, description }) => ({ reasoningEffort: effort, description })));
      }
      assert.deepEqual(offered.inputModalities, ["text"]);
      assert.deepEqual(offered.serviceTiers, []);
      assert.equal(offered.hidden, false);
      assert.ok(data.some(m => m.model !== model && m.isDefault), "Native default lost");
    }
    send(fork ? "thread/fork" : previous ? "thread/resume" : "thread/start", {
      ...(previous ? { threadId: previous } : { model, modelProvider: "openai" }), ...overrides,
      cwd: home, sandbox: "read-only", approvalPolicy: "never",
    }, 2);
    const result = (await wait((m) => m.id === 2)).result;
    // Fail before sending a prompt if fork selected the default provider.
    assert.equal(result.modelProvider, expectedProvider);
    assert.equal(result.model, overrides.model ?? model);
    const threadId = result.thread.id;
    const spec = catalog.find(m => m.slug === result.model);
    assert.equal(result.reasoningEffort, initialEffort ?? spec.default_reasoning_level ?? "none", label + " thread effort");
    let recovering = false;
    for (const [index, [choice, sentModel, sentEffort]] of turns.entries()) {
      const start = calls.length;
      const id = 10 + index;
      send("turn/start", { threadId, ...choice, input: [{ type: "text", text: "One test subagent. Reply OK." }] }, id);
      if (sentModel === null) {
        const rejected = await wait(m => m.id === id, id);
        assert.equal(rejected.error?.code, -32602, label + " accepted an unsupported effort");
        assert.match(rejected.error.message, sentEffort);
        assert.doesNotMatch(rejected.error.message, /unknown-choice|local-fixture/);
        assert.equal(calls.length, start, "Rejected choice reached the Responses endpoint");
        recovering = true;
        continue;
      }
      let reply;
      const done = await wait((m) => {
        if (m.params?.threadId !== threadId) return false;
        if (m.method === "item/completed" && m.params.item?.type === "agentMessage") reply = m.params.item.text;
        return m.method === "turn/completed";
      });
      assert.equal(done.params.turn.status, "completed");
      assert.equal(reply, "OK", "Codex did not deliver the fixture reply to this thread");
      const requests = calls.slice(start);
      assert.ok(requests.length, label + " issued no request");
      if (recovering) {
        assert.equal(requests.length, 1, "Expected exactly one successful POST after rejection");
        assert.equal(requests[0].thread, threadId, "Recovery must stay in the same thread");
        recovering = false;
      }
      for (const request of requests) {
        assert.equal(request.model, sentModel, label + " POST model");
        assert.equal(request.effort, sentEffort, label + " POST reasoning.effort, turn " + index);
      }
    }
    assert.ok(!recovering, "Missing a successful request after effort rejection");
    completed = true;
    return result.thread;
  } finally {
    proc.stdin.end();
    const [exit, signal] = await closed;
    if (completed) assert.equal(exit, 0, `app-server exit: ${exit ?? signal}`);
  }
}

try {
  if (process.platform === "win32") {
    copyFileSync(join(root, "plugins/codex-desktop-tokenplan/shim/codex.exe"), shim);
  } else {
    execFileSync("go", ["build", "-buildvcs=false", "-o", shim, "."], { cwd: join(root, "shim") });
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
  const profile = applyDesktopProvider({ web_search: "live", model_reasoning_effort: "xhigh", check_for_update_on_startup: false }, {
    baseUrl, catalogUrl: baseUrl + "/codex/models", cliPath: join(root, "dist/cli.js"),
  });
  writeFileSync(join(home, "config.toml"), renderProfile(profile));
  mkdirSync(join(home, "tokenplan"));
  writeFileSync(join(home, "tokenplan/credential.json"), JSON.stringify({
    version: 1, api_key: "local-fixture", gateway_base: baseUrl,
  }), { mode: 0o600 });
  const { id: parent, path: savedPath } = await chat();
  const child = calls.find((r) => r.parent === parent);
  assert.ok(child && child.thread !== parent && child.session === parent, "Missing independent child thread");
  assert.ok(calls[0].thread === parent);
  assert.ok(savedPath, "Started thread has no saved rollout path");
  // Each call starts a fresh app-server. Desktop can restore an open chat
  // before requesting the model list, with the selected model already set.
  for (const [label, overrides] of [
    ["ID", {}], ["model", { model, modelProvider: null }],
    ["config.model", { config: { model, web_search: "live", model_reasoning_effort: "xhigh" } }],
    ["path", { path: savedPath, model }],
  ]) {
    const before = calls.length;
    const { id: resumed } = await chat(parent, false, overrides, `resume ${label}`);
    assert.ok(resumed === parent && calls.length > before && calls.at(-1).thread === parent, "Resume changed thread");
    assert.ok(calls.slice(before).every(r => !r.search), `Cold resume with ${label} advertised unsupported web search`);
  }
  const { id: fork } = await chat(parent, true, { config: { model_reasoning_effort: "xhigh" } });
  assert.ok(fork !== parent && fork !== child.thread && calls.at(-1).thread === fork, "Fork did not get its own thread");
  const { id: fresh } = await chat();
  assert.ok(fresh !== parent && fresh !== child.thread && calls.at(-1).thread === fresh);
  await chat(undefined, false, { config: { model_reasoning_effort: "xhigh" } }, "effort", [
    [{ effort: "low" }, model, "low"],
    [{ effort: "high" }, model, "high"],
    [{}, model, "high"],
    [{ effort: "max" }, model, "max"],
    [{ effort: "xhigh" }, null, /low, high, max/],
    [{ effort: "high" }, model, "high"],
    [{ model: alternative, effort: "unknown-choice" }, null, /high, medium/],
    [{}, model, "high"],
    [{ effort: "max" }, model, "max"],
    [{ model: alternative, effort: "max" }, alternative, "medium"],
    [{ effort: "high" }, alternative, "high"],
    [{ model, effort: "max", collaborationMode: { mode: "default",
      settings: { model, reasoning_effort: "xhigh" } } }, model, "max"],
  ]);
  await chat(undefined, false, { model: plain }, "no reasoning", [
    [{}, plain, undefined], [{ effort: "xhigh" }, null, /не поддерживает/],
    [{ effort: "none" }, plain, undefined],
    [{ model, effort: "high" }, model, "high"],
  ]);
  const { id: selected } = await chat(undefined, false, { config: { model_reasoning_effort: "high" } },
    "valid override", [[{ effort: "max" }, model, "max"]], "high");
  await chat(selected, false, {}, "resume selected", [[{}, model, "max"]], "max");
  await chat(selected, true, {}, "fork selected", [[{}, model, "max"]], "max");
  assert.equal(readFileSync(join(home, "config.toml"), "utf8"), renderProfile(profile));
  assert.ok(calls.every((r) => r.ua && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(r.thread)));
  assert.ok(calls.every(r => r.uaCount === 1 && r.ua === r.expectedUA && r.ua.startsWith("Codex Desktop/")),
    "Expected one unmodified Desktop User-Agent per HTTP request");
  // РИСК: моделируем выбор "Gateway or custom provider" в чистом профиле.
  // Codex сам разрешает провайдера по config.toml. Проверяем фактический HTTP.
  const firstRun = renderProfile({ ...profile, model, model_provider: "tokenplan", web_search: "cached",
    model_reasoning_effort: "low" });
  writeFileSync(join(home, "config.toml"), firstRun);
  const firstCall = calls.length;
  await chat(undefined, false, { modelProvider: null }, "implicit provider");
  await chat(undefined, false, { model: null, modelProvider: null, config: { web_search: "live" } }, "implicit provider and model");
  assert.ok(calls.length >= firstCall + 2);
  assert.ok(calls.slice(firstCall).every(r => !r.search), "Implicit Tokenplan provider advertised web search");
  assert.equal(readFileSync(join(home, "config.toml"), "utf8"), firstRun);
  writeFileSync(join(home, "config.toml"), renderProfile(profile));
  console.log("Verified a single Desktop User-Agent per request:", calls[0].ua.split(" (")[0]);
  const count = calls.length;
  const cliProfile = applyProfile({ model_reasoning_effort: "high" }, {
    baseUrl, catalogUrl: baseUrl + "/codex/models", cliPath: join(root, "dist/cli.js"),
  });
  writeFileSync(join(home, "tokenplan.config.toml"), renderProfile(cliProfile));
  const command = spawn(resolve(binary), ["exec", "-p", "tokenplan", "-m", model, "--ephemeral",
    "--skip-git-repo-check", "--sandbox", "read-only", "Reply OK."], {
    cwd: home, stdio: "ignore", timeout: 30000,
    env,
  });
  const [code] = await once(command, "close");
  assert.equal(code, 0, "CLI profile execution failed");
  assert.ok(calls.length > count && calls.at(-1).thread, "CLI did not use the Tokenplan gateway");
  assert.equal(calls.at(-1).effort, "high");
  assert.ok(calls.every(r => !r.search), "Tokenplan thread advertised unsupported web search");

  // РИСК: второй тестовый провайдер использует тот же локальный HTTP-сервер
  // и те же имена моделей. Единственное отличие — выбранный провайдер Codex.
  const other = renderProfile({ ...profile, model_provider: "other", model,
    model_providers: { ...profile.model_providers, other: { ...profile.model_providers.tokenplan, name: "Other" } },
    web_search: "live", model_reasoning_effort: "low" });
  writeFileSync(join(home, "config.toml"), other);
  const localStart = calls.length;
  await chat(undefined, false, { modelProvider: null }, "foreign provider", undefined, undefined, "other");
  assert.ok(calls.length > localStart && calls.slice(localStart).every(r => r.search),
    "Shim changed search for another provider with an identical model");
  assert.equal(readFileSync(join(home, "config.toml"), "utf8"), other);
} finally {
  server.close();
  server.closeAllConnections();
  // Windows can briefly retain handles to the profile after Codex exits.
  // Failure to remove the directory still fails the test.
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
console.log("PASS native app-server, CLI profile, plugin auth, child, resume, fork, new thread, replies and cleanup. Requests:", calls.length);
