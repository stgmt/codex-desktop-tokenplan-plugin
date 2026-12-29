import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyDesktopProvider,
  applyProfile,
  isManaged,
  parseProfile,
  restoreDesktopConfig,
  renderProfile,
} from "../src/profile.ts";

const options = {
  baseUrl: "https://tokenplan.aipomogator.ru/v1",
  catalogPath: "/home/u/.codex/tokenplan/models.json",
  catalogUrl: "https://tokenplan.aipomogator.ru/v1/codex/models",
  cliPath: "/pkg/dist/cli.js",
  refreshCommand: "node '/pkg/dist/cli.js' refresh --hook --codex-home '/home/u/.codex'",
};
const ours = { type: "command", command: options.refreshCommand, timeout: 15 };

test("a new profile selects the provider, catalog and auth command, and refreshes on session start", () => {
  const text = renderProfile(applyProfile({}, options));
  assert.ok(isManaged(text));
  assert.match(text, /model_provider = "tokenplan"/);
  assert.match(text, /model_catalog_url = "https:\/\/tokenplan\.aipomogator\.ru\/v1\/codex\/models"/);
  assert.ok(!text.includes("model_catalog_json"));
  assert.match(text, /wire_api = "responses"/);
  assert.match(text, /requires_openai_auth = false/);
  assert.match(text, /command = "node"/);
  assert.match(text, /"auth"/);
  // smol-toml parses into null-prototype objects; normalize before comparing.
  assert.deepEqual(JSON.parse(JSON.stringify(parseProfile(text))), {
    model_provider: "tokenplan",
    web_search: "disabled",
    model_providers: {
      tokenplan: {
        name: "Tokenplan",
        base_url: "https://tokenplan.aipomogator.ru/v1",
        model_catalog_url: "https://tokenplan.aipomogator.ru/v1/codex/models",
        wire_api: "responses",
        supports_websockets: false,
        requires_openai_auth: false,
        auth: { command: "node", args: ["/pkg/dist/cli.js", "auth"] },
      },
    },
    hooks: { SessionStart: [{ hooks: [ours] }] },
    features: { hooks: true },
  });
});

// What Codex writes into the active profile file: the picked model and effort, hook trust, project trust.
const codexWrote = {
  model_provider: "tokenplan",
  model: "tp-model-1",
  model_reasoning_effort: "high",
  model_catalog_json: "/old/models.json",
  model_providers: { tokenplan: { base_url: "https://old/v1" }, other: { base_url: "https://other/v1" } },
  features: { hooks: true, goals: true },
  hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: "node '/old/cli.js' refresh --hook", timeout: 15 }] }],
    Stop: [{ hooks: [{ type: "command", command: "notify" }] }],
    state: { "/home/u/.codex/tokenplan.config.toml:session_start:0:0": { trusted_hash: "sha256:abc" } },
  },
  projects: { "/src/app": { trust_level: "trusted" } },
};

test("reinstalling keeps what Codex and the user wrote", () => {
  const profile = applyProfile(codexWrote, options);
  assert.equal(profile.model, "tp-model-1");
  assert.equal(profile.model_reasoning_effort, "high");
  assert.equal(profile.web_search, "disabled");
  // A foreign catalog path is not ours: left alone. Ours is dropped (gateway catalog).
  assert.equal(profile.model_catalog_json, "/old/models.json");
  assert.deepEqual(profile.projects, codexWrote.projects);
  assert.deepEqual(profile.features, { hooks: true, goals: true });
  const hooks = profile.hooks as typeof codexWrote.hooks;
  assert.deepEqual(hooks.state, codexWrote.hooks.state);
  assert.deepEqual(hooks.Stop, codexWrote.hooks.Stop);
  // Replaced in place, so the trust entry keyed by its position still names it.
  assert.deepEqual(hooks.SessionStart, [{ hooks: [ours] }]);
  assert.deepEqual((profile.model_providers as Record<string, unknown>).other, { base_url: "https://other/v1" });
  assert.deepEqual((profile.model_providers as Record<string, unknown>).tokenplan, {
    name: "Tokenplan",
    base_url: options.baseUrl,
    model_catalog_url: options.catalogUrl,
    wire_api: "responses",
    supports_websockets: false,
    requires_openai_auth: false,
    auth: { command: "node", args: [options.cliPath, "auth"] },
  });
});

