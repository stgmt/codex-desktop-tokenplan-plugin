import assert from "node:assert/strict";
import { test } from "node:test";

import { applyDesktopProvider, applyProfile, restoreDesktopConfig } from "../src/profile.ts";

const options = {
  baseUrl: "https://tokenplan.aipomogator.ru/v1",
  catalogPath: "/home/u/.codex/tokenplan/models.json",
  catalogUrl: "https://tokenplan.aipomogator.ru/v1/codex/models",
  cliPath: "/pkg/dist/cli.js",
};

// Free ChatGPT accounts may have a native default that is absent from the
// current free model list. Installing Tokenplan must not rewrite that native
// default or the native provider: only the Tokenplan provider is added.
test("free ChatGPT plan keeps the unavailable native default and adds only Tokenplan provider", () => {
  const base = {
    model: "gpt-6.3-astra",
    model_provider: "openai",
    model_providers: { openai: { name: "OpenAI" } },
  };
  const installed = applyDesktopProvider(base, options) as Record<string, any>;
  assert.equal(installed.model, "gpt-6.3-astra");
  assert.equal(installed.model_provider, "openai");
  assert.equal(installed.model_catalog_json, undefined);
  assert.deepEqual(installed.model_providers.openai, { name: "OpenAI" });
  assert.equal(installed.model_providers.tokenplan.wire_api, "responses");
  assert.equal(installed.model_providers.tokenplan.requires_openai_auth, false);
  assert.equal(installed.model_providers.tokenplan.model_catalog_url, options.catalogUrl);
  assert.equal(installed.hooks, undefined);

  const restored = restoreDesktopConfig(installed, base, { ...options, profile: applyProfile({}, options) });
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), base);
});
