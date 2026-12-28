package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
)

// РИСК: локальный сервер возвращает тестовые модели без уровней рассуждения.
// Реальный app-server с разными наборами уровней проверяет session-smoke.mjs.
func plainCatalog(slugs ...string) string {
	models := make([]map[string]any, 0, len(slugs))
	for _, slug := range slugs {
		models = append(models, map[string]any{"slug": slug, "display_name": slug, "description": "Test",
			"input_modalities": []string{"text"}, "supported_reasoning_levels": []any{}, "default_reasoning_level": nil})
	}
	data, _ := json.Marshal(map[string]any{"models": models})
	return string(data)
}

func catalogGateway(t *testing.T, body string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("TOKENPLAN_CATALOG_URL", srv.URL)
	return srv
}

func TestSavedThreadReadFailureReturnsExplicitError(t *testing.T) {
	line := []byte(`{"jsonrpc":"2.0","id":42,"method":"thread/fork","params":{"threadId":"one"}}`)
	for _, response := range []string{
		`"error":{"code":-32601,"message":"unknown method"}`,
		`"result":{"thread":{"id":"other","modelProvider":"tokenplan","model":"deepseek-flash"}}`,
		`"result":{"thread":{"id":"one","modelProvider":"tokenplan"}}`,
		`"result":{"thread":{"id":"one","modelProvider":""}}`,
		`"result":{}`,
	} {
		var q threadLookup
		forward, got := q.resolve(line, func(request []byte) error {
			var msg rpcMessage
			if err := json.Unmarshal(request, &msg); err != nil {
				t.Fatal(err)
			}
			if !q.consume([]byte(fmt.Sprintf(`{"id":%s,%s}`, msg.ID, response))) {
				t.Fatal("lookup reply leaked or ignored")
			}
			return nil
		})
		if forward != nil {
			t.Fatalf("ambiguous request was still forwarded: %s", forward)
		}
		if bytes.Equal(got, line) {
			t.Fatalf("ambiguous request fell back to forwarding: %s", response)
		}
		var resp struct {
			ID    json.RawMessage `json:"id"`
			Error *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
			Result json.RawMessage `json:"result"`
		}
		if err := json.Unmarshal(got, &resp); err != nil {
			t.Fatalf("not a JSON-RPC error response: %s: %v", got, err)
		}
		if string(resp.ID) != "42" || resp.Error == nil || resp.Error.Message == "" || len(resp.Result) != 0 {
			t.Fatalf("unexpected error response: %s", got)
		}
	}
}

func TestCatalogHasNoLocalFileFallback(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	if err := os.MkdirAll(filepath.Join(home, "tokenplan"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "tokenplan", "models.json"),
		[]byte(plainCatalog("stale-local")), 0600); err != nil {
		t.Fatal(err)
	}
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer gateway.Close()
	t.Setenv("TOKENPLAN_CATALOG_URL", gateway.URL)

	catalog := &catalogSource{}
	if got := catalog.get(); len(got) != 0 {
		t.Fatalf("local catalog file was served after gateway refusal: %+v", got)
	}
}

func TestCatalogRefreshFailureEmptyAndRevocationClearOldModels(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{
		{"failure", http.StatusInternalServerError, "oops"},
		{"refusal", http.StatusUnauthorized, `{"error":"revoked"}`},
		{"empty", http.StatusOK, `{"models":[]}`},
		{"malformed", http.StatusOK, `not-json`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if hits.Add(1) == 1 {
					_, _ = w.Write([]byte(plainCatalog("old-model")))
					return
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer gateway.Close()
			t.Setenv("CODEX_HOME", t.TempDir())
			t.Setenv("TOKENPLAN_CATALOG_URL", gateway.URL)

			catalog := &catalogSource{}
			if old := catalog.get(); len(old) != 1 || old[0].Slug != "old-model" {
				t.Fatalf("missing initial model: %+v", old)
			}
			if got := catalog.get(); len(got) != 0 {
				t.Fatalf("stale models survived refresh: %+v", got)
			}
			if got := catalog.get(); len(got) != 0 || hits.Load() != 2 {
				t.Fatalf("negative cache did not stay empty without hammering: models=%+v hits=%d", got, hits.Load())
			}
		})
	}
}