test("another SessionStart hook keeps its place, and no refresh command removes only ours", () => {
  const theirs = { type: "command", command: "echo hi" };
  const existing = { hooks: { SessionStart: [{ hooks: [theirs] }] } };
  const added = applyProfile(existing, options).hooks as { SessionStart: unknown };
  assert.deepEqual(added.SessionStart, [{ hooks: [theirs] }, { hooks: [ours] }]);

  const { refreshCommand: _, ...noHook } = options;
  const removed = applyProfile({ hooks: added }, noHook).hooks as { SessionStart: unknown };
  assert.deepEqual(removed.SessionStart, [{ hooks: [theirs] }]);
  assert.equal(applyProfile(applyProfile({}, options), noHook).hooks, undefined);
});

test("a foreign hook whose command merely mentions refresh is preserved", () => {
  const { refreshCommand: _, ...noHook } = options;
  for (const command of ["npm run refresh", "make refresh", "./scripts/refresh"]) {
    const foreign = { type: "command", command };
    const existing = { hooks: { SessionStart: [{ hooks: [foreign] }] } };
    const added = applyProfile(existing, options).hooks as { SessionStart: unknown };
    assert.deepEqual(added.SessionStart, [{ hooks: [foreign] }, { hooks: [ours] }], command);
    const removed = applyProfile({ hooks: added }, noHook).hooks as { SessionStart: unknown };
    assert.deepEqual(removed.SessionStart, [{ hooks: [foreign] }], `${command} (no-hook)`);
  }
});

test("a file without the marker is not ours", () => {
  assert.equal(isManaged('model = "x"\n'), false);
});


test('desktop config gains only the provider table and keeps the native default', () => {
  const base = { model: 'gpt-x', model_provider: 'openai', model_providers: { openai: { name: 'OpenAI' } } };
  const withTokenplan = applyDesktopProvider(base, options) as Record<string, any>;
  assert.equal(withTokenplan.model_provider, 'openai');
  assert.equal(withTokenplan.model_catalog_json, undefined);
  assert.deepEqual(withTokenplan.model_providers.openai, { name: 'OpenAI' });
  assert.equal(withTokenplan.model_providers.tokenplan.wire_api, 'responses');
  assert.equal(withTokenplan.model_providers.tokenplan.model_catalog_url, options.catalogUrl);
  assert.equal(withTokenplan.hooks, undefined);
  assert.equal(withTokenplan.features, undefined);

  const cleaned = restoreDesktopConfig(withTokenplan, base, { ...options, profile: applyProfile({}, options) }) as Record<string, any>;
  assert.equal(cleaned.model_provider, 'openai');
  assert.equal(cleaned.model_catalog_json, undefined);
  assert.deepEqual(cleaned.model_providers, { openai: { name: 'OpenAI' } });
  assert.equal(cleaned.hooks, undefined);
  assert.equal(cleaned.model, 'gpt-x');
});

test("manual update preserves the Desktop choice only for the managed server catalog", () => {
  const selected = { ...applyDesktopProvider({}, options), model_provider: "tokenplan" };
  assert.equal(applyDesktopProvider(selected, options, true).model_provider, "tokenplan");
  assert.equal(applyDesktopProvider(selected, options).model_provider, undefined);
  const old = { ...selected, model_catalog_json: options.catalogPath };
  assert.equal(applyDesktopProvider(old, options, true).model_provider, undefined);
  const native = { ...selected, model_provider: "openai", web_search: "live" };
  assert.deepEqual(applyDesktopProvider(native, options, true), native);
});

test('desktop install migrates away the old global takeover and our hook', () => {
  const oldInstall = {
    model: 'gpt-x',
    model_provider: 'tokenplan',
    model_catalog_json: options.catalogPath,
    hooks: { SessionStart: [{ hooks: [ours] }] },
  };
  const migrated = applyDesktopProvider(oldInstall, options) as Record<string, any>;
  assert.equal(migrated.model_provider, undefined);
  assert.equal(migrated.model_catalog_json, undefined);
  assert.equal(migrated.hooks, undefined);
  assert.equal(migrated.model, 'gpt-x');
  assert.equal(migrated.model_providers.tokenplan.model_catalog_url, options.catalogUrl);
});

