package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestThreadSearchPolicy(t *testing.T) {
	catalog := &catalogSource{models: []tpModel{{Slug: "deepseek-flash"}}, fetchedAt: time.Now()}
	run := func(line []byte) []byte { return clientLine(line, catalog, map[string]bool{}, &sync.Mutex{}) }
	for _, method := range []string{"thread/start", "thread/resume", "thread/fork"} {
		for idx, params := range []string{
			`{"model":"deepseek-flash","modelProvider":"openai","threadId":"chat"}`,
			`{"modelProvider":"tokenplan","threadId":"chat","config":null}`,
			`{"model":"deepseek-flash","modelProvider":"tokenplan","threadId":"chat","config":{"web_search":"live","model_provider":"openai","other":42}}`,
			`{"config":{"model_provider":"tokenplan","web_search":"cached"},"threadId":"chat"}`,
		} {
			t.Run(fmt.Sprintf("%s/%d", method, idx), func(t *testing.T) {
				input := []byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":"q","method":%q,"params":%s,"extra":"keep"}`, method, params))
				out := run(input)
				var doc struct {
					ID     string
					Method string
					Extra  string
					Params struct {
						ModelProvider string
						ThreadID      string
						Config        map[string]any
					}
				}
				if json.Unmarshal(out, &doc) != nil || doc.Method != method || doc.ID != "q" || doc.Extra != "keep" || doc.Params.ThreadID != "chat" || doc.Params.ModelProvider != "tokenplan" || doc.Params.Config["web_search"] != "disabled" {
					t.Fatalf("unexpected rewrite: %s", out)
				}
				if idx == 2 && (doc.Params.Config["model_provider"] != "tokenplan" || doc.Params.Config["other"] != float64(42)) {
					t.Fatalf("config lost: %s", out)
				}
				if !bytes.Equal(out, run(out)) {
					t.Fatal("not idempotent")
				}
			})
		}
	}
}
func TestNativeAndForeignRequestsAreUntouched(t *testing.T) {
	catalog := &catalogSource{models: []tpModel{{Slug: "deepseek-flash"}}, fetchedAt: time.Now()}
	for _, raw := range []string{
		`{"id":1,"method":"thread/start","params":{"model":"native","config":{"web_search":"live"}}}`,
		`{"id":1,"method":"thread/resume","params":{"threadId":"native"}}`,
		`{"id":1,"method":"thread/fork","params":{"model":"deepseek-flash","modelProvider":"another"}}`,
		`{"id":1,"method":"thread/start","params":{"model":"deepseek-flash","config":{"model_provider":"another"}}}`,
		`{"id":1,"method":"thread/start","params":{"model":"deepseek-flash","config":false}}`,
		`{"id":1,"method":"thread/start","params":{"modelProvider":"tokenplan","config":{"web_search":"disabled"}}}`,
		`{"id":1,"method":"turn/start","params":{"model":"deepseek-flash"}}`,
		`{"id":1,"method":"thread/fork","params":{"threadId":"x","config":{"web_search":"live"}}}`,
		`{"id":1,"method":"thread/start","params":{"model":"deepseek-flash","modelProvider":3}}`,
	} {
		if got := clientLine([]byte(raw), catalog, map[string]bool{}, &sync.Mutex{}); string(got) != raw {
			t.Errorf("foreign or malformed request modified: %s", got)
		}
	}
}
