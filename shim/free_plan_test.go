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
