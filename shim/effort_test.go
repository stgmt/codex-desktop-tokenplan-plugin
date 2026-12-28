package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// РИСК: эти тесты используют локальный ответ каталога. Тело запроса, которое
// отправляет настоящий Codex, отдельно проверяет scripts/session-smoke.mjs.
const reasoningCatalog = `{"models":[{
	"slug":"flex","display_name":"Tokenplan · Flexible","description":"owner text",
	"context_window":32768,"max_output_tokens":4000,"input_modalities":["text","image"],
	"default_reasoning_level":"high","supported_reasoning_levels":[
	{"effort":"medium","description":"first"},{"effort":"high","description":"chosen"}]}]}`

func TestServerDefinesPickerAndDefault(t *testing.T) {
	models, err := parseCatalog([]byte(reasoningCatalog))
	if err != nil || len(models) != 1 {
		t.Fatal(err)
	}
	m := models[0]
	picker := m.pickerEntry()
	if picker["defaultReasoningEffort"] != "high" || picker["description"] != "owner text" ||
		picker["displayName"] != "Tokenplan · Flexible" || *m.ContextWindow != 32768 || *m.MaxOutput != 4000 {
		t.Fatal(picker)
	}
	if m.effort("ultra") != "high" || m.effort("medium") != "medium" || m.effort("") != "high" {
		t.Fatal("model capabilities did not control the effort")
	}
	for _, invalid := range []struct{ from, to string }{
		{`"medium"`, `"typo"`}, {`"medium"`, `"high"`},
		{`"default_reasoning_level":"high"`, `"default_reasoning_level":"xhigh"`},
		{`"default_reasoning_level":"high"`, `"default_reasoning_level":null`},
		{`"supported_reasoning_levels"`, `"ignored_levels"`},
		{`["text","image"]`, `[]`}, {`"image"`, `"audio"`},
		{`32768`, `0`}, {`4000`, `-1`},
	} {
		input := strings.Replace(reasoningCatalog, invalid.from, invalid.to, 1)
		if got, err := parseCatalog([]byte(input)); err == nil || len(got) > 0 {
			t.Errorf("accepted invalid %s -> %s", invalid.from, invalid.to)
		}
	}
}

func prepareRequest(t *testing.T, policy *effortPolicy, line string) map[string]any {
	t.Helper()
	forward, rejection := policy.prepare([]byte(line))
	var out struct{ Params map[string]any }
	if len(rejection) > 0 || json.Unmarshal(forward, &out) != nil {
		t.Fatalf("rejected: %s", rejection)
	}
	return out.Params
}

