// codex-shim: forwards stdio between the caller (Codex Desktop) and the real
// codex app-server binary, rewriting only two JSON-RPC aspects:
//   - model/list responses for the default/openai provider gain Tokenplan
//     models (merged picker without touching the global catalog);
//   - start, resume and fork of a Tokenplan thread select its provider
//     and disable the unsupported web_search tool for that thread only.
//
// Everything else is forwarded byte-for-byte. Parse failures fail open.
// Tokenplan models come from the gateway Codex catalog endpoint
// ({gateway_base}/codex/models, the provider's own model_catalog_url);
// the plugin's local catalog file is only a fallback when the gateway is
// unreachable. Desktop finds this binary through CODEX_CLI_PATH.
package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const tokenplanProviderID = "tokenplan"
const catalogRefreshTTL = 5 * time.Minute
const catalogNegativeTTL = time.Minute
const catalogFetchTimeout = 5 * time.Second

func logf(format string, args ...any) {
	if path := os.Getenv("TOKENPLAN_SHIM_LOG"); path != "" {
		f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err == nil {
			fmt.Fprintf(f, time.Now().Format(time.RFC3339)+" "+format+"\n", args...)
			f.Close()
		}
	}
}

func resolveRealCodex() (string, error) {
	self, _ := filepath.Abs(os.Args[0])
	if v := strings.TrimSpace(os.Getenv("TOKENPLAN_REAL_CODEX_EXE")); v != "" {
		if abs, err := filepath.Abs(v); err == nil && !samePath(abs, self) {
			if _, err := os.Stat(abs); err == nil {
				return abs, nil
			}
		}
	}
	local := os.Getenv("LOCALAPPDATA")
	if local != "" {
		binDir := filepath.Join(local, "OpenAI", "Codex", "bin")
		var candidates []string
		entries, _ := os.ReadDir(binDir)
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			p := filepath.Join(binDir, e.Name(), "codex.exe")
			if abs, err := filepath.Abs(p); err == nil && !samePath(abs, self) {
				if _, err := os.Stat(abs); err == nil {
					candidates = append(candidates, abs)
				}
			}
		}
		sort.Slice(candidates, func(i, j int) bool {
			mi, _ := os.Stat(candidates[i])
			mj, _ := os.Stat(candidates[j])
			return mi.ModTime().After(mj.ModTime())
		})
		if len(candidates) > 0 {
			return candidates[0], nil
		}
		direct := filepath.Join(binDir, "codex.exe")
		if _, err := os.Stat(direct); err == nil && !samePath(direct, self) {
			return direct, nil
		}
	}
	if p, err := exec.LookPath("codex"); err == nil {
		if abs, err := filepath.Abs(p); err == nil && !samePath(abs, self) {
			return abs, nil
		}
		return p, nil
	}
	return "", fmt.Errorf("real codex binary not found")
}

func samePath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}

func codexHome() string {
	if v := strings.TrimSpace(os.Getenv("CODEX_HOME")); v != "" {
		return v
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".codex")
}

type tpModel struct {
	Slug        string
	DisplayName string
	Description string
	Efforts     []string
	Modalities  []string
}

type catalogSource struct {
	mu        sync.Mutex
	models    []tpModel
	fetchedAt time.Time
	nextRetry time.Time
}

func (s *catalogSource) get() []tpModel {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if len(s.models) > 0 && now.Sub(s.fetchedAt) < catalogRefreshTTL {
		return s.models
	}
	if now.Before(s.nextRetry) {
		return s.models
	}
	if models, err := fetchGatewayCatalog(); err == nil && len(models) > 0 {
		s.models = models
		s.fetchedAt = now
		logf("catalog: loaded %d models from gateway", len(models))
		return s.models
	} else if err != nil {
		logf("catalog: gateway fetch failed: %v", err)
	}
	s.nextRetry = now.Add(catalogNegativeTTL)
	if len(s.models) == 0 {
		s.models = loadCatalogFile()
		if len(s.models) > 0 {
			logf("catalog: loaded %d models from local file", len(s.models))
		}
	}
	return s.models
}

