package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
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
			{`{"threadId":"chat"}`, true, "openai"},
			{`{"threadId":"chat","modelProvider":"openai"}`, false, ""},
			{`{"threadId":"chat","modelProvider":"openai","model":"deepseek-flash"}`, false, ""},
			{`{"threadId":"chat","model":"native"}`, true, "openai"},
			{`{"threadId":"chat","config":{"model_provider":"another"}}`, false, ""},
			{`{"threadId":"chat","config":{"model":"native"}}`, true, "another"},
			{`{"threadId":"chat","path":"/local/other"}`, true, "openai"},
			{`{"threadId":"chat","history":[]}`, false, ""},
		} {
			line := []byte(fmt.Sprintf(`{"id":2,"method":%q,"params":%s}`, method, tc.params))
			var q threadLookup
			looked := false
			out, reply := q.resolve(line, func(request []byte) error {
				looked = true
				var msg rpcMessage
				if json.Unmarshal(request, &msg) != nil || msg.Method != "thread/read" || !bytes.Contains(msg.Params, []byte(`"includeTurns":false`)) {
					t.Fatal(string(request))
				}
				if q.consume([]byte(`{"id":2,"result":{}}`)) {
					t.Fatal("intercepted unrelated client reply")
				}
				model := ""
				if tc.provider == tokenplanProviderID {
					model = "deepseek-flash"
				}
				reply := []byte(fmt.Sprintf(`{"id":%s,"result":{"thread":{"id":"chat","modelProvider":%q,"model":%q}}}`, msg.ID, tc.provider, model))
				if !q.consume(reply) {
					t.Fatal("internal reply leaked")
				}
				return nil
			})
			if reply != nil {
				t.Fatalf("%s: unexpected error reply: %s", line, reply)
			}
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

func TestSavedThreadWindowsRolloutPath(t *testing.T) {
	if filepath.Separator != '\\' {
		t.Skip("Windows rollout path syntax")
	}
	for _, pair := range [][2]string{
		{`\\?\E:\user\chat.jsonl`, "E:/user/chat.jsonl"},
		{`\\?\UNC\server\share\chat.jsonl`, "//server/share/chat.jsonl"},
	} {
		if rolloutPath(pair[0]) != rolloutPath(pair[1]) {
			t.Errorf("extended and ordinary rollout paths differ: %q", pair)
		}
	}
}

func TestSavedThreadBeforePicker(t *testing.T) {
	for _, method := range []string{"thread/resume", "thread/fork"} {
		for _, tc := range []struct {
			name, params, owner, wantModel string
			reject                         bool
		}{
			{"model", `"model":"shared"`, "tokenplan", "shared", false},
			{"config", `"config":{"model":"shared","web_search":"live"}`, "tokenplan", "shared", false},
			{"matching path", `"path":"/tmp/chat.jsonl","model":"shared"`, "tokenplan", "shared", false},
			{"wrong path", `"path":"/tmp/wrong.jsonl","model":"shared"`, "tokenplan", "", true},
			{"missing saved path", `"path":"/tmp/chat.jsonl"`, "tokenplan", "", true},
			{"native collision", `"model":"shared"`, "openai", "", false},
			{"foreign collision", `"config":{"model":"shared"}`, "another", "", false},
			{"native choice", `"model":"native"`, "tokenplan", "", false},
			{"config native choice", `"config":{"model":"native"}`, "tokenplan", "", false},
			{"known alternative", `"model":"added"`, "tokenplan", "added", false},
			{"known config alternative", `"config":{"model":"added"}`, "tokenplan", "added", false},
			{"native owner beats picker", `"model":"added"`, "openai", "", false},
			{"foreign owner beats picker", `"model":"added"`, "another", "", false},
		} {
			t.Run(method+"/"+tc.name, func(t *testing.T) {
				line := []byte(fmt.Sprintf(`{"id":2,"method":%q,"params":{"threadId":"chat",%s}}`, method, tc.params))
				q := threadLookup{catalog: &catalogSource{added: map[string]bool{"added": true}}}
				forward, reply := q.resolve(line, func(request []byte) error {
					var msg rpcMessage
					if json.Unmarshal(request, &msg) != nil || msg.Method != "thread/read" {
						t.Fatal("expected metadata lookup")
					}
					path := "/tmp/chat.jsonl"
					if tc.name == "missing saved path" {
						path = ""
					}
					data := fmt.Sprintf(`{"id":%s,"result":{"thread":{"id":"chat","modelProvider":%q,"model":"shared","path":%q}}}`, msg.ID, tc.owner, path)
					if !q.consume([]byte(data)) {
						t.Fatal("internal reply leaked")
					}
					return nil
				})
				if tc.reject {
					if forward != nil || !bytes.Contains(reply, []byte(`"error"`)) || bytes.Contains(reply, []byte("/tmp/")) {
						t.Fatal("conflicting saved path must fail without disclosing paths")
					}
					return
				}
				if reply != nil {
					t.Fatal("unexpected lookup error")
				}
				got := clientLine(forward, q.catalog, map[string]bool{}, &sync.Mutex{})
				if tc.wantModel == "" {
					if !bytes.Equal(got, line) {
						t.Fatalf("unrelated model rerouted: %s", got)
					}
					return
				}
				for _, field := range []string{`"model":"` + tc.wantModel + `"`, `"modelProvider":"tokenplan"`, `"web_search":"disabled"`} {
					if !bytes.Contains(got, []byte(field)) {
						t.Fatalf("missing %s: %s", field, got)
					}
				}
			})
		}
	}
}

func TestSavedThreadReadFailureAndLateReply(t *testing.T) {
	var q threadLookup
	line := []byte(`{"id":42,"method":"thread/fork","params":{"threadId":"one"}}`)
	for _, response := range []string{
		`"error":{"code":-32601,"message":"sensitive path"}`,
		`"result":{"thread":{"id":"other","modelProvider":"tokenplan","model":"deepseek-flash"}}`,
		`"result":{"thread":{"id":"one","modelProvider":"tokenplan"}}`,
	} {
		forward, got := q.resolve(line, func(request []byte) error {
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
		if forward != nil {
			t.Fatalf("unverified thread forwarded request: %s", forward)
		}
		if bytes.Contains(got, []byte("sensitive path")) {
			t.Fatal("thread/read error details leaked")
		}
		if bytes.Equal(got, line) {
			t.Fatalf("unverified thread fell back to forwarding: %s", got)
		}
		var resp struct {
			ID    json.RawMessage `json:"id"`
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(got, &resp) != nil || string(resp.ID) != "42" || resp.Error == nil {
			t.Fatalf("not an explicit JSON-RPC error with the original id: %s", got)
		}
		if !q.consume([]byte(`{"id":"` + lookupPrefix + `late","result":{"thread":{"id":"one","modelProvider":"tokenplan","model":"deepseek-flash"}}}`)) {
			t.Fatal("late private reply leaked after error")
		}
	}
}

func TestSavedThreadLookupTimeoutAndSequence(t *testing.T) {
	var q threadLookup
	q.timeout = 25 * time.Millisecond
	line := []byte(`{"jsonrpc":"2.0","id":"req-timeout","method":"thread/resume","params":{"threadId":"chat"}}`)
	var firstID string
	start := time.Now()
	forward, reply := q.resolve(line, func(request []byte) error {
		var msg rpcMessage
		if err := json.Unmarshal(request, &msg); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(msg.ID, &firstID); err != nil || firstID == "" {
			t.Fatal("internal request has no private id")
		}
		return nil
	})
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("lookup timeout took too long: %v", elapsed)
	}
	if forward != nil || reply == nil {
		t.Fatalf("timeout did not produce only a client error: forward=%s reply=%s", forward, reply)
	}
	if bytes.Contains(reply, []byte("tokenplan-thread-read-")) {
		t.Fatalf("private lookup id leaked to client error: %s", reply)
	}
	var errResp struct {
		ID    json.RawMessage `json:"id"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(reply, &errResp) != nil || string(errResp.ID) != `"req-timeout"` || errResp.Error == nil {
		t.Fatalf("bad timeout JSON-RPC error: %s", reply)
	}
	if !q.consume([]byte(fmt.Sprintf(`{"id":%q,"result":{"thread":{"id":"chat","modelProvider":"tokenplan","model":"deepseek-flash"}}}`, firstID))) {
		t.Fatal("late private reply after timeout leaked")
	}
	if q.consume([]byte(`{"jsonrpc":"2.0","id":42,"result":{"ok":true}}`)) {
		t.Fatal("client response with external id was consumed as private")
	}
	if q.consume([]byte(`{"jsonrpc":"2.0","id":43,"result":{"text":"mentions ` + lookupPrefix + ` only in data"}}`)) {
		t.Fatal("external response mentioning private prefix was consumed")
	}

	// A later lookup on the same process still works and drops the old private id.
	line2 := []byte(`{"jsonrpc":"2.0","id":43,"method":"thread/fork","params":{"threadId":"chat"}}`)
	forward, reply = q.resolve(line2, func(request []byte) error {
		var msg rpcMessage
		if err := json.Unmarshal(request, &msg); err != nil {
			t.Fatal(err)
		}
		var id string
		if err := json.Unmarshal(msg.ID, &id); err != nil || id == firstID {
			t.Fatalf("second lookup reused private id: %s", msg.ID)
		}
		if !q.consume([]byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"result":{"thread":{"id":"chat","modelProvider":"tokenplan","model":"deepseek-flash"}}}`, msg.ID))) {
			t.Fatal("second lookup reply leaked")
		}
		return nil
	})
	if reply != nil || forward == nil || !bytes.Contains(forward, []byte(`"model":"deepseek-flash"`)) || !bytes.Contains(forward, []byte(`"modelProvider":"tokenplan"`)) {
		t.Fatalf("lookup after timeout failed: forward=%s reply=%s", forward, reply)
	}
}

