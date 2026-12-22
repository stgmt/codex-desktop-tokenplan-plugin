package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestSavedThreadSearchPolicy(t *testing.T) {
	for _, method := range []string{"thread/resume", "thread/fork"} {
		for _, tc := range []struct {
			params   string
			lookup   bool
			provider string
		}{
			{`{"threadId":"chat","config":{"web_search":"live","other":42}}`, true, "tokenplan"},
			{`{"threadId":"chat","modelProvider":"tokenplan","config":{"other":42}}`, true, "tokenplan"},
			{`{"threadId":"chat"}`, true, "another"},
			{`{"threadId":"chat","modelProvider":"openai"}`, false, ""},
			{`{"threadId":"chat","model":"native"}`, false, ""},
			{`{"threadId":"chat","config":{"model_provider":"another"}}`, false, ""},
			{`{"threadId":"chat","config":{"model":"native"}}`, false, ""},
			{`{"threadId":"chat","path":"/local/other"}`, false, ""},
			{`{"threadId":"chat","history":[]}`, false, ""},
		} {
			line := []byte(fmt.Sprintf(`{"id":2,"method":%q,"params":%s}`, method, tc.params))
			var q threadLookup
			looked := false
			out := q.resolve(line, func(request []byte) error {
				looked = true
				var msg rpcMessage
				if json.Unmarshal(request, &msg) != nil || msg.Method != "thread/read" || !bytes.Contains(msg.Params, []byte(`"includeTurns":false`)) {
					t.Fatal(string(request))
				}
				if q.consume([]byte(`{"id":2,"result":{}}`)) {
					t.Fatal("intercepted unrelated client reply")
				}
				reply := []byte(fmt.Sprintf(`{"id":%s,"result":{"thread":{"id":"chat","modelProvider":%q,"model":"deepseek-flash"}}}`, msg.ID, tc.provider))
				if !q.consume(reply) {
					t.Fatal("internal reply leaked")
				}
				return nil
			})
			if looked != tc.lookup {
				t.Fatalf("%s: lookup=%t", line, looked)
			}
			if tc.provider != "tokenplan" {
				if !bytes.Equal(out, line) {
					t.Fatalf("foreign request changed: %s", out)
				}
				continue
			}
			got := clientLine(out, &catalogSource{}, map[string]bool{}, &sync.Mutex{})
			for _, want := range []string{`"model":"deepseek-flash"`, `"modelProvider":"tokenplan"`, `"web_search":"disabled"`, `"other":42`} {
				if !bytes.Contains(got, []byte(want)) {
					t.Fatalf("missing %s: %s", want, got)
				}
			}
		}
	}
}

func TestSavedThreadReadFailureAndLateReply(t *testing.T) {
	var q threadLookup
	line := []byte(`{"id":42,"method":"thread/fork","params":{"threadId":"one"}}`)
	for _, response := range []string{
		`"error":{"code":-32601,"message":"unknown method"}`,
		`"result":{"thread":{"id":"other","modelProvider":"tokenplan","model":"deepseek-flash"}}`,
		`"result":{"thread":{"id":"one","modelProvider":"tokenplan"}}`,
	} {
		got := q.resolve(line, func(request []byte) error {
			var msg rpcMessage
			if err := json.Unmarshal(request, &msg); err != nil {
				t.Fatal(err)
			}
			if !q.consume([]byte(fmt.Sprintf(`{"id":%q,"result":{}}`, lookupPrefix+"earlier"))) {
				t.Fatal("late private reply leaked")
			}
			if q.consume([]byte(`{"id":"tokenplan-thread-read-client","result":{}}`)) {
				t.Fatal("intercepted unrelated client reply")
			}
			if !q.consume([]byte(fmt.Sprintf(`{"id":%s,%s}`, msg.ID, response))) {
				t.Fatal("lookup reply leaked")
			}
			return nil
		})
		if !bytes.Equal(got, line) {
			t.Fatalf("unverified thread rerouted: %s", got)
		}
	}
}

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
