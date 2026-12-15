// codex-shim: forwards stdio between the caller (Codex Desktop) and the real
// codex app-server binary, rewriting only JSON-RPC routing aspects:
//   - model/list responses for the default/openai provider gain Tokenplan
//     models (merged picker without touching the global catalog);
//   - thread/start for a Tokenplan model gets modelProvider=tokenplan injected
//     when the caller did not pick a provider;
//   - phase 2: when a picked model belongs to another provider than the
//     thread's, the shim forks the thread with the target provider (resume
//     refuses provider changes server-side) and aliases the GUI thread id to
//     the fork, rewriting ids in both directions so the GUI keeps one thread;
//   - a deterministic usage banner: after initialize and each thread/start
//     the shim synthesizes a configWarning notification carrying the
//     Tokenplan usage scale (Desktop renders it as a banner; no model turn
//     is involved and subscription credentials stay inside the real binary).
//
// Subscription credentials stay inside the genuine binary: the shim never
// sees or presents ChatGPT tokens. Everything else is forwarded as-is;
// parse failures fail open.
// Tokenplan models come from the gateway Codex catalog endpoint
// ({gateway_base}/codex/models, the provider's own model_catalog_url);
// the plugin's local catalog file is only a fallback when the gateway is
// unreachable. Desktop finds this binary through CODEX_CLI_PATH.
package main