func TestEffortOnlyBindsConfirmedTokenplanThread(t *testing.T) {
	catalogGateway(t, reasoningCatalog)
	const open = `{"id":1,"method":"thread/start","params":{"model":"flex","modelProvider":"tokenplan","config":{"model_reasoning_effort":"xhigh","other":42}}}`
	const turn = `{"id":"a","method":"turn/start","params":{"threadId":"id","model":"flex","effort":"xhigh"}}`
	for _, tc := range []struct{ name, response string }{
		{"unconfirmed", `{"id":2,"result":{"model":"flex","modelProvider":"tokenplan","thread":{"id":"id"}}}`},
		{"failed", `{"id":1,"error":{"code":-32000}}`},
		{"native", `{"id":1,"result":{"model":"flex","modelProvider":"openai","thread":{"id":"id"}}}`},
		{"mismatched provider", `{"id":1,"result":{"model":"flex","modelProvider":"tokenplan","thread":{"id":"id","modelProvider":"other"}}}`},
		{"mismatched model", `{"id":1,"result":{"model":"unrelated","modelProvider":"tokenplan","thread":{"id":"id"}}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			policy := newEffortPolicy(&catalogSource{})
			config := prepareRequest(t, policy, open)["config"].(map[string]any)
			if config["model_reasoning_effort"] != "high" || config["other"] != float64(42) {
				t.Fatal(config)
			}
			policy.observe([]byte(tc.response))
			if f, r := policy.prepare([]byte(turn)); string(f) != turn || len(r) > 0 {
				t.Fatal("unconfirmed thread intercepted")
			}
		})
	}
}

func TestEffortChangesAndRefusals(t *testing.T) {
	var body atomic.Value
	body.Store(reasoningCatalog)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, body.Load().(string)) }))
	defer server.Close()
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("TOKENPLAN_CATALOG_URL", server.URL)
	policy := newEffortPolicy(&catalogSource{})
	const open = `{"id":"start","method":"thread/resume","params":{"model":"flex","modelProvider":"tokenplan","config":{"model_reasoning_effort":"medium"}}}`
	prepareRequest(t, policy, open)
	policy.observe([]byte(`{"id":"start","result":{"model":"flex","modelProvider":"tokenplan","thread":{"id":"one"}}}`))
	const turn = `{"id":3,"method":"turn/start","params":{"threadId":"one"}}`
	const choose = `{"id":3,"method":"turn/start","params":{"threadId":"one","effort":"high"}}`
	const other = `{"id":4,"method":"turn/start","params":{"threadId":"two","model":"flex","effort":"xhigh"}}`
	if out, r := policy.prepare([]byte(other)); string(out) != other || r != nil {
		t.Fatal("other chat intercepted")
	}
	if got := prepareRequest(t, policy, choose)["effort"]; got != "high" {
		t.Fatal(got)
	}
	policy.observe([]byte(`{"id":3,"error":{"code":-1}}`))
	if got := prepareRequest(t, policy, turn)["effort"]; got != "medium" {
		t.Fatal("selection changed on failed turn", got)
	}
	policy.observe([]byte(`{"id":3,"result":{"turn":{"id":"t"}}}`))
	body.Store(strings.Replace(reasoningCatalog, `"medium"`, `"low"`, 1))
	if got := prepareRequest(t, policy, turn)["effort"]; got != "high" {
		t.Fatal("stale effort", got)
	}
	policy.observe([]byte(`{"id":3,"result":{"turn":{"id":"t"}}}`))
	body.Store(plainCatalog("flex"))
	const plan = `{"id":3,"method":"turn/start","params":{"threadId":"one","effort":"none","collaborationMode":{"mode":"plan","settings":{"model":"flex","developer_instructions":"keep","reasoning_effort":"high"}}}}`
	got := prepareRequest(t, policy, plan)
	mode := got["collaborationMode"].(map[string]any)
	settings := mode["settings"].(map[string]any)
	if _, present := got["effort"]; present || mode["mode"] != "plan" || settings["reasoning_effort"] != nil || settings["developer_instructions"] != "keep" {
		t.Fatal(got)
	}
	policy.observe([]byte(`{"id":3,"result":{"turn":{"id":"t"}}}`))
	body.Store(plainCatalog("other"))
	if f, r := policy.prepare([]byte(turn)); f != nil || !bytes.Contains(r, []byte("unavailable")) {
		t.Fatal("revoked model allowed")
	}
	body.Store(reasoningCatalog)
	t.Setenv("CODEX_HOME", t.TempDir())
	path := filepath.Join(codexHome(), "tokenplan")
	if err := os.MkdirAll(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "credential.json"), []byte(`{"api_key":"test-only"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if f, r := policy.prepare([]byte(turn)); f != nil || !bytes.Contains(r, []byte("login changed")) || bytes.Contains(r, []byte("test-only")) {
		t.Fatal("old user selection leaked")
	}
	policy.observe([]byte(`{"method":"thread/closed","params":{"threadId":"one"}}`))
	if f, r := policy.prepare([]byte(turn)); string(f) != turn || r != nil {
		t.Fatal("closed thread retained")
	}
}

func TestPickerLoginChangeDoesNotReuseNegativeCacheOrSelection(t *testing.T) {
	first := catalogGateway(t, plainCatalog("shared"))
	catalog := &catalogSource{}
	policy := newEffortPolicy(catalog)
	if len(catalog.get()) != 1 {
		t.Fatal("first login should see its model")
	}
	catalog.setAdded(map[string]bool{"shared": true})
	second := catalogGateway(t, plainCatalog("shared"))
	const start = `{"id":7,"method":"thread/start","params":{"model":"shared","modelProvider":"tokenplan"}}`
	if f, r := policy.prepare([]byte(start)); f != nil || !bytes.Contains(r, []byte("login changed")) {
		t.Fatal("second login used the previous picker")
	}
	second.Close()
	if len(catalog.get()) != 0 {
		t.Fatal("failed request must clear picker")
	}
	t.Setenv("TOKENPLAN_CATALOG_URL", first.URL)
	if len(catalog.get()) != 1 {
		t.Fatal("another login inherited the negative cache")
	}
	if len(catalog.get()) != 1 {
		t.Fatal("previous login suppressed a subsequent refresh")
	}
	catalog.setAdded(map[string]bool{"shared": true})
	prepareRequest(t, policy, start)
}

func TestExplicitEffortRejectedBeforeGeneration(t *testing.T) {
	catalogGateway(t, reasoningCatalog)
	policy := newEffortPolicy(&catalogSource{})
	prepareRequest(t, policy, `{"id":1,"method":"thread/start","params":{"model":"flex","modelProvider":"tokenplan","config":{"model_reasoning_effort":"medium"}}}`)
	policy.observe([]byte(`{"id":1,"result":{"model":"flex","modelProvider":"tokenplan","thread":{"id":"chat"}}}`))
	for _, choice := range []string{
		`"effort":"xhigh"`,
		`"effort":"unknown-choice"`,
		`"effort":""`,
		`"collaborationMode":{"settings":{"reasoning_effort":"unknown-choice","model":"flex"}}`,
	} {
		f, r := policy.prepare([]byte(`{"id":"test","method":"turn/start","params":{"threadId":"chat",` + choice + `}}`))
		if f != nil || !bytes.Contains(r, []byte(`"id":"test"`)) || !bytes.Contains(r, []byte(`"code":-32602`)) ||
			!bytes.Contains(r, []byte("medium, high")) || bytes.Contains(r, []byte("unknown-choice")) {
			t.Fatalf("invalid choice %q was forwarded or not explained: %s", choice, r)
		}
		if len(policy.pending) != 0 {
			t.Fatal("pending update after rejection")
		}
	}
	if got := prepareRequest(t, policy, `{"id":3,"method":"turn/start","params":{"threadId":"chat"}}`)["effort"]; got != "medium" {
		t.Fatal("rejected update replaced previous selection", got)
	}
}

func TestEffortNativeChatIsNeverBoundByMatchingModelName(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { calls.Add(1); fmt.Fprint(w, reasoningCatalog) }))
	defer server.Close()
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("TOKENPLAN_CATALOG_URL", server.URL)
	policy := newEffortPolicy(&catalogSource{})
	for _, provider := range []string{"openai", "foreign"} {
		for _, method := range []string{"thread/start", "thread/resume", "thread/fork"} {
			line := fmt.Sprintf(`{"id":1,"method":%q,"params":{"model":"flex","modelProvider":%q,"config":{"model_reasoning_effort":"xhigh"}}}`, method, provider)
			if f, r := policy.prepare([]byte(line)); string(f) != line || r != nil {
				t.Fatalf("modified %s %s", provider, method)
			}
			policy.observe([]byte(fmt.Sprintf(`{"id":1,"result":{"model":"flex","modelProvider":%q,"thread":{"id":"id"}}}`, provider)))
			turn := `{"id":2,"method":"turn/start","params":{"threadId":"id","model":"flex","effort":"xhigh"}}`
			if f, r := policy.prepare([]byte(turn)); string(f) != turn || r != nil {
				t.Fatal("native turn changed")
			}
		}
	}
	if calls.Load() != 0 {
		t.Fatal("native chat contacted the Tokenplan gateway")
	}
}
