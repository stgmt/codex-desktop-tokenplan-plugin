package main

import (
	"bytes"
	"encoding/json"
	"sync"
	"testing"
)

// Observed native Codex Desktop model list on a free ChatGPT account
// (16.12.2026): gpt-6.3-astra is absent; only the free models are exposed.
// The shim must not assume the paid native catalog and must keep the native
// entries while adding Tokenplan models.
func TestModelListKeepsFreeNativeModelsAndAddsTokenplan(t *testing.T) {
	catalogGateway(t, `{"models":[{"slug":"deepseek-flash","display_name":"DeepSeek V4.1 Flash","description":"October 17 update","supported_reasoning_levels":[{"effort":"low"},{"effort":"high"},{"effort":"max"}],"input_modalities":["text","image"]}]}`)
	catalog := &catalogSource{}
	line := []byte(`{"jsonrpc":"2.0","id":"model/list:free","result":{"data":[{"id":"gpt-6-luna","model":"gpt-6-luna","displayName":"GPT-6-Luna"},{"id":"gpt-5.6-luna","model":"gpt-5.6-luna","displayName":"GPT-5.6-Luna"}]}}`)
	pending := map[string]bool{
		idKey(json.RawMessage(`"model/list:free"`)): true,
	}
	out := serverLine(line, catalog, pending, &sync.Mutex{})
	if len(pending) != 0 {
		t.Fatalf("pending merge was not consumed: %v", pending)
	}
	var resp struct {
		Result struct {
			Data []map[string]json.RawMessage `json:"data"`
		} `json:"result"`
	}
	if err := json.Unmarshal(out, &resp); err != nil {
		t.Fatalf("model/list response is not valid JSON: %v", err)
	}
	names := map[string]bool{}
	for _, item := range resp.Result.Data {
		var name string
		if err := json.Unmarshal(item["model"], &name); err == nil {
			names[name] = true
		}
	}
	if len(resp.Result.Data) != 3 || !names["gpt-6-luna"] || !names["gpt-5.6-luna"] || !names["deepseek-flash"] {
		t.Fatalf("want free native models plus deepseek-flash, got %v", names)
	}
	if string(resp.Result.Data[0]["displayName"]) != "\"GPT-6-Luna\"" ||
		string(resp.Result.Data[2]["displayName"]) != "\"Tokenplan · DeepSeek V4.1 Flash\"" {
		t.Fatal("only the added model should get a Tokenplan label")
	}
}

func TestPickerBrandsOnlyTheDisplayName(t *testing.T) {
	for _, name := range []string{"DeepSeek", "Tokenplan · DeepSeek", "tokenplan · DeepSeek", " Tokenplan DeepSeek "} {
		entry := (tpModel{Slug: "deepseek-flash", DisplayName: name}).pickerEntry()
		if entry["displayName"] != "Tokenplan · DeepSeek" || entry["model"] != "deepseek-flash" || entry["id"] != "deepseek-flash" {
			t.Fatalf("unexpected identity for %q: %v", name, entry)
		}
	}
	if (tpModel{Slug: "deepseek-flash"}).pickerEntry()["displayName"] != "Tokenplan · deepseek-flash" {
		t.Fatal("missing label must use the model ID")
	}
}

func TestThreadStartRoutesTokenplanModelOnFreeNativeAccount(t *testing.T) {
	catalogGateway(t, `{"models":[{"slug":"deepseek-flash"}]}`)
	catalog := &catalogSource{}
	pending := map[string]bool{}
	var mu sync.Mutex
	clientLine([]byte(`{"jsonrpc":"2.0","id":1,"method":"model/list","params":{}}`), catalog, pending, &mu)
	merged := serverLine([]byte(`{"jsonrpc":"2.0","id":1,"result":{"data":[{"id":"gpt-6-luna","model":"gpt-6-luna","displayName":"GPT-6-Luna"}]}}`), catalog, pending, &mu)
	if !bytes.Contains(merged, []byte(`"deepseek-flash"`)) {
		t.Fatalf("tokenplan model was not added to free native picker: %s", merged)
	}
	line := []byte(`{"jsonrpc":"2.0","id":7,"method":"thread/start","params":{"model":"deepseek-flash","modelProvider":"openai"}}`)
	out := clientLine(line, catalog, pending, &mu)
	var req struct {
		Params struct {
			ModelProvider string `json:"modelProvider"`
			Model         string `json:"model"`
		} `json:"params"`
	}
	if err := json.Unmarshal(out, &req); err != nil {
		t.Fatalf("thread/start response is not valid JSON: %v", err)
	}
	if req.Params.ModelProvider != tokenplanProviderID || req.Params.Model != "deepseek-flash" {
		t.Fatalf("want tokenplan/deepseek-flash, got %+v", req.Params)
	}
}

func TestPickerPreservesNativeMetadataAndAvoidsDuplicateEntries(t *testing.T) {
	// РИСК: локальный каталог имитирует повтор модели, а не работающую подписку.
	catalogGateway(t, `{"models":[{"slug":"tp"},{"slug":"tp"}]}`)
	catalog := &catalogSource{}
	pending := map[string]bool{"1": true}
	line := []byte(`{"id":1,"result":{"data":[{"model":"native","isDefault":true}],"nextCursor":null,"extension":42}}`)
	out := serverLine(line, catalog, pending, &sync.Mutex{})
	var resp struct {
		Result struct {
			Data []struct {
				Model     string
				IsDefault bool
			}
			NextCursor json.RawMessage
			Extension  int
		}
	}
	if json.Unmarshal(out, &resp) != nil || string(resp.Result.NextCursor) != "null" || resp.Result.Extension != 42 {
		t.Fatalf("lost native response fields: %s", out)
	}
	items := resp.Result.Data
	if len(items) != 2 || !items[0].IsDefault || items[1].Model != "tp" || items[1].IsDefault {
		t.Fatalf("unexpected merged list: %s", out)
	}
}