import (
	"bufio"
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
const openaiProviderID = "openai"
const catalogRefreshTTL = 5 * time.Minute
const catalogNegativeTTL = time.Minute
const catalogFetchTimeout = 5 * time.Second
const forkTimeout = 30 * time.Second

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

func (s *catalogSource) slugSet() map[string]bool {
	set := map[string]bool{}
	for _, m := range s.get() {
		set[m.Slug] = true
	}
	return set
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
			apiKey = cred.APIKey
			if catalogURL == "" && cred.GatewayBase != "" {
				catalogURL = strings.TrimRight(cred.GatewayBase, "/") + "/codex/models"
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
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	client := &http.Client{Timeout: catalogFetchTimeout}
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

// --- usage banner source (configWarning notification) ---

type usageBanner struct {
	summary string
	details string
}

type usageSource struct {
	mu        sync.Mutex
	cached    usageBanner
	hasValue  bool
	fetchedAt time.Time
	nextRetry time.Time
}

func formatUsagePercent(value float64) string {
	if value == float64(int64(value)) {
		return fmt.Sprintf("%.0f", value)
	}
	return fmt.Sprintf("%.1f", value)
}

// fetchUsageBanner reads GET {api_base}/api/client/usage with the plugin
// credential (never the ChatGPT token). The api base is gateway_base minus
// its /v1 suffix, or TOKENPLAN_API_URL when set.
func fetchUsageBanner() (usageBanner, error) {
	credPath := filepath.Join(codexHome(), "tokenplan", "credential.json")
	raw, err := os.ReadFile(credPath)
	if err != nil {
		return usageBanner{}, err
	}
	var cred struct {
		APIKey      string `json:"api_key"`
		GatewayBase string `json:"gateway_base"`
	}
	if err := json.Unmarshal(raw, &cred); err != nil || strings.TrimSpace(cred.APIKey) == "" {
		return usageBanner{}, fmt.Errorf("credential unusable")
	}
	apiBase := strings.TrimSpace(os.Getenv("TOKENPLAN_API_URL"))
	if apiBase == "" {
		apiBase = strings.TrimRight(strings.TrimSpace(cred.GatewayBase), "/")
		apiBase = strings.TrimSuffix(apiBase, "/v1")
	}
	if apiBase == "" {
		return usageBanner{}, fmt.Errorf("api base unknown")
	}
	req, err := http.NewRequest(http.MethodGet, strings.TrimRight(apiBase, "/")+"/api/client/usage", nil)
	if err != nil {
		return usageBanner{}, err
	}
	req.Header.Set("Authorization", "Bearer "+cred.APIKey)
	req.Header.Set("User-Agent", "tokenplan-shim/1.3.3")
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return usageBanner{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return usageBanner{}, fmt.Errorf("usage answered %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return usageBanner{}, err
	}
	var doc struct {
		Account struct {
			Plan string `json:"plan"`
		} `json:"account"`
		Weekly struct {
			UsedPercent  float64 `json:"used_percent"`
			LimitPercent float64 `json:"limit_percent"`
			ResetsAt     string  `json:"resets_at"`
		} `json:"weekly"`
		Monthly struct {
			UsedPercent  float64 `json:"used_percent"`
			LimitPercent float64 `json:"limit_percent"`
			ResetsAt     string  `json:"resets_at"`
		} `json:"monthly"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return usageBanner{}, err
	}
	week := fmt.Sprintf("неделя %s%% (потолок %s%% от месячного лимита)", formatUsagePercent(doc.Weekly.UsedPercent), formatUsagePercent(doc.Weekly.LimitPercent))
	month := fmt.Sprintf("месяц %s%%", formatUsagePercent(doc.Monthly.UsedPercent))
	summary := "Tokenplan usage: " + week + " · " + month
	details := "Расход Tokenplan отдельный от ChatGPT. "
	if doc.Account.Plan != "" {
		details += "План: " + doc.Account.Plan + ". "
	}
	if doc.Weekly.ResetsAt != "" {
		details += "Сброс недели: " + shortDate(doc.Weekly.ResetsAt) + ". "
	}
	if doc.Monthly.ResetsAt != "" {
		details += "Сброс месяца: " + shortDate(doc.Monthly.ResetsAt) + "."
	}
	return usageBanner{summary: summary, details: strings.TrimSpace(details)}, nil
}

func shortDate(value string) string {
	if len(value) >= 10 {
		return value[:10]
	}
	return value
}

func (s *usageSource) get() (usageBanner, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if s.hasValue && now.Sub(s.fetchedAt) < 5*time.Minute {
		return s.cached, true
	}
	if now.Before(s.nextRetry) {
		return s.cached, s.hasValue
	}
	banner, err := fetchUsageBanner()
	if err != nil {
		logf("usage banner: fetch failed: %v", err)
		s.nextRetry = now.Add(time.Minute)
		return s.cached, s.hasValue
	}
	s.cached = banner
	s.hasValue = true
	s.fetchedAt = now
	logf("usage banner: fetched (%s)", banner.summary)
	return s.cached, true
}

// --- fork-aliasing state ---

type aliasEntry struct {
	Real     string   `json:"real"`
	Provider string   `json:"provider"`
	Forks    []string `json:"forks,omitempty"` // every fork real id ever created for this GUI thread
}

type shimServer struct {
	catalog *catalogSource
	usage   *usageSource
	stdin   io.WriteCloser
	writeMu sync.Mutex
	outMu   sync.Mutex

	mu           sync.Mutex
	aliases      map[string]aliasEntry // GUI thread id -> current real thread
	providers    map[string]string     // real thread id -> provider id
	pendingModel map[string]string     // GUI thread id -> model picked via settings/update
	pendingMerge map[string]bool       // request id -> merge tokenplan models into model/list
	pendingList  map[string]bool       // request id -> filter fork doubles from thread/list
	pendingShim  map[string]chan []byte
	initIDs      map[string]bool // initialize request ids awaiting a response
	startIDs     map[string]bool // thread/start request ids awaiting a response
	bannerSeen   map[string]bool // thread ids already bannered this session
	lastBanner   time.Time       // time of the last usage banner emitted
	forkSeq      int
	forkPending  int // thread/fork requests in flight (suppress fork thread/started)

	aliasesPath string
}

func newShimServer(catalog *catalogSource) *shimServer {
	s := &shimServer{
		catalog:      catalog,
		usage:        &usageSource{},
		aliases:      map[string]aliasEntry{},
		providers:    map[string]string{},
		pendingModel: map[string]string{},
		pendingMerge: map[string]bool{},
		pendingList:  map[string]bool{},
		pendingShim:  map[string]chan []byte{},
		initIDs:      map[string]bool{},
		startIDs:     map[string]bool{},
		bannerSeen:   map[string]bool{},
		aliasesPath:  filepath.Join(codexHome(), "tokenplan", "shim-aliases.json"),
	}
	s.loadAliases()
	return s
}

func (s *shimServer) loadAliases() {
	raw, err := os.ReadFile(s.aliasesPath)
	if err != nil {
		return
	}
	var doc struct {
		Aliases map[string]aliasEntry `json:"aliases"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for gui, entry := range doc.Aliases {
		if gui == "" || entry.Real == "" {
			continue
		}
		s.aliases[gui] = entry
		if entry.Provider != "" {
			s.providers[entry.Real] = entry.Provider
		}
	}
	if len(s.aliases) > 0 {
		logf("aliases: loaded %d persisted aliases", len(s.aliases))
	}
}

func (s *shimServer) saveAliases() error {
	s.mu.Lock()
	doc := struct {
		Aliases map[string]aliasEntry `json:"aliases"`
	}{Aliases: s.aliases}
	s.mu.Unlock()
	raw, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(s.aliasesPath), 0o755); err != nil {
		return err
	}
	tmp := s.aliasesPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, s.aliasesPath)
}

func (s *shimServer) reverseAliases() map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	rev := make(map[string]string, len(s.aliases))
	for gui, entry := range s.aliases {
		rev[entry.Real] = gui
		for _, fork := range entry.Forks {
			rev[fork] = gui
		}
	}
	return rev
}

// targetProviderFor decides the provider a picked model belongs to:
// Tokenplan catalog models go to tokenplan; anything else on a tokenplan
// thread goes back to openai; otherwise the current provider stands.
func targetProviderFor(model, current string, tpSlugs map[string]bool) string {
	if model == "" {
		return current
	}
	if tpSlugs[model] {
		return tokenplanProviderID
	}
	if current == tokenplanProviderID {
		return openaiProviderID
	}
	return current
}

func switchable(current, target string) bool {
	if current == target {
		return false
	}
	known := func(p string) bool { return p == tokenplanProviderID || p == openaiProviderID }
	return known(current) && known(target)
}

// resolveThread maps a GUI thread id to its current real id and, when
// allowFork is set and the intended model belongs to another provider,
// forks the thread first and repoints the alias. Fail-open: any fork
// problem leaves the original routing untouched.
func (s *shimServer) resolveThread(guiID, intendedModel string, allowFork bool) (realID, provider string) {
	s.mu.Lock()
	entry, aliased := s.aliases[guiID]
	realID = guiID
	provider = ""
	if aliased {
		realID = entry.Real
		provider = entry.Provider
	}
	if provider == "" {
		provider = s.providers[realID]
	}
	s.mu.Unlock()

	if !allowFork || intendedModel == "" || provider == "" {
		return realID, provider
	}
	target := targetProviderFor(intendedModel, provider, s.catalog.slugSet())
	if !switchable(provider, target) {
		return realID, provider
	}
	s.mu.Lock()
	s.forkPending++
	s.mu.Unlock()
	newReal, ok := s.forkThread(realID, target, intendedModel)
	if !ok {
		s.mu.Lock()
		s.forkPending--
		s.mu.Unlock()
		logf("fork-alias: fork failed gui=%s target=%s model=%s; forwarding unchanged", guiID, target, intendedModel)
		return realID, provider
	}
	s.mu.Lock()
	prev := s.aliases[guiID]
	next := aliasEntry{Real: newReal, Provider: target, Forks: append(append([]string{}, prev.Forks...), newReal)}
	s.aliases[guiID] = next
	s.providers[newReal] = target
	s.mu.Unlock()
	if err := s.saveAliases(); err != nil {
		logf("fork-alias: persist failed: %v", err)
	}
	s.mu.Lock()
	s.forkPending--
	s.mu.Unlock()
	logf("fork-alias: gui %s -> real %s provider %s (model %s)", guiID, newReal, target, intendedModel)
	return newReal, target
}

func (s *shimServer) forkThread(realID, target, model string) (string, bool) {
	s.mu.Lock()
	s.forkSeq++
	id := fmt.Sprintf("tokenplan-shim-fork-%d", s.forkSeq)
	// pendingShim is keyed by the raw JSON id (quoted), matching idKey().
	key := fmt.Sprintf("%q", id)
	ch := make(chan []byte, 1)
	s.pendingShim[key] = ch
	s.mu.Unlock()
	cleanup := func() {
		s.mu.Lock()
		delete(s.pendingShim, key)
		s.mu.Unlock()
	}
	params := map[string]any{"threadId": realID, "modelProvider": target}
	if model != "" {
		params["model"] = model
	}
	req := map[string]any{"jsonrpc": "2.0", "id": id, "method": "thread/fork", "params": params}
	raw, err := json.Marshal(req)
	if err != nil {
		cleanup()
		return "", false
	}
	s.writeMu.Lock()
	_, werr := s.stdin.Write(append(raw, '\n'))
	s.writeMu.Unlock()
	if werr != nil {
		cleanup()
		return "", false
	}
	select {
	case line := <-ch:
		var resp struct {
			Result struct {
				Thread struct {
					ID            string `json:"id"`
					ModelProvider string `json:"modelProvider"`
				} `json:"thread"`
			} `json:"result"`
			Error json.RawMessage `json:"error"`
		}
		if json.Unmarshal(line, &resp) != nil || resp.Result.Thread.ID == "" || len(resp.Error) > 0 {
			logf("fork-alias: fork response unusable: %.200s", string(line))
			return "", false
		}
		return resp.Result.Thread.ID, true
	case <-time.After(forkTimeout):
		cleanup()
		logf("fork-alias: fork timed out after %s", forkTimeout)
		return "", false
	}
}

func (s *shimServer) learnProviders(v any) {
	switch x := v.(type) {
	case map[string]any:
		id, _ := x["id"].(string)
		provider, _ := x["modelProvider"].(string)
		if id != "" && provider != "" {
			s.mu.Lock()
			s.providers[id] = provider
			s.mu.Unlock()
		}
		for _, val := range x {
			s.learnProviders(val)
		}
	case []any:
		for _, val := range x {
			s.learnProviders(val)
		}
	}
}

// rewriteThreadIds replaces real fork ids with their GUI ids in threadId
// fields and thread objects. Other string values are left alone.
func rewriteThreadIds(v any, rev map[string]string) {
	switch x := v.(type) {
	case map[string]any:
		for key, val := range x {
			if key == "threadId" {
				if s, ok := val.(string); ok {
					if gui, ok := rev[s]; ok {
						x[key] = gui
						continue
					}
				}
			}
			if key == "thread" {
				if obj, ok := val.(map[string]any); ok {
					if id, ok := obj["id"].(string); ok {
						if gui, ok := rev[id]; ok {
							obj["id"] = gui
						}
					}
				}
			}
			rewriteThreadIds(val, rev)
		}
	case []any:
		for _, val := range x {
			rewriteThreadIds(val, rev)
		}
	}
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

func paramString(params map[string]json.RawMessage, key string) string {
	raw, ok := params[key]
	if !ok {
		return ""
	}
	var s string
	_ = json.Unmarshal(raw, &s)
	return s
}

func rebuildLine(id json.RawMessage, method string, params map[string]json.RawMessage) []byte {
	newParams, err := json.Marshal(params)
	if err != nil {
		return nil
	}
	rebuilt := map[string]json.RawMessage{
		"jsonrpc": json.RawMessage(`"2.0"`),
		"id":      id,
		"method":  json.RawMessage(fmt.Sprintf("%q", method)),
		"params":  newParams,
	}
	out, err := json.Marshal(rebuilt)
	if err != nil {
		return nil
	}
	return append(out, '\n')
}

func main() {
	realPath, err := resolveRealCodex()
	if err != nil {
		fmt.Fprintln(os.Stderr, "codex-shim:", err)
		os.Exit(126)
	}
	server := newShimServer(&catalogSource{})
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
	server.stdin = stdin

	go func() {
		defer stdin.Close()
		reader := bufio.NewReaderSize(os.Stdin, 1<<20)
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) > 0 {
				out := server.clientLine(line)
				if out != nil {
					server.writeMu.Lock()
					_, werr := stdin.Write(out)
					server.writeMu.Unlock()
					if werr != nil {
						return
					}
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
			if len(line) > 0 {
				if out := server.serverLine(line); out != nil {
					server.emitToClient(out)
				}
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

// clientLine transforms one Desktop->server line. It may block briefly on a
// shim-issued thread/fork when the picked model belongs to another provider.
func (s *shimServer) clientLine(line []byte) []byte {
	trimmed := strings.TrimSpace(string(line))
	if !strings.HasPrefix(trimmed, "{") {
		return line
	}
	var msg rpcMessage
	if err := json.Unmarshal(line, &msg); err != nil {
		return line
	}
	params := map[string]json.RawMessage{}
	if len(msg.Params) > 0 {
		_ = json.Unmarshal(msg.Params, &params)
	}
	switch msg.Method {
	case "model/list":
		if len(msg.ID) > 0 {
			provider := paramString(params, "modelProvider")
			// Every Tokplan-capable picker must show the same merged list:
			// native ChatGPT models plus Tokenplan models. When Desktop asks
			// for the tokenplan provider (a Tokenplan thread), fetch the
			// native catalog from the real server and merge Tokenplan into it.
			mergeable := provider == "" || provider == openaiProviderID || provider == tokenplanProviderID
			s.mu.Lock()
			s.pendingMerge[idKey(msg.ID)] = mergeable
			s.mu.Unlock()
			if provider == tokenplanProviderID {
				params["modelProvider"] = json.RawMessage(`"openai"`)
				if out := rebuildLine(msg.ID, "model/list", params); out != nil {
					return out
				}
			}
		}
		return line
	case "thread/list":
		if len(msg.ID) > 0 {
			s.mu.Lock()
			s.pendingList[idKey(msg.ID)] = true
			s.mu.Unlock()
		}
		return line
	case "initialize":
		if len(msg.ID) > 0 {
			s.mu.Lock()
			s.initIDs[idKey(msg.ID)] = true
			s.mu.Unlock()
		}
		return line
	case "initialized", "notifications/initialized":
		s.emitUsageBannerAsync()
		return line
	case "thread/start":
		if len(msg.ID) > 0 {
			s.mu.Lock()
			s.startIDs[idKey(msg.ID)] = true
			s.mu.Unlock()
		}
		return s.threadStartLine(line, msg, params)
	case "turn/start":
		return s.turnStartLine(line, msg, params)
	case "thread/settings/update":
		return s.settingsUpdateLine(line, msg, params)
	case "thread/resume":
		return s.resumeLine(line, msg, params)
	default:
		// Generic threadId alias rewrite for thread-scoped methods.
		guiID := paramString(params, "threadId")
		if guiID == "" {
			return line
		}
		s.mu.Lock()
		entry, aliased := s.aliases[guiID]
		s.mu.Unlock()
		if !aliased {
			return line
		}
		b, _ := json.Marshal(entry.Real)
		params["threadId"] = b
		if out := rebuildLine(msg.ID, msg.Method, params); out != nil {
			return out
		}
		return line
	}
}

func (s *shimServer) threadStartLine(line []byte, msg rpcMessage, params map[string]json.RawMessage) []byte {
	model := paramString(params, "model")
	if model == "" || !s.catalog.slugSet()[model] {
		return line
	}
	provider := paramString(params, "modelProvider")
	var cfg map[string]json.RawMessage
	if raw, ok := params["config"]; ok {
		_ = json.Unmarshal(raw, &cfg)
	}
	cfgProvider := ""
	if cfg != nil {
		cfgProvider = paramString(cfg, "model_provider")
	}
	if provider == tokenplanProviderID && (cfg == nil || cfgProvider == "" || cfgProvider == tokenplanProviderID) {
		return line
	}
	pb, _ := json.Marshal(tokenplanProviderID)
	params["modelProvider"] = pb
	if cfg != nil {
		if _, has := cfg["model_provider"]; has {
			cfg["model_provider"] = pb
			if nb, err := json.Marshal(cfg); err == nil {
				params["config"] = nb
			}
		}
	}
	if out := rebuildLine(msg.ID, "thread/start", params); out != nil {
		logf("thread/start: injected modelProvider=tokenplan for model=%s", model)
		return out
	}
	return line
}

func intendedModel(params map[string]json.RawMessage, stash string) string {
	if m := paramString(params, "model"); m != "" {
		return m
	}
	if raw, ok := params["collaborationMode"]; ok {
		var cm struct {
			Settings struct {
				Model string `json:"model"`
			} `json:"settings"`
		}
		if json.Unmarshal(raw, &cm) == nil && cm.Settings.Model != "" {
			return cm.Settings.Model
		}
	}
	return stash
}

func (s *shimServer) turnStartLine(line []byte, msg rpcMessage, params map[string]json.RawMessage) []byte {
	guiID := paramString(params, "threadId")
	if guiID == "" {
		return line
	}
	s.mu.Lock()
	stash := s.pendingModel[guiID]
	s.mu.Unlock()
	intended := intendedModel(params, stash)
	realID, _ := s.resolveThread(guiID, intended, true)
	s.mu.Lock()
	delete(s.pendingModel, guiID)
	s.mu.Unlock()
	if realID == guiID {
		return line
	}
	b, _ := json.Marshal(realID)
	params["threadId"] = b
	if out := rebuildLine(msg.ID, "turn/start", params); out != nil {
		return out
	}
	return line
}

func (s *shimServer) settingsUpdateLine(line []byte, msg rpcMessage, params map[string]json.RawMessage) []byte {
	guiID := paramString(params, "threadId")
	if guiID == "" {
		return line
	}
	model := paramString(params, "model")
	if model != "" {
		s.mu.Lock()
		s.pendingModel[guiID] = model
		s.mu.Unlock()
	}
	realID, provider := s.resolveThread(guiID, "", false)
	changed := false
	// A model from another provider must not be applied to the current real
	// thread: it would leave that thread with an invalid provider/model pair.
	// The turn/start handler forks the thread with the picked model instead.
	if model != "" && provider != "" {
		target := targetProviderFor(model, provider, s.catalog.slugSet())
		if switchable(provider, target) {
			delete(params, "model")
			changed = true
			logf("settings/update: deferred cross-provider model %s (gui=%s provider=%s)", model, guiID, provider)
		}
	}
	if realID != guiID {
		b, _ := json.Marshal(realID)
		params["threadId"] = b
		changed = true
	}
	if !changed {
		return line
	}
	if out := rebuildLine(msg.ID, "thread/settings/update", params); out != nil {
		return out
	}
	return line
}

func (s *shimServer) resumeLine(line []byte, msg rpcMessage, params map[string]json.RawMessage) []byte {
	guiID := paramString(params, "threadId")
	if guiID == "" {
		return line
	}
	realID, provider := s.resolveThread(guiID, "", false)
	if realID == guiID && provider == "" {
		return line
	}
	changed := false
	if realID != guiID {
		b, _ := json.Marshal(realID)
		params["threadId"] = b
		changed = true
	}
	if provider != "" {
		// Resume must name the saved provider or the server guard rejects
		// the change from the GUI thread's original provider.
		if paramString(params, "modelProvider") != provider {
			b, _ := json.Marshal(provider)
			params["modelProvider"] = b
			changed = true
		}
	}
	if !changed {
		return line
	}
	if out := rebuildLine(msg.ID, "thread/resume", params); out != nil {
		return out
	}
	return line
}

// serverLine transforms one server->Desktop line. Shim-issued request
// responses are consumed, never forwarded.
func (s *shimServer) serverLine(line []byte) []byte {
	trimmed := strings.TrimSpace(string(line))
	if !strings.HasPrefix(trimmed, "{") {
		return line
	}
	var msg rpcMessage
	if err := json.Unmarshal(line, &msg); err != nil {
		return line
	}
	if msg.Method == "thread/started" {
		id := ""
		var started struct {
			Thread struct {
				ID string `json:"id"`
			} `json:"thread"`
		}
		if json.Unmarshal(msg.Params, &started) == nil {
			id = started.Thread.ID
		}
		s.mu.Lock()
		pending := s.forkPending > 0
		known := false
		if id != "" {
			for _, entry := range s.aliases {
				if entry.Real == id {
					known = true
					break
				}
				for _, fork := range entry.Forks {
					if fork == id {
						known = true
						break
					}
				}
				if known {
					break
				}
			}
		}
		s.mu.Unlock()
		if pending || (id != "" && known) {
			logf("thread/started: suppressed fork %s (pending=%v)", id, pending)
			return nil
		}
	}
	if len(msg.ID) > 0 {
		key := idKey(msg.ID)
		s.mu.Lock()
		ch, isShim := s.pendingShim[key]
		if isShim {
			delete(s.pendingShim, key)
		}
		s.mu.Unlock()
		if isShim {
			select {
			case ch <- line:
			default:
			}
			return nil
		}
	}
	current := line
	if strings.Contains(string(line), `"modelProvider"`) {
		var generic any
		if json.Unmarshal(line, &generic) == nil {
			s.learnProviders(generic)
		}
	}
	if len(msg.ID) > 0 && len(msg.Result) > 0 {
		key := idKey(msg.ID)
		s.mu.Lock()
		mergeable, trackedMerge := s.pendingMerge[key]
		if trackedMerge {
			delete(s.pendingMerge, key)
		}
		_, trackedList := s.pendingList[key]
		if trackedList {
			delete(s.pendingList, key)
		}
		_, trackedInit := s.initIDs[key]
		if trackedInit {
			delete(s.initIDs, key)
		}
		_, trackedStart := s.startIDs[key]
		if trackedStart {
			delete(s.startIDs, key)
		}
		s.mu.Unlock()
		if trackedMerge && mergeable {
			if merged := s.mergeModelList(current, msg); merged != nil {
				current = merged
			}
		}
		if trackedList {
			if filtered := s.filterThreadList(current, msg); filtered != nil {
				current = filtered
			}
		}
		if (trackedInit || trackedStart) && len(msg.Result) > 0 {
			s.emitUsageBannerAsync()
		}
	}
	rev := s.reverseAliases()
	if len(rev) > 0 {
		hit := false
		text := string(current)
		for realID := range rev {
			if strings.Contains(text, realID) {
				hit = true
				break
			}
		}
		if hit {
			var generic any
			if json.Unmarshal(current, &generic) == nil {
				rewriteThreadIds(generic, rev)
				if out, err := json.Marshal(generic); err == nil {
					current = append(out, '\n')
				}
			}
		}
	}
	return current
}

func (s *shimServer) emitToClient(line []byte) {
	s.outMu.Lock()
	defer s.outMu.Unlock()
	_, _ = os.Stdout.Write(line)
}

// emitUsageBannerAsync fetches the Tokenplan usage with the plugin
// credential (not the ChatGPT token) and sends a synthesized configWarning
// notification to Desktop. It is deterministic (no model turn) and
// fail-open: network errors simply produce no banner. Cooldown prevents
// duplicate banners when Desktop starts several threads at once.
func (s *shimServer) emitUsageBannerAsync() {
	go func() {
		s.mu.Lock()
		recent := time.Since(s.lastBanner) < 30*time.Second
		s.mu.Unlock()
		if recent {
			return
		}
		banner, ok := s.usage.get()
		if !ok || banner.summary == "" {
			return
		}
		s.mu.Lock()
		if time.Since(s.lastBanner) < 30*time.Second {
			s.mu.Unlock()
			return
		}
		s.lastBanner = time.Now()
		s.mu.Unlock()
		notification := map[string]any{
			"jsonrpc": "2.0",
			"method":  "configWarning",
			"params": map[string]any{
				"summary": banner.summary,
				"details": banner.details,
			},
		}
		raw, err := json.Marshal(notification)
		if err != nil {
			return
		}
		s.emitToClient(append(raw, '\n'))
		logf("usage banner: emitted configWarning")
	}()
}

func (s *shimServer) mergeModelList(line []byte, msg rpcMessage) []byte {
	models := s.catalog.get()
	if len(models) == 0 {
		return nil
	}
	var result struct {
		Data []map[string]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(msg.Result, &result); err != nil || len(result.Data) == 0 {
		return nil
	}
	existing := map[string]bool{}
	for _, item := range result.Data {
		for _, field := range []string{"model", "id", "slug"} {
			if raw, ok := item[field]; ok {
				var v string
				if json.Unmarshal(raw, &v) == nil {
					existing[v] = true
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
		return nil
	}
	newResult, err := json.Marshal(result)
	if err != nil {
		return nil
	}
	var full map[string]json.RawMessage
	if err := json.Unmarshal(line, &full); err != nil {
		return nil
	}
	full["result"] = newResult
	out, err := json.Marshal(full)
	if err != nil {
		return nil
	}
	logf("model/list id=%s appended %d tokenplan models", idKey(msg.ID), added)
	return append(out, '\n')
}

func (s *shimServer) filterThreadList(line []byte, msg rpcMessage) []byte {
	rev := s.reverseAliases()
	if len(rev) == 0 {
		return nil
	}
	s.mu.Lock()
	aliases := make(map[string]aliasEntry, len(s.aliases))
	for gui, entry := range s.aliases {
		aliases[gui] = entry
	}
	s.mu.Unlock()
	var result struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(msg.Result, &result); err != nil {
		return nil
	}
	itemID := func(item map[string]any) string {
		if v, ok := item["id"].(string); ok {
			return v
		}
		if th, ok := item["thread"].(map[string]any); ok {
			if v, ok := th["id"].(string); ok {
				return v
			}
		}
		return ""
	}
	byID := make(map[string]map[string]any, len(result.Data))
	for _, item := range result.Data {
		if id := itemID(item); id != "" {
			byID[id] = item
		}
	}
	kept := result.Data[:0]
	changed := false
	for _, item := range result.Data {
		id := itemID(item)
		if _, isFork := rev[id]; isFork {
			changed = true
			continue
		}
		// The GUI thread id stays stable, but its metadata must reflect the
		// current real fork so the sidebar shows the right provider/model.
		if entry, ok := aliases[id]; ok {
			if realItem, ok := byID[entry.Real]; ok {
				for _, field := range []string{"modelProvider", "model", "reasoningEffort", "preview", "updatedAt", "recencyAt", "status"} {
					if v, ok := realItem[field]; ok {
						item[field] = v
						changed = true
					}
				}
			}
		}
		kept = append(kept, item)
	}
	if !changed {
		return nil
	}
	result.Data = kept
	newResult, err := json.Marshal(result)
	if err != nil {
		return nil
	}
	var full map[string]json.RawMessage
	if err := json.Unmarshal(line, &full); err != nil {
		return nil
	}
	full["result"] = newResult
	out, err := json.Marshal(full)
	if err != nil {
		return nil
	}
	logf("thread/list id=%s filtered fork doubles", idKey(msg.ID))
	return append(out, '\n')
}
