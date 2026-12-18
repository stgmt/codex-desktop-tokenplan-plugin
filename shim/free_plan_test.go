package main

import (
	"encoding/json"
	"sync"
	"testing"
	"time"
)

// Observed native Codex Desktop model list on a free ChatGPT account
// (16.12.2026): gpt-6.3-astra is absent; only the free models are exposed.
// The shim must not assume the paid native catalog and must keep the native
// entries while adding Tokenplan models.
func TestModelListKeepsFreeNativeModelsAndAddsTokenplan(t *testing.T) {
	catalog := &catalogSource{
		models: []tpModel{{
			Slug:        "deepseek-flash",
			DisplayName: "DeepSeek V4.1 Flash",
			Description: "October 17 update",
			Efforts:     []string{"low", "high", "max"},
			Modalities:  []string{"text", "image"},
		}},
		fetchedAt: time.Now(),
	}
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
	catalog := &catalogSource{
		models:    []tpModel{{Slug: "deepseek-flash"}},
		fetchedAt: time.Now(),
	}
	line := []byte(`{"jsonrpc":"2.0","id":7,"method":"thread/start","params":{"model":"deepseek-flash","modelProvider":"openai"}}`)
	out := clientLine(line, catalog, map[string]bool{}, &sync.Mutex{})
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
