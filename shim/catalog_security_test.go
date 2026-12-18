package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func TestCatalogCredentialsStayOnConfiguredEndpoint(t *testing.T) {
	var forwarded atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			forwarded.Add(1)
		}
		w.WriteHeader(401)
	}))
	defer other.Close()
	var seen atomic.Bool
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen.Store(r.Header.Get("Authorization") == "Bearer fixture")
		http.Redirect(w, r, other.URL, http.StatusFound)
	}))
	defer gateway.Close()
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	if err := os.Mkdir(filepath.Join(home, "tokenplan"), 0700); err != nil {
		t.Fatal(err)
	}
	data := fmt.Sprintf(`{"api_key":"fixture","gateway_base":"%s/v1"}`, gateway.URL)
	if err := os.WriteFile(filepath.Join(home, "tokenplan", "credential.json"), []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	for _, override := range []string{"", other.URL} {
		t.Setenv("TOKENPLAN_CATALOG_URL", override)
		if _, err := fetchGatewayCatalog(); err == nil {
			t.Fatal("unexpected success")
		}
	}
	if !seen.Load() || forwarded.Load() != 0 {
		t.Fatalf("authenticated=%v, forwarded=%d", seen.Load(), forwarded.Load())
	}
}