test('desktop config keeps a foreign SessionStart hook and removes only ours', () => {
  const foreign = { type: 'command', command: 'echo keep me' };
  const base = { hooks: { SessionStart: [{ hooks: [foreign] }] } };
  const withTokenplan = applyDesktopProvider(base, options) as Record<string, any>;
  assert.deepEqual(withTokenplan.hooks.SessionStart, [{ hooks: [foreign] }]);
  const withOurs = { hooks: { SessionStart: [{ hooks: [foreign] }, { hooks: [ours] }] } };
  const migrated = applyDesktopProvider(withOurs, options) as Record<string, any>;
  assert.deepEqual(migrated.hooks.SessionStart, [{ hooks: [foreign] }]);
  const cleaned = restoreDesktopConfig(withTokenplan, base, { ...options, profile: applyProfile({}, options) }) as Record<string, any>;
  assert.deepEqual(cleaned.hooks.SessionStart, [{ hooks: [foreign] }]);
});

test("neither managed profile can freeze the native request identity across threads", () => {
  const prior = {
    model_providers: {
      tokenplan: {
        http_headers: { "User-Agent": "stale", "thread-id": "fixed", "x-opencode-session": "fixed" },
        env_http_headers: { "session-id": "STATIC_ID" },
      },
      other: { http_headers: { "custom-field": "untouched" } },
    },
  };
  for (const apply of [applyProfile, applyDesktopProvider]) {
    const installed = apply(prior, options);
    const providers = installed.model_providers as Record<string, Record<string, unknown>>;
    assert.ok(!("http_headers" in providers.tokenplan!));
    assert.ok(!("env_http_headers" in providers.tokenplan!));
    assert.equal(providers.tokenplan!.supports_websockets, false);
    assert.deepEqual(providers.other, prior.model_providers.other);
  }
});

test("prior managed provider without supports_websockets restores, modified providers stay protected", () => {
  const original = { web_search: "live", model_provider: "openai" };
  const current = applyDesktopProvider(original, options);
  const provider = (current.model_providers as Record<string, Record<string, unknown>>).tokenplan!;
  assert.equal(provider.supports_websockets, false);
  assert.equal(current.web_search, "live");
  const installed = { ...options, profile: applyProfile({}, options) };
  provider.supports_websockets = true;
  assert.throws(() => restoreDesktopConfig(current, original, installed), /modified/);
  delete provider.supports_websockets;
  assert.throws(() => restoreDesktopConfig(current, original, installed), /modified/);
  delete (installed.profile.model_providers as Record<string, Record<string, unknown>>).tokenplan!.supports_websockets;
  assert.deepEqual(restoreDesktopConfig(current, original, installed), original);
});

test("desktop restore does not revive a provider that needs the CLI being removed", () => {
  const installed = { ...options, profile: applyProfile({}, options) };
  const current = applyDesktopProvider({ model: "native", model_providers: { other: { name: "other" } } }, options);
  const snapshot = applyDesktopProvider({}, options);
  const copied = (snapshot.model_providers as Record<string, Record<string, unknown>>).tokenplan!;
  delete copied.supports_websockets;
  const cleaned = restoreDesktopConfig(current, snapshot, installed);
  assert.deepEqual(cleaned, { model: "native", model_providers: { other: { name: "other" } } });
  const selected = { model_provider: "tokenplan", model_catalog_json: options.catalogPath };
  assert.deepEqual(restoreDesktopConfig({ ...current, ...selected }, { ...snapshot, ...selected }, installed), cleaned);
  const unrelated = { model_providers: { tokenplan: { ...copied, auth: { command: "node", args: ["elsewhere.js", "auth"] } } } };
  assert.deepEqual(restoreDesktopConfig(current, unrelated, installed).model_providers, {
    ...unrelated.model_providers, other: { name: "other" },
  });
});
