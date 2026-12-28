import assert from "node:assert/strict";
import { test } from "node:test";

import { toCodexCatalog, toCodexModel } from "../src/models.ts";

test("the diagnostic snapshot uses gateway metadata, including a non-first default", () => {
  const model = toCodexCatalog({data:[{id:"unrelated",name:"Provider model",limit:{context:32000,output:2000},
    description:"Provider description",modalities:{input:["text","image"]},
    capabilities:{reasoning:{supported:true,effort:["medium","high"],default_effort:"high"}}}]}).models[0]!;
  assert.equal(model.default_reasoning_level,"high");
  assert.deepEqual(model.supported_reasoning_levels.map(x=>x.effort),["medium","high"]);
  assert.equal(model.context_window,32000);
  assert.equal(model.max_output_tokens,2000);
  assert.deepEqual(model.input_modalities,["text","image"]);
  assert.equal(model.description,"Provider description");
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

test("a missing or disabled capability does not invent levels, tokens or modalities", () => {
  for (const raw of [{id:"bare"},{id:"disabled",capabilities:{reasoning:{supported:false,effort:[],default_effort:null}}}]) {
    const m=toCodexModel(raw,1)!;
    assert.deepEqual(m.supported_reasoning_levels,[]);
    assert.equal(m.default_reasoning_level,null);
    assert.equal(m.max_output_tokens,undefined);
    assert.equal(m.context_window,undefined);
    assert.deepEqual(m.input_modalities,[]);
  }
});

test("inconsistent model facts fail before replacing a valid snapshot", () => {
  for (const reasoning of [
    {supported:true,effort:[]}, {supported:false,effort:["low"]}, {supported:true,effort:["high"],default_effort:"max"},
    {supported:true,effort:["low","low"]}, {supported:true,effort:["unknown"]},
  ]) assert.throws(()=>toCodexModel({id:"test",capabilities:{reasoning}},1));
  assert.throws(()=>toCodexCatalog({data:[{id:"a"},{id:"a"}]}));
  assert.throws(()=>toCodexModel({id:"test",limit:{context:10,output:20}},1));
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