func parseCatalog(raw []byte) ([]tpModel, error) {
	var catalog struct {
		Models []struct {
			Slug                     string `json:"slug"`
			DisplayName              string `json:"display_name"`
			Description              string `json:"description"`
			DefaultReasoningLevel    string `json:"default_reasoning_level"`
			SupportedReasoningLevels []struct {
				Effort string `json:"effort"`
			} `json:"supported_reasoning_levels"`
			InputModalities []string `json:"input_modalities"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &catalog); err != nil {
		return nil, err
	}
	var out []tpModel
	for _, m := range catalog.Models {
		if m.Slug == "" {
			continue
		}
		tm := tpModel{Slug: m.Slug, DisplayName: m.DisplayName, Description: m.Description, Modalities: m.InputModalities}
		for _, l := range m.SupportedReasoningLevels {
			tm.Efforts = append(tm.Efforts, l.Effort)
		}
		out = append(out, tm)
	}
	return out, nil
}

func fetchGatewayCatalog() ([]tpModel, error) {
	catalogURL := strings.TrimSpace(os.Getenv("TOKENPLAN_CATALOG_URL"))
	apiKey := ""
	if raw, err := os.ReadFile(filepath.Join(codexHome(), "tokenplan", "credential.json")); err == nil {
		var cred struct {
			APIKey      string `json:"api_key"`
			GatewayBase string `json:"gateway_base"`
		}
		if json.Unmarshal(raw, &cred) == nil {
			if cred.GatewayBase != "" {
				endpoint := strings.TrimRight(cred.GatewayBase, "/") + "/codex/models"
				if catalogURL != "" && catalogURL != endpoint {
					return nil, fmt.Errorf("catalog override differs from credential endpoint")
				}
				catalogURL = endpoint
				apiKey = cred.APIKey
			}
		}
	}
	if catalogURL == "" {
		return nil, fmt.Errorf("catalog url unknown (no TOKENPLAN_CATALOG_URL, no credential gateway_base)")
	}
	req, err := http.NewRequest(http.MethodGet, catalogURL+"?client_version=shim", nil)
	if err != nil {
		return nil, err
	}
	host := req.URL.Hostname()
	local := req.URL.Scheme == "http" && (host == "localhost" || host == "127.0.0.1" || host == "::1")
	if host == "" || req.URL.User != nil || (req.URL.Scheme != "https" && !local) {
		return nil, fmt.Errorf("invalid catalog endpoint")
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	client := &http.Client{Timeout: catalogFetchTimeout, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("gateway catalog answered %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	return parseCatalog(raw)
}

func loadCatalogFile() []tpModel {
	raw, err := os.ReadFile(filepath.Join(codexHome(), "tokenplan", "models.json"))
	if err != nil {
		return nil
	}
	models, err := parseCatalog(raw)
	if err != nil {
		return nil
	}
	return models
}

type rpcMessage struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
}

func idKey(raw json.RawMessage) string {
	return strings.TrimSpace(string(raw))
}

func main() {
	realPath, err := resolveRealCodex()
	if err != nil {
		fmt.Fprintln(os.Stderr, "codex-shim:", err)
		os.Exit(126)
	}
	catalog := &catalogSource{}
	logf("start args=%v real=%s", os.Args[1:], realPath)

	env := make([]string, 0, len(os.Environ()))
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "CODEX_CLI_PATH=") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, "TOKENPLAN_SHIM_ACTIVE=1")
	child := exec.Command(realPath, os.Args[1:]...)
	child.Stderr = os.Stderr
	child.Env = env
	stdin, err := child.StdinPipe()
	if err != nil {
		fmt.Fprintln(os.Stderr, "codex-shim:", err)
		os.Exit(126)
	}
	stdout, err := child.StdoutPipe()
	if err != nil {
		fmt.Fprintln(os.Stderr, "codex-shim:", err)
		os.Exit(126)
	}
	if err := child.Start(); err != nil {
		fmt.Fprintln(os.Stderr, "codex-shim:", err)
		os.Exit(126)
	}

	var mu sync.Mutex
	pendingMerge := map[string]bool{}
	var lookup threadLookup

	go func() {
		defer stdin.Close()
		reader := bufio.NewReaderSize(os.Stdin, 1<<20)
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) > 0 {
				line = lookup.resolve(line, func(request []byte) error {
					_, err := stdin.Write(request)
					return err
				})
				out := clientLine(line, catalog, pendingMerge, &mu)
				if _, werr := stdin.Write(out); werr != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()

	go func() {
		reader := bufio.NewReaderSize(stdout, 1<<20)
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) > 0 && !lookup.consume(line) {
				out := serverLine(line, catalog, pendingMerge, &mu)
				os.Stdout.Write(out)
			}
			if err != nil {
				return
			}
		}
	}()

	waitErr := child.Wait()
	if waitErr != nil {
		if exitErr, ok := waitErr.(*exec.ExitError); ok {
			os.Exit(exitErr.ExitCode())
		}
		os.Exit(1)
	}
}

// A new app-server process can receive only a saved thread ID. Resume inherits
// the provider but loses the search override. Fork may select the global provider.
// Query metadata before forwarding either request, without loading chat turns.
// The single stdin reader preserves request order. The stdout reader can keep
// forwarding notifications and responses while the lookup is in flight.
type threadLookup struct {
	mu    sync.Mutex
	id    string
	reply chan json.RawMessage
}

// Private per-process namespace lets us discard a late metadata reply even
// after another lookup has started, without reserving any public client IDs.
var lookupPrefix = "tokenplan-thread-read-" + rand.Text() + "-"

func (q *threadLookup) resolve(line []byte, send func([]byte) error) []byte {
	if !bytes.Contains(line, []byte("thread/resume")) && !bytes.Contains(line, []byte("thread/fork")) {
		return line
	}
	var msg rpcMessage
	if json.Unmarshal(line, &msg) != nil || (msg.Method != "thread/resume" && msg.Method != "thread/fork") {
		return line
	}
	var p struct {
		ThreadID, Model, ModelProvider string
		Path                           *string
		History                        *[]json.RawMessage
		Config                         struct {
			Model         string
			ModelProvider string `json:"model_provider"`
		}
	}
	if json.Unmarshal(msg.Params, &p) != nil || p.ThreadID == "" || p.Path != nil || p.History != nil || p.Model != "" || p.Config.Model != "" {
		return line
	}
	for _, provider := range []string{p.ModelProvider, p.Config.ModelProvider} {
		if provider != "" && provider != tokenplanProviderID {
			return line
		}
	}
	id := lookupPrefix + rand.Text()
	request, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": id, "method": "thread/read",
		"params": map[string]any{"threadId": p.ThreadID, "includeTurns": false},
	})
	reply := make(chan json.RawMessage, 1)
	q.mu.Lock()
	q.id, q.reply = id, reply
	q.mu.Unlock()
	if send(append(request, '\n')) != nil {
		return line
	}
	var result struct {
		Thread struct{ ID, ModelProvider, Model string }
	}
	select {
	case data := <-reply:
		if json.Unmarshal(data, &result) != nil || result.Thread.ID != p.ThreadID || result.Thread.ModelProvider != tokenplanProviderID || result.Thread.Model == "" {
			return line
		}
	case <-time.After(5 * time.Second):
		return line
	}
	var envelope, params map[string]json.RawMessage
	if json.Unmarshal(line, &envelope) != nil || json.Unmarshal(msg.Params, &params) != nil {
		return line
	}
	params["model"], _ = json.Marshal(result.Thread.Model)
	params["modelProvider"], _ = json.Marshal(tokenplanProviderID)
	envelope["params"], _ = json.Marshal(params)
	out, _ := json.Marshal(envelope)
	return append(out, '\n')
}

func (q *threadLookup) consume(line []byte) bool {
	if !bytes.Contains(line, []byte(lookupPrefix)) {
		return false
	}
	var msg rpcMessage
	var id string
	if json.Unmarshal(line, &msg) != nil || msg.Method != "" || json.Unmarshal(msg.ID, &id) != nil || !strings.HasPrefix(id, lookupPrefix) {
		return false
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.id != id {
		return true
	}
	q.reply <- msg.Result
	q.id, q.reply = "", nil
	return true
}

func clientLine(line []byte, catalog *catalogSource, pending map[string]bool, mu *sync.Mutex) []byte {
	trimmed := strings.TrimSpace(string(line))
	if !strings.HasPrefix(trimmed, "{") {
		return line
	}
	var msg rpcMessage
	if err := json.Unmarshal(line, &msg); err != nil {
		return line
	}
	if msg.Method == "model/list" && len(msg.ID) > 0 {
		mergeable := true
		if len(msg.Params) > 0 {
			var params map[string]json.RawMessage
			if json.Unmarshal(msg.Params, &params) == nil {
				if raw, ok := params["modelProvider"]; ok {
					var p string
					if json.Unmarshal(raw, &p) == nil && p != "" && p != "openai" {
						mergeable = false
					}
				}
			}
		}
		mu.Lock()
		pending[idKey(msg.ID)] = mergeable
		mu.Unlock()
		return line
	}
	switch msg.Method {
	case "thread/start", "thread/resume", "thread/fork":
		return configureThread(line, msg.Params, catalog)
	}
	return line
}

// app-server uses per-thread overrides, not the standalone CLI profile.
// Preserve foreign providers and all unrelated fields, including RPC extensions.
func configureThread(line []byte, raw json.RawMessage, catalog *catalogSource) []byte {
	var params, cfg map[string]json.RawMessage
	if json.Unmarshal(raw, &params) != nil || params == nil {
		return line
	}
	if v := params["config"]; v != nil && json.Unmarshal(v, &cfg) != nil {
		return line
	}
	var provider, override, model string
	for _, f := range []struct {
		value json.RawMessage
		dest  *string
	}{{params["modelProvider"], &provider}, {cfg["model_provider"], &override}, {params["model"], &model}} {
		if f.value != nil && json.Unmarshal(f.value, f.dest) != nil {
			return line
		}
	}
	for _, p := range []string{provider, override} {
		if p != "" && p != "openai" && p != tokenplanProviderID {
			return line
		}
	}
	owned := provider == tokenplanProviderID || override == tokenplanProviderID
	if !owned && model != "" {
		for _, m := range catalog.get() {
			if m.Slug == model {
				owned = true
				break
			}
		}
	}
	if !owned || (provider == tokenplanProviderID && (cfg["model_provider"] == nil || override == tokenplanProviderID) && string(cfg["web_search"]) == `"disabled"`) {
		return line
	}
	var envelope map[string]json.RawMessage
	if json.Unmarshal(line, &envelope) != nil || envelope == nil {
		return line
	}
	if cfg == nil {
		cfg = make(map[string]json.RawMessage)
	}
	pb, _ := json.Marshal(tokenplanProviderID)
	params["modelProvider"] = pb
	if _, ok := cfg["model_provider"]; ok {
		cfg["model_provider"] = pb
	}
	cfg["web_search"] = json.RawMessage(`"disabled"`)
	params["config"], _ = json.Marshal(cfg)
	envelope["params"], _ = json.Marshal(params)
	out, err := json.Marshal(envelope)
	if err != nil {
		return line
	}
	return append(out, '\n')
}

func serverLine(line []byte, catalog *catalogSource, pending map[string]bool, mu *sync.Mutex) []byte {
	trimmed := strings.TrimSpace(string(line))
	if !strings.HasPrefix(trimmed, "{") {
		return line
	}
	var msg rpcMessage
	if err := json.Unmarshal(line, &msg); err != nil || len(msg.ID) == 0 || len(msg.Result) == 0 {
		return line
	}
	key := idKey(msg.ID)
	mu.Lock()
	mergeable, tracked := pending[key]
	if tracked {
		delete(pending, key)
	}
	mu.Unlock()
	if !tracked || !mergeable {
		return line
	}
	models := catalog.get()
	if len(models) == 0 {
		return line
	}
	var result struct {
		Data []map[string]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(msg.Result, &result); err != nil || len(result.Data) == 0 {
		return line
	}
	existing := map[string]bool{}
	for _, item := range result.Data {
		for _, field := range []string{"model", "id", "slug"} {
			if raw, ok := item[field]; ok {
				var s string
				if json.Unmarshal(raw, &s) == nil {
					existing[s] = true
				}
			}
		}
	}
	template := result.Data[0]
	added := 0
	for _, m := range models {
		if existing[m.Slug] {
			continue
		}
		item := map[string]json.RawMessage{}
		for k, v := range template {
			item[k] = v
		}
		setStr := func(field, value string) {
			if _, ok := item[field]; ok && value != "" {
				b, _ := json.Marshal(value)
				item[field] = b
			}
		}
		setStr("model", m.Slug)
		setStr("id", m.Slug)
		setStr("slug", m.Slug)
		setStr("displayName", m.DisplayName)
		setStr("display_name", m.DisplayName)
		setStr("description", m.Description)
		if raw, ok := item["isDefault"]; ok && string(raw) == "true" {
			item["isDefault"] = json.RawMessage("false")
		}
		if _, ok := item["supportedReasoningEfforts"]; ok && len(m.Efforts) > 0 {
			type level struct {
				ReasoningEffort string `json:"reasoningEffort"`
				Description     string `json:"description"`
			}
			levels := make([]level, 0, len(m.Efforts))
			for _, e := range m.Efforts {
				levels = append(levels, level{ReasoningEffort: e})
			}
			if b, err := json.Marshal(levels); err == nil {
				item["supportedReasoningEfforts"] = b
			}
		}
		if _, ok := item["inputModalities"]; ok && len(m.Modalities) > 0 {
			if b, err := json.Marshal(m.Modalities); err == nil {
				item["inputModalities"] = b
			}
		}
		result.Data = append(result.Data, item)
		added++
	}
	if added == 0 {
		return line
	}
	newResult, err := json.Marshal(result)
	if err != nil {
		return line
	}
	var full map[string]json.RawMessage
	if err := json.Unmarshal(line, &full); err != nil {
		return line
	}
	full["result"] = newResult
	out, err := json.Marshal(full)
	if err != nil {
		return line
	}
	logf("model/list id=%s appended %d tokenplan models", key, added)
	return append(out, '\n')
}
