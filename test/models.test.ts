import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_EFFORTS,
  FALLBACK_CONTEXT,
  FALLBACK_OUTPUT,
  modelLimits,
  toCodexCatalog,
  toCodexModel,
} from "../src/models.ts";

test("a gateway model becomes a Codex model", () => {
  const catalog = toCodexCatalog({
    data: [
      {
        id: "tp-model-1",
        name: "Tokenplan One",
        context_length: 200_000,
        capabilities: { reasoning: { supported: true, efforts: ["high", "low"] } },
      },
    ],
  });
  assert.equal(catalog.models.length, 1);
  const model = catalog.models[0]!;
  assert.equal(model.slug, "tp-model-1");
  assert.equal(model.display_name, "Tokenplan · One");
  assert.equal(model.description, "Модель Tokenplan для нового чата");
  assert.equal(model.context_window, 200_000);
  assert.deepEqual(
    model.supported_reasoning_levels.map((level) => level.effort),
    ["low", "high"],
  );
  assert.equal(model.default_reasoning_level, "low");
  assert.equal(model.shell_type, "unified_exec");
  assert.equal(model.visibility, "list");
  assert.equal(model.supported_in_api, true);
  assert.ok(model.base_instructions.length > 0);
});

test("the model label identifies Tokenplan once without changing the model ID", () => {
  for (const display_name of ["DeepSeek", "Tokenplan · DeepSeek", "tokenplan · DeepSeek", " Tokenplan DeepSeek "]) {
    const model = toCodexModel({ id: "deepseek-flash", display_name, description: "Быстрая модель" }, 1)!;
    assert.equal(model.slug, "deepseek-flash");
    assert.equal(model.display_name, "Tokenplan · DeepSeek");
    assert.equal(model.description, "Быстрая модель");
  }
  assert.equal(toCodexModel({ id: "deepseek-flash" }, 1)!.display_name, "Tokenplan · deepseek-flash");
});

test("reasoning defaults on with the owner effort list, and supported=false is respected", () => {
  const plain = toCodexModel({ id: "plain" }, 1)!;
  assert.deepEqual(
    plain.supported_reasoning_levels.map((level) => level.effort),
    [...DEFAULT_EFFORTS],
  );
  assert.equal(plain.default_reasoning_level, "medium");

  const noReasoning = toCodexModel(
    { id: "noreason", capabilities: { reasoning: { supported: false } } },
    1,
  )!;
  assert.deepEqual(noReasoning.supported_reasoning_levels, []);
  assert.equal(noReasoning.default_reasoning_level, null);

  const explicit = toCodexModel({ id: "exp", reasoning_effort: ["max", "low"] }, 1)!;
  assert.deepEqual(
    explicit.supported_reasoning_levels.map((level) => level.effort),
    ["low", "max"],
  );
});

test("context and output fall back to the owner DTO values", () => {
  assert.equal(FALLBACK_CONTEXT, 1_048_576);
  assert.equal(FALLBACK_OUTPUT, 384_000);
  const bare = toCodexModel({ id: "bare" }, 1)!;
  assert.equal(bare.context_window, FALLBACK_CONTEXT);
  assert.deepEqual(modelLimits({}), { context: FALLBACK_CONTEXT, output: FALLBACK_OUTPUT });
  assert.deepEqual(modelLimits({ limit: { context: 999, output: 111 } }), { context: 999, output: 111 });
  assert.deepEqual(modelLimits({ max_output_tokens: 42 }), { context: FALLBACK_CONTEXT, output: 42 });
});

test("bare array and {models} payloads map, entries without an id are dropped", () => {
  assert.deepEqual(toCodexCatalog({ data: [] }).models, []);
  const catalog = toCodexCatalog([{ id: "a" }, { name: "no-id" }, { id: "b", input_modalities: ["text", "image/png"] }]);
  assert.deepEqual(
    catalog.models.map((m) => [m.slug, m.priority]),
    [
      ["a", 1],
      ["b", 2],
    ],
  );
  assert.deepEqual(catalog.models[1]!.input_modalities, ["text", "image"]);
  assert.deepEqual(
    toCodexCatalog({ models: [{ id: "c" }] }).models.map((m) => m.slug),
    ["c"],
  );
});