func TestRevokedModelDisappearsFromMergedPickerAndRouting(t *testing.T) {
	var catalogBody atomic.Value
	catalogBody.Store(plainCatalog("shared"))
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(catalogBody.Load().(string)))
	}))
	defer gateway.Close()
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("TOKENPLAN_CATALOG_URL", gateway.URL)

	catalog := &catalogSource{}
	pending := map[string]bool{}
	var mu sync.Mutex
	// Prime the merged picker through the real client/server boundary.
	clientLine([]byte(`{"jsonrpc":"2.0","id":1,"method":"model/list","params":{}}`), catalog, pending, &mu)
	merged := serverLine([]byte(`{"jsonrpc":"2.0","id":1,"result":{"data":[{"id":"native-only","model":"native-only"}]}}`), catalog, pending, &mu)
	if !bytes.Contains(merged, []byte(`"shared"`)) {
		t.Fatalf("gateway model not merged: %s", merged)
	}
	request := []byte(`{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{"model":"shared","modelProvider":"openai"}}`)
	var routed struct {
		Params struct {
			ModelProvider string `json:"modelProvider"`
		} `json:"params"`
	}
	if err := json.Unmarshal(clientLine(request, catalog, pending, &mu), &routed); err != nil || routed.Params.ModelProvider != tokenplanProviderID {
		t.Fatalf("confirmed picker model was not routed to tokenplan: %s", routed.Params.ModelProvider)
	}

	// The gateway revokes the model and now serves an empty catalog.
	catalogBody.Store(`{"models":[]}`)
	clientLine([]byte(`{"jsonrpc":"2.0","id":3,"method":"model/list","params":{}}`), catalog, pending, &mu)
	merged = serverLine([]byte(`{"jsonrpc":"2.0","id":3,"result":{"data":[{"id":"native-only","model":"native-only"}]}}`), catalog, pending, &mu)
	if bytes.Contains(merged, []byte(`"shared"`)) {
		t.Fatalf("merged picker kept revoked model: %s", merged)
	}
	if got := clientLine(request, catalog, pending, &mu); !bytes.Equal(got, request) {
		t.Fatalf("revoked model still routed to tokenplan: %s", got)
	}
}

func TestMatchingNativeSlugStaysNativeAndOnlyAddedModelRoutesOpenAI(t *testing.T) {
	catalogGateway(t, plainCatalog("shared", "tp-only"))
	catalog := &catalogSource{}
	pending := map[string]bool{}
	var mu sync.Mutex
	clientLine([]byte(`{"jsonrpc":"2.0","id":1,"method":"model/list","params":{}}`), catalog, pending, &mu)
	native := []byte(`{"jsonrpc":"2.0","id":1,"result":{"data":[{"id":"shared","model":"shared","displayName":"Native Shared"}]}}`)
	merged := serverLine(native, catalog, pending, &mu)
	if !bytes.Contains(merged, []byte(`"shared"`)) || !bytes.Contains(merged, []byte(`"tp-only"`)) {
		t.Fatalf("merged picker lost native shared or tp-only: %s", merged)
	}

	shared := []byte(`{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{"model":"shared","modelProvider":"openai"}}`)
	if got := clientLine(shared, catalog, pending, &mu); !bytes.Equal(got, shared) {
		t.Fatalf("native slug present in picker was hijacked to tokenplan: %s", got)
	}
	addedDefault := []byte(`{"jsonrpc":"2.0","id":3,"method":"thread/start","params":{"model":"tp-only"}}`)
	var routed struct {
		Params struct {
			ModelProvider string `json:"modelProvider"`
			Config        struct {
				WebSearch string `json:"web_search"`
			} `json:"config"`
		} `json:"params"`
	}
	if err := json.Unmarshal(clientLine(addedDefault, catalog, pending, &mu), &routed); err != nil ||
		routed.Params.ModelProvider != tokenplanProviderID || routed.Params.Config.WebSearch != "disabled" {
		t.Fatalf("added model with default provider was not routed: %+v (%v)", routed.Params, err)
	}
	addedOpenAI := []byte(`{"jsonrpc":"2.0","id":4,"method":"thread/start","params":{"model":"tp-only","modelProvider":"openai"}}`)
	if err := json.Unmarshal(clientLine(addedOpenAI, catalog, pending, &mu), &routed); err != nil ||
		routed.Params.ModelProvider != tokenplanProviderID {
		t.Fatalf("added model with explicit openai was not routed: %+v (%v)", routed.Params, err)
	}
	addedConfigOpenAI := []byte(`{"jsonrpc":"2.0","id":10,"method":"thread/start","params":{"model":"tp-only","config":{"model_provider":"openai","other":42}}}`)
	var routedConfig struct {
		Params struct {
			ModelProvider string `json:"modelProvider"`
			Config        struct {
				ModelProvider string `json:"model_provider"`
				Other         int    `json:"other"`
				WebSearch     string `json:"web_search"`
			} `json:"config"`
		} `json:"params"`
	}
	if err := json.Unmarshal(clientLine(addedConfigOpenAI, catalog, pending, &mu), &routedConfig); err != nil ||
		routedConfig.Params.ModelProvider != tokenplanProviderID ||
		routedConfig.Params.Config.ModelProvider != tokenplanProviderID ||
		routedConfig.Params.Config.Other != 42 ||
		routedConfig.Params.Config.WebSearch != "disabled" {
		t.Fatalf("added model with config openai was not routed: %+v (%v)", routedConfig.Params, err)
	}

	for _, raw := range []string{
		`{"jsonrpc":"2.0","id":5,"method":"thread/start","params":{"model":"tp-only","modelProvider":"another"}}`,
		`{"jsonrpc":"2.0","id":6,"method":"thread/start","params":{"model":"tp-only","config":{"model_provider":"another"}}}`,
		`{"jsonrpc":"2.0","id":7,"method":"thread/start","params":{"model":"native-only","modelProvider":"openai"}}`,
	} {
		if got := clientLine([]byte(raw), catalog, pending, &mu); string(got) != raw {
			t.Errorf("foreign or unconfirmed model modified: %s", got)
		}
	}
	for _, raw := range []string{
		`{"jsonrpc":"2.0","id":8,"method":"thread/start","params":{"model":"native-only","modelProvider":"tokenplan"}}`,
		`{"jsonrpc":"2.0","id":9,"method":"thread/start","params":{"model":"native-only","config":{"model_provider":"tokenplan"}}}`,
	} {
		var req struct {
			Params struct {
				ModelProvider string `json:"modelProvider"`
				Config        struct {
					ModelProvider string `json:"model_provider"`
				} `json:"config"`
			} `json:"params"`
		}
		out := clientLine([]byte(raw), catalog, pending, &mu)
		if err := json.Unmarshal(out, &req); err != nil || req.Params.ModelProvider != tokenplanProviderID ||
			bytes.Contains(out, []byte(`"web_search"`)) == false {
			t.Errorf("explicit tokenplan request lost: %s", out)
		}
	}
}