func TestSavedThreadLookupSendFailureReturnsError(t *testing.T) {
	var q threadLookup
	line := []byte(`{"id":"send-fail","method":"thread/fork","params":{"threadId":"chat"}}`)
	forward, reply := q.resolve(line, func([]byte) error { return fmt.Errorf("closed") })
	if forward != nil || reply == nil {
		t.Fatalf("send failure forwarded ambiguous request: forward=%s reply=%s", forward, reply)
	}
	var resp struct {
		ID    json.RawMessage `json:"id"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(reply, &resp) != nil || string(resp.ID) != `"send-fail"` || resp.Error == nil || resp.Error.Message == "" {
		t.Fatalf("bad send failure error: %s", reply)
	}
}

type exclusiveLineWriter struct {
	active  atomic.Int32
	overlap atomic.Bool
	calls   chan string
}

func (w *exclusiveLineWriter) Write(p []byte) (int, error) {
	if w.active.Add(1) != 1 {
		w.overlap.Store(true)
	}
	time.Sleep(100 * time.Microsecond)
	w.calls <- string(p)
	w.active.Add(-1)
	return len(p), nil
}

func TestSerialWriterWritesWholeLinesWithoutConcurrentCalls(t *testing.T) {
	sink := &exclusiveLineWriter{calls: make(chan string, 80)}
	w := &serialWriter{w: sink}
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				line := fmt.Sprintf("line-%d-%d\n", g, i)
				if err := w.write([]byte(line)); err != nil {
					t.Errorf("write: %v", err)
					return
				}
			}
		}(g)
	}
	wg.Wait()
	close(sink.calls)
	seen := map[string]bool{}
	for call := range sink.calls {
		if !bytes.HasSuffix([]byte(call), []byte("\n")) || bytes.Count([]byte(call), []byte("\n")) != 1 {
			t.Fatalf("partial or merged line: %q", call)
		}
		seen[call] = true
	}
	if sink.overlap.Load() {
		t.Fatal("underlying writer was called concurrently")
	}
	if len(seen) != 80 {
		t.Fatalf("lost or duplicated lines: %d", len(seen))
	}
}

func TestThreadSearchPolicy(t *testing.T) {
	catalog := &catalogSource{added: map[string]bool{"deepseek-flash": true}}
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
				if idx == 0 && method != "thread/start" {
					if !bytes.Equal(out, input) {
						t.Fatalf("explicit openai choice changed on %s", method)
					}
					return
				}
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
	catalog := &catalogSource{added: map[string]bool{"deepseek-flash": true}}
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

func TestImplicitProviderUsesEffectiveProjectConfig(t *testing.T) {
	// Same model in two projects: the current app-server selection is authoritative.
	var q threadLookup
	for _, provider := range []string{"tokenplan", "openai", "other", "", "tokenplan"} {
		line := []byte(`{"id":17,"method":"thread/start","params":{"model":"shared","modelProvider":null,"cwd":"/work","config":{"web_search":"live","future":"keep"}}}`)
		seen := 0
		out, failure := q.resolve(line, func(request []byte) error {
			seen++
			var msg rpcMessage
			if json.Unmarshal(request, &msg) != nil || msg.Method != "config/read" {
				t.Fatal("unexpected method")
			}
			var params struct {
				Cwd           string
				IncludeLayers *bool
			}
			if json.Unmarshal(msg.Params, &params) != nil || params.Cwd != "/work" || params.IncludeLayers == nil || *params.IncludeLayers {
				t.Fatal("missing project scope")
			}
			res := fmt.Sprintf(`{"id":%s,"result":{"config":{"model_provider":%q,"extra":"private-test-field"}}}`, msg.ID, provider)
			if !q.consume([]byte(res)) {
				t.Fatal("internal configuration leaked")
			}
			return nil
		})
		if failure != nil || seen != 1 {
			t.Fatalf("unexpected lookup count %d", seen)
		}
		if provider != "tokenplan" {
			if !bytes.Equal(out, line) {
				t.Fatalf("rewrote %q", provider)
			}
			continue
		}
		if !bytes.Contains(out, []byte(`"web_search":"disabled"`)) || !bytes.Contains(out, []byte(`"future":"keep"`)) || !bytes.Contains(out, []byte(`"modelProvider":null`)) || bytes.Contains(out, []byte("private-test-field")) {
			t.Fatal("did not preserve per-thread isolation")
		}
	}
}

func TestImplicitSearchLeavesUnresolvedAndExplicitChoicesAlone(t *testing.T) {
	q := threadLookup{timeout: 20 * time.Millisecond, catalog: &catalogSource{added: map[string]bool{"added": true}}}
	for _, params := range []string{
		`{"modelProvider":"openai","model":"native"}`, `{"modelProvider":"tokenplan","model":"shared"}`,
		`{"model":"added"}`, `{"model":"native","config":{"model_provider":"other"}}`, `{"config":false}`,
	} {
		line := []byte(`{"id":"client","method":"thread/start","params":` + params + "}")
		out, fail := q.resolve(line, func([]byte) error { t.Fatal("unexpected nested request"); return nil })
		if fail != nil || !bytes.Equal(line, out) {
			t.Fatal("changed explicit routing before model selection")
		}
	}
	start := []byte(`{"id":4,"method":"thread/start","params":{"web_search":"live"}}`)
	for _, response := range []string{"timeout", "send error", `"error":{"code":-32601,"message":"private-config"}`, `"result":{"config":null}`, `"result":{"config":{"model_provider":17}}`} {
		var id json.RawMessage
		out, fail := q.resolve(start, func(raw []byte) error {
			var msg rpcMessage
			if json.Unmarshal(raw, &msg) != nil {
				t.Fatal("invalid lookup")
			}
			id = msg.ID
			if response == "timeout" {
				return nil
			}
			if response == "send error" {
				return fmt.Errorf("unavailable")
			}
			if !q.consume([]byte(fmt.Sprintf(`{"id":%s,%s}`, id, response))) {
				t.Fatal("leaked internal error")
			}
			return nil
		})
		if !bytes.Equal(out, start) || fail != nil || id == nil {
			t.Fatal("changed an unverified provider")
		}
		if !q.consume([]byte(fmt.Sprintf(`{"id":%s,"result":{"config":{"model_provider":"tokenplan"}}}`, id))) {
			t.Fatal("late config response escaped")
		}
	}
}