func TestPickerDoesNotCopyNativeModelSettingsToTokenplan(t *testing.T) {
	// РИСК: проверяем протокол с локальным каталогом, не отрисовку в Desktop.
	catalogGateway(t, `{"models":[
		{"slug":"reason","display_name":"Reason","description":"Tokenplan model","default_reasoning_level":"low","supported_reasoning_levels":[{"effort":"low","description":"Fast"}],"input_modalities":["text"]},
		{"slug":"plain","display_name":"Plain","default_reasoning_level":null,"supported_reasoning_levels":[],"input_modalities":["text","image"]}
	]}`)
	line := []byte(`{"id":1,"result":{"data":[{"id":"native","model":"native","displayName":"Native","hidden":true,"upgrade":"paid","isDefault":true,"defaultServiceTier":"priority","serviceTiers":[{"id":"priority"}],"defaultReasoningEffort":"xhigh","supportedReasoningEfforts":[{"reasoningEffort":"xhigh","description":"Deep"}],"inputModalities":["text","image"],"experimentalNativeField":true}]}}`)
	out := serverLine(line, &catalogSource{}, map[string]bool{"1": true}, &sync.Mutex{})
	var response struct {
		Result struct{ Data []map[string]json.RawMessage }
	}
	if json.Unmarshal(out, &response) != nil || len(response.Result.Data) != 3 {
		t.Fatalf("bad model list: %s", out)
	}
	data := response.Result.Data
	if string(data[0]["experimentalNativeField"]) != "true" || string(data[0]["defaultServiceTier"]) != `"priority"` {
		t.Fatal("native model changed")
	}
	for i, m := range data[1:] {
		if m["experimentalNativeField"] != nil || string(m["hidden"]) != "false" || string(m["isDefault"]) != "false" || string(m["upgrade"]) != "null" || string(m["serviceTiers"]) != "[]" || string(m["defaultServiceTier"]) != "null" {
			t.Errorf("unexpected native capabilities for model %d: %s", i, m)
		}
	}
	var levels []struct{ ReasoningEffort, Description string }
	if json.Unmarshal(data[1]["supportedReasoningEfforts"], &levels) != nil || len(levels) != 1 || levels[0].ReasoningEffort != "low" || levels[0].Description != "Fast" || string(data[1]["defaultReasoningEffort"]) != `"low"` || string(data[1]["inputModalities"]) != `["text"]` {
		t.Errorf("wrong capabilities for reason: %s", data[1])
	}
	if string(data[2]["defaultReasoningEffort"]) != `"none"` || string(data[2]["supportedReasoningEfforts"]) != "[]" || string(data[2]["inputModalities"]) != `["text","image"]` {
		t.Errorf("wrong capabilities for plain: %s", data[2])
	}
}

func TestPickerDoesNotRouteAcrossIncompleteNativePages(t *testing.T) {
	// РИСК: страницы и локальный ответ повторяют форму JSON-RPC, не запускают Desktop.
	catalogGateway(t, `{"models":[{"slug":"second-native"},{"slug":"tp"}]}`)
	for _, page := range []struct {
		name, params, result string
	}{
		{"first", `{"cursor":null}`, `{"data":[{"model":"first-native"}],"nextCursor":"x"}`},
		{"continuation", `{"cursor":"x"}`, `{"data":[{"model":"second-native"}],"nextCursor":null}`},
	} {
		t.Run(page.name, func(t *testing.T) {
			catalog := &catalogSource{added: map[string]bool{"second-native": true}}
			pending := map[string]bool{}
			var mu sync.Mutex
			clientLine([]byte(`{"method":"model/list","id":1,"params":`+page.params+`}`), catalog, pending, &mu)
			line := []byte(`{"id":1,"result":` + page.result + `}`)
			if got := serverLine(line, catalog, pending, &mu); !bytes.Equal(got, line) || len(pending) != 0 {
				t.Fatalf("modified a partial picker or kept its pending id: %s", got)
			}
			native := []byte(`{"method":"thread/start","id":2,"params":{"modelProvider":"openai","model":"second-native"}}`)
			if got := clientLine(native, catalog, pending, &mu); !bytes.Equal(got, native) {
				t.Fatalf("redirected a native model after incomplete model/list: %s", got)
			}
			clientLine([]byte(`{"method":"model/list","id":3,"params":{"cursor":null}}`), catalog, pending, &mu)
			got := serverLine([]byte(`{"id":3,"result":{"data":[{"model":"second-native"}],"nextCursor":null}}`), catalog, pending, &mu)
			if !bytes.Contains(got, []byte(`"tp"`)) || !catalog.isAdded("tp") || catalog.isAdded("second-native") {
				t.Fatalf("did not recover from a complete response: %s", got)
			}
			clientLine([]byte(`{"method":"model/list","id":4,"params":{"modelProvider":"another","cursor":"y"}}`), catalog, pending, &mu)
			_ = serverLine([]byte(`{"id":4,"result":{"data":[{"model":"tp"}]}}`), catalog, pending, &mu)
			if !catalog.isAdded("tp") {
				t.Fatal("foreign provider cleared the default picker")
			}
		})
	}
}