func TestOpenAIWithoutPickerConfirmationStaysUntouched(t *testing.T) {
	catalogGateway(t, plainCatalog("gateway-model"))
	catalog := &catalogSource{}
	if got := catalog.get(); len(got) != 1 || got[0].Slug != "gateway-model" {
		t.Fatalf("missing gateway model: %v", got)
	}
	request := []byte(`{"jsonrpc":"2.0","id":1,"method":"thread/start","params":{"model":"gateway-model","modelProvider":"openai"}}`)
	if got := clientLine(request, catalog, map[string]bool{}, &sync.Mutex{}); !bytes.Equal(got, request) {
		t.Fatalf("catalog contents alone hijacked openai: %s", got)
	}
	// An explicit foreign picker request does not confirm openai models either.
	pending := map[string]bool{}
	var mu sync.Mutex
	clientLine([]byte(`{"jsonrpc":"2.0","id":2,"method":"model/list","params":{"modelProvider":"another"}}`), catalog, pending, &mu)
	if out := serverLine([]byte(`{"jsonrpc":"2.0","id":2,"result":{"data":[{"id":"x","model":"x"}]}}`), catalog, pending, &mu); bytes.Contains(out, []byte("gateway-model")) {
		t.Fatalf("foreign provider list was merged: %s", out)
	}
	if got := clientLine(request, catalog, pending, &mu); !bytes.Equal(got, request) {
		t.Fatalf("foreign picker response confirmed openai model: %s", got)
	}
}

func TestModelListErrorAndMalformedResponseClearPickerConfirmation(t *testing.T) {
	for _, response := range []string{
		`{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"gateway down"}}`,
		`{"jsonrpc":"2.0","id":1,"result":{"data":[]}}`,
		`{"jsonrpc":"2.0","id":1,"result":"not-an-object"}`,
	} {
		catalogGateway(t, plainCatalog("shared"))
		catalog := &catalogSource{}
		pending := map[string]bool{}
		var mu sync.Mutex
		clientLine([]byte(`{"jsonrpc":"2.0","id":1,"method":"model/list","params":{}}`), catalog, pending, &mu)
		_ = serverLine([]byte(`{"jsonrpc":"2.0","id":1,"result":{"data":[{"id":"native","model":"native"}]}}`), catalog, pending, &mu)
		request := []byte(`{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{"model":"shared","modelProvider":"openai"}}`)
		if got := clientLine(request, catalog, pending, &mu); bytes.Equal(got, request) {
			t.Fatalf("first merged picker did not route shared: %s", got)
		}
		clientLine([]byte(`{"jsonrpc":"2.0","id":1,"method":"model/list","params":{}}`), catalog, pending, &mu)
		got := serverLine([]byte(response), catalog, pending, &mu)
		if len(pending) != 0 {
			t.Fatalf("model/list error left pending merge behind for %s: %v", response, pending)
		}
		if string(got) != response {
			t.Fatalf("model/list failure was modified: %s", got)
		}
		if next := clientLine(request, catalog, pending, &mu); !bytes.Equal(next, request) {
			t.Fatalf("stale picker confirmation survived %s: %s", response, next)
		}
	}
}
