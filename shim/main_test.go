package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestTargetProviderFor(t *testing.T) {
	tp := map[string]bool{"deepseek-flash": true}
	cases := []struct {
		model, current, want string
	}{
		{"deepseek-flash", "openai", "tokenplan"},
		{"deepseek-flash", "tokenplan", "tokenplan"},
		{"gpt-6.3-astra", "tokenplan", "openai"},
		{"gpt-6.3-astra", "openai", "openai"},
		{"gpt-6.3-astra", "custom-x", "custom-x"},
		{"deepseek-flash", "custom-x", "tokenplan"},
		{"", "tokenplan", "tokenplan"},
		{"", "", ""},
	}
	for _, c := range cases {
		if got := targetProviderFor(c.model, c.current, tp); got != c.want {
			t.Errorf("targetProviderFor(%q,%q) = %q, want %q", c.model, c.current, got, c.want)
		}
	}
}

func TestSwitchable(t *testing.T) {
	if !switchable("tokenplan", "openai") || !switchable("openai", "tokenplan") {
		t.Fatal("tokenplan<->openai must be switchable")
	}
	if switchable("openai", "openai") || switchable("custom-x", "openai") || switchable("openai", "custom-x") {
		t.Fatal("same or foreign providers must not switch")
	}
}

func TestRewriteThreadIds(t *testing.T) {
	rev := map[string]string{"real-1": "gui-1"}
	v := map[string]any{
		"threadId": "real-1",
		"thread":   map[string]any{"id": "real-1", "modelProvider": "openai"},
		"other":    "real-1-is-just-text",
		"nested":   []any{map[string]any{"threadId": "real-1"}},
	}
	rewriteThreadIds(v, rev)
	if v["threadId"] != "gui-1" {
		t.Fatalf("threadId not rewritten: %v", v["threadId"])
	}
	thread := v["thread"].(map[string]any)
	if thread["id"] != "gui-1" {
		t.Fatalf("thread.id not rewritten: %v", thread["id"])
	}
	if v["other"] != "real-1-is-just-text" {
		t.Fatalf("plain text value must stay untouched: %v", v["other"])
	}
	nested := v["nested"].([]any)[0].(map[string]any)
	if nested["threadId"] != "gui-1" {
		t.Fatalf("nested threadId not rewritten: %v", nested["threadId"])
	}
}

func TestAliasesRoundTrip(t *testing.T) {
	dir := t.TempDir()
	aliasesPath := filepath.Join(dir, "tokenplan", "shim-aliases.json")
	s := &shimServer{
		aliases:      map[string]aliasEntry{"gui-1": {Real: "real-1", Provider: "openai"}},
		providers:    map[string]string{},
		pendingModel: map[string]string{},
		pendingMerge: map[string]bool{},
		pendingList:  map[string]bool{},
		pendingShim:  map[string]chan []byte{},
		aliasesPath:  aliasesPath,
	}
	if err := s.saveAliases(); err != nil {
		t.Fatal(err)
	}
	loaded := &shimServer{
		aliases:      map[string]aliasEntry{},
		providers:    map[string]string{},
		pendingModel: map[string]string{},
		pendingMerge: map[string]bool{},
		pendingList:  map[string]bool{},
		pendingShim:  map[string]chan []byte{},
		aliasesPath:  aliasesPath,
	}
	loaded.loadAliases()
	entry, ok := loaded.aliases["gui-1"]
	if !ok || entry.Real != "real-1" || entry.Provider != "openai" {
		t.Fatalf("alias not round-tripped: %+v ok=%v", entry, ok)
	}
	if loaded.providers["real-1"] != "openai" {
		t.Fatalf("provider not restored: %v", loaded.providers)
	}
	if rev := loaded.reverseAliases(); rev["real-1"] != "gui-1" {
		t.Fatalf("reverse alias wrong: %v", rev)
	}
	_ = os.WriteFile(filepath.Join(dir, "unused"), nil, 0o644)
}
