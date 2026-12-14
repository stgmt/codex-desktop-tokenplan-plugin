import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyDesktopConfig,
  applyProfile,
  isManaged,
  parseProfile,
  restoreDesktopConfig,
  renderProfile,
} from "../src/profile.ts";

const options = {
  baseUrl: "https://tokenplan.aipomogator.ru/v1",
  catalogPath: "/home/u/.codex/tokenplan/models.json",
  cliPath: "/pkg/dist/cli.js",
  refreshCommand: "node '/pkg/dist/cli.js' refresh --hook --codex-home '/home/u/.codex'",
};
const ours = { type: "command", command: options.refreshCommand, timeout: 15 };

test("a new profile selects the provider, catalog and auth command, and refreshes on session start", () => {
  const text = renderProfile(applyProfile({}, options));
  assert.ok(isManaged(text));
  assert.match(text, /model_provider = "tokenplan"/);
  assert.match(text, /model_catalog_json = "\/home\/u\/\.codex\/tokenplan\/models\.json"/);
  assert.match(text, /wire_api = "responses"/);
  assert.match(text, /requires_openai_auth = false/);
  assert.match(text, /command = "node"/);
  assert.match(text, /"auth"/);
  // smol-toml parses into null-prototype objects; normalize before comparing.
  assert.deepEqual(JSON.parse(JSON.stringify(parseProfile(text))), {
    model_provider: "tokenplan",
    model_catalog_json: "/home/u/.codex/tokenplan/models.json",
    model_providers: {
      tokenplan: {
        name: "Tokenplan",
        base_url: "https://tokenplan.aipomogator.ru/v1",
        wire_api: "responses",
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
  assert.equal(profile.model_catalog_json, options.catalogPath);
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
    wire_api: "responses",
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


test('desktop config gets the provider, the refresh hook and loses only our keys on remove', () => {
  const base = { model: 'gpt-x', model_provider: 'openai', model_providers: { openai: { name: 'OpenAI' } } };
  const withTokenplan = applyDesktopConfig(base, options) as Record<string, any>;
  assert.equal(withTokenplan.model_provider, 'tokenplan');
  assert.equal(withTokenplan.model_catalog_json, options.catalogPath);
  assert.deepEqual(withTokenplan.model_providers.openai, { name: 'OpenAI' });
  assert.equal(withTokenplan.model_providers.tokenplan.wire_api, 'responses');
  assert.equal(withTokenplan.hooks.SessionStart[0].hooks[0].command, options.refreshCommand);
  assert.equal(withTokenplan.features.hooks, true);

  const cleaned = restoreDesktopConfig(withTokenplan, base, options) as Record<string, any>;
  assert.equal(cleaned.model_provider, 'openai');
  assert.equal(cleaned.model_catalog_json, undefined);
  assert.deepEqual(cleaned.model_providers, { openai: { name: 'OpenAI' } });
  assert.equal(cleaned.hooks, undefined);
  assert.equal(cleaned.model, 'gpt-x');
});

test('desktop config keeps a foreign SessionStart hook and removes only ours', () => {
  const foreign = { type: 'command', command: 'echo keep me' };
  const base = { hooks: { SessionStart: [{ hooks: [foreign] }] } };
  const withTokenplan = applyDesktopConfig(base, options) as Record<string, any>;
  assert.equal(withTokenplan.hooks.SessionStart.length, 2);
  assert.deepEqual(withTokenplan.hooks.SessionStart[0].hooks, [foreign]);
  assert.deepEqual(withTokenplan.hooks.SessionStart[1].hooks, [{ type: 'command', command: options.refreshCommand, timeout: 15 }]);
  const cleaned = restoreDesktopConfig(withTokenplan, base, options) as Record<string, any>;
  assert.deepEqual(cleaned.hooks.SessionStart, [{ hooks: [foreign] }]);
});
