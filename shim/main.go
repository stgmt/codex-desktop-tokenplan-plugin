// codex-shim: forwards stdio between the caller (Codex Desktop) and the real
// codex app-server binary, rewriting only Tokenplan picker and thread settings:
//   - model/list responses for the default/openai provider gain Tokenplan
//     models (merged picker without touching the global catalog);
//   - start, resume and fork of a Tokenplan thread select its provider
//     and disable the unsupported web_search tool for that thread only.
//   - reasoning effort is restricted to that model's current server catalog.
//
// Everything else is forwarded byte-for-byte. Parse failures fail open, except
// an ambiguous resume/fork of a thread whose owner cannot be verified:
// it gets an explicit JSON-RPC error instead of being forwarded to a possibly
// different provider. Tokenplan models come only from the gateway Codex catalog
// endpoint ({gateway_base}/codex/models, the provider's own model_catalog_url).
// Desktop finds this binary through CODEX_CLI_PATH.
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
const catalogNegativeTTL = time.Minute
const catalogFetchTimeout = 5 * time.Second
const defaultThreadLookupTimeout = 5 * time.Second
const rpcLookupErrorCode = -32000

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
	// Before Desktop's first launch, the user bin directory and PATH alias
	// may both be absent. The Store package already includes the real CLI.
	if p := packagedCodexCLI(); p != "" && !samePath(p, self) {
		return p, nil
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

// On Windows thread/read can return a verbatim path even when thread/start
// returned an ordinary one. Keep the actual path components intact.
func rolloutPath(path string) string {
	if filepath.Separator != '\\' {
		return path
	}
	path = filepath.ToSlash(path)
	if rest, ok := strings.CutPrefix(path, "//?/UNC/"); ok {
		return "//" + rest
	}
	return strings.TrimPrefix(path, "//?/")
}

func codexHome() string {
	if v := strings.TrimSpace(os.Getenv("CODEX_HOME")); v != "" {
		return v
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".codex")
}

type tpModel struct {
	Slug          string   `json:"slug"`
	DisplayName   string   `json:"display_name"`
	Description   string   `json:"description"`
	Modalities    []string `json:"input_modalities"`
	ContextWindow *int64   `json:"context_window"`
	MaxOutput     *int64   `json:"max_output_tokens"`
	DefaultEffort *string  `json:"default_reasoning_level"`
	Efforts       []struct {
		Effort      string `json:"effort"`
		Description string `json:"description"`
	} `json:"supported_reasoning_levels"`
}

// These are client protocol values, not the capabilities of a particular
// model. Only the authenticated gateway can offer a level or choose a default.
func (m tpModel) validate() error {
	if strings.TrimSpace(m.Slug) == "" || m.Slug != strings.TrimSpace(m.Slug) {
		return fmt.Errorf("invalid model id")
	}
	if m.ContextWindow != nil && *m.ContextWindow <= 0 || m.MaxOutput != nil && *m.MaxOutput <= 0 {
		return fmt.Errorf("invalid model limits")
	}
	if len(m.Modalities) == 0 {
		return fmt.Errorf("missing input modalities")
	}
	for _, v := range m.Modalities {
		if v != "text" && v != "image" {
			return fmt.Errorf("unsupported input modality")
		}
	}
	if m.Efforts == nil || (len(m.Efforts) == 0) != (m.DefaultEffort == nil) {
		return fmt.Errorf("inconsistent reasoning settings")
	}
	seen := map[string]bool{}
	for _, level := range m.Efforts {
		switch level.Effort {
		case "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra":
		default:
			return fmt.Errorf("unsupported reasoning level")
		}
		if seen[level.Effort] {
			return fmt.Errorf("duplicate reasoning level")
		}
		seen[level.Effort] = true
	}
	if m.DefaultEffort != nil && !seen[*m.DefaultEffort] {
		return fmt.Errorf("default reasoning level not in the model catalog")
	}
	return nil
}

func (m tpModel) effort(requested string) string {
	for _, level := range m.Efforts {
		if level.Effort == requested {
			return requested
		}
	}
	if m.DefaultEffort != nil {
		return *m.DefaultEffort
	}
	return ""
}

// v2.Model.defaultReasoningEffort is a required nonempty string even for
// models without a reasoning selector. The marker is never a selectable level.
func (m tpModel) pickerDefault() string {
	if m.DefaultEffort == nil {
		return "none"
	}
	return *m.DefaultEffort
}

// Match Codex's ModelInfo -> ModelPreset -> v2.Model conversion. A native
// model is not a template: its upgrades, access programs and tiers are its own.
func (m tpModel) pickerEntry() map[string]any {
	levels := make([]map[string]string, 0, len(m.Efforts))
	for _, level := range m.Efforts {
		levels = append(levels, map[string]string{"reasoningEffort": level.Effort, "description": level.Description})
	}
	name := strings.TrimSpace(m.DisplayName)
	if len(name) > len("Tokenplan") && strings.EqualFold(name[:len("Tokenplan")], "Tokenplan") {
		tail := name[len("Tokenplan"):]
		if strings.HasPrefix(tail, "·") || strings.TrimSpace(tail) != tail {
			name = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(tail), "·"))
		}
	}
	if name == "" {
		name = m.Slug
	}
	// Window and output limits belong to ModelInfo (model_catalog_url).
	// v2.Model has no such fields. Do not copy limits from a native model.
	return map[string]any{
		"model": m.Slug, "id": m.Slug, "displayName": "Tokenplan · " + name, "description": m.Description,
		"inputModalities": append([]string{}, m.Modalities...), "hidden": false, "isDefault": false,
		"supportedReasoningEfforts": levels, "defaultReasoningEffort": m.pickerDefault(),
		"upgrade": nil, "upgradeInfo": nil, "availabilityNux": nil, "modelSpecialty": nil,
		"multiAgentVersion": nil, "supportsPersonality": false, "availableAccessPrograms": nil,
		"additionalSpeedTiers": []string{}, "serviceTiers": []any{}, "defaultServiceTier": nil,
	}
}

type catalogSource struct {
	// Only the stdout reader updates the picker and its retry deadline.
	// The stdin reader checks chat capabilities independently at dispatch.
	nextRetry time.Time
	account   catalogIdentity
	mu        sync.Mutex
	added     map[string]bool
	addedFor  catalogIdentity
}

func (s *catalogSource) get() []tpModel {
	account := currentIdentity()
	if account == s.account && time.Now().Before(s.nextRetry) {
		return nil
	}
	s.account = account
	s.nextRetry = time.Time{}
	models, err := fetchGatewayCatalog()
	if account != currentIdentity() {
		return nil
	}
	if err != nil || len(models) == 0 {
		logf("catalog: no available models (error: %v)", err)
		s.nextRetry = time.Now().Add(catalogNegativeTTL)
		return nil
	}
	return models
}

func (s *catalogSource) setAdded(slugs map[string]bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.added = slugs
	s.addedFor = s.account
}

func (s *catalogSource) changedSincePicker(slug string, account catalogIdentity) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.added[slug] && s.addedFor != account
}

func (s *catalogSource) isAdded(slug string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.added[slug]
}

func parseCatalog(raw []byte) ([]tpModel, error) {
	var catalog struct {
		Models []tpModel `json:"models"`
	}
	if err := json.Unmarshal(raw, &catalog); err != nil {
		return nil, err
	}
	var out []tpModel
	for _, m := range catalog.Models {
		if err := m.validate(); err != nil {
			return nil, err
		}
		out = append(out, m)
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

type rpcMessage struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
}

func idKey(raw json.RawMessage) string {
	return strings.TrimSpace(string(raw))
}

type serialWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (s *serialWriter) write(p []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.w.Write(p)
	return err
}

func rpcErrorLine(id json.RawMessage, code int, message string) []byte {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	var resp struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Error   struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	resp.JSONRPC = "2.0"
	resp.ID = id
	resp.Error.Code = code
	resp.Error.Message = message
	out, err := json.Marshal(resp)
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
	catalog := &catalogSource{}
	effort := newEffortPolicy(catalog)
	logf("starting Codex")

	env := make([]string, 0, len(os.Environ()))
	for _, kv := range os.Environ() {
		if key, _, _ := strings.Cut(kv, "="); strings.EqualFold(key, "CODEX_CLI_PATH") {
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
	// The panel is optional. Its checks and lifetime never block RPC or
	// determine the exit status of the real app-server.
	go startNativePanel(os.Args[1:])

	var mu sync.Mutex
	pendingMerge := map[string]bool{}
	lookup := threadLookup{catalog: catalog}
	clientOut := &serialWriter{w: os.Stdout}

	go func() {
		defer stdin.Close()
		reader := bufio.NewReaderSize(os.Stdin, 1<<20)
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) > 0 {
				forward, reply := lookup.resolve(line, func(request []byte) error {
					_, err := stdin.Write(request)
					return err
				})
				if len(reply) > 0 {
					if werr := clientOut.write(reply); werr != nil {
						return
					}
					continue
				}
				out := clientLine(forward, catalog, pendingMerge, &mu)
				out, rejection := effort.prepare(out)
				if len(rejection) != 0 {
					if clientOut.write(rejection) != nil {
						return
					}
					continue
				}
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
				effort.observe(line)
				out := serverLine(line, catalog, pendingMerge, &mu)
				if clientOut.write(out) != nil {
					return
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

// Desktop can resume a saved thread with its model before model/list. Resume
// inherits the provider but loses the search override. Fork may use the default.
// Query metadata before forwarding either request, without loading chat turns.
// The single stdin reader preserves request order. The stdout reader can keep
// forwarding notifications and responses while the lookup is in flight.
type threadLookup struct {
	catalog *catalogSource
	mu      sync.Mutex
	id      string
	reply   chan json.RawMessage
	timeout time.Duration
}

// Private per-process namespace lets us discard a late metadata reply even
// after another lookup has started, without reserving any public client IDs.
var lookupPrefix = "tokenplan-thread-read-" + rand.Text() + "-"

func (q *threadLookup) waitTimeout() time.Duration {
	if q.timeout > 0 {
		return q.timeout
	}
	return defaultThreadLookupTimeout
}

func (q *threadLookup) read(method string, params map[string]any, send func([]byte) error) (json.RawMessage, string) {
	id := lookupPrefix + rand.Text()
	request, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": id, "method": method,
		"params": params,
	})
	replyCh := make(chan json.RawMessage, 1)
	q.mu.Lock()
	q.id, q.reply = id, replyCh
	q.mu.Unlock()
	clear := func() {
		q.mu.Lock()
		if q.id == id {
			q.id, q.reply = "", nil
		}
		q.mu.Unlock()
	}
	if send(append(request, '\n')) != nil {
		clear()
		return nil, method + " request failed"
	}
	timer := time.NewTimer(q.waitTimeout())
	defer timer.Stop()
	var data json.RawMessage
	select {
	case data = <-replyCh:
	case <-timer.C:
		clear()
		return nil, method + " timed out"
	}
	var response struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code int `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(data, &response) != nil {
		return nil, "invalid " + method + " response"
	}
	if response.Error != nil {
		return nil, fmt.Sprintf("%s failed (%d)", method, response.Error.Code)
	}
	return response.Result, ""
}

// After "Gateway or custom provider" login the active provider can be omitted
// from thread/start and its catalog may already be native to app-server. Ask
// Codex for the effective configuration of this cwd, including project layers.
// Do not use the installed plugin, the model name or a previous chat as proof.
func (q *threadLookup) newThread(line []byte, msg rpcMessage, send func([]byte) error) []byte {
	var p struct {
		Cwd                  *string
		Model, ModelProvider string
		Config               struct {
			ModelProvider string `json:"model_provider"`
		}
	}
	if len(msg.ID) == 0 || len(msg.Params) == 0 || string(msg.Params) == "null" || json.Unmarshal(msg.Params, &p) != nil ||
		p.ModelProvider != "" || p.Config.ModelProvider != "" || (p.Model != "" && q.catalog != nil && q.catalog.isAdded(p.Model)) {
		return line
	}
	data, reason := q.read("config/read", map[string]any{"cwd": p.Cwd, "includeLayers": false}, send)
	var result struct {
		Config struct {
			Provider string `json:"model_provider"`
		}
	}
	if reason != "" || json.Unmarshal(data, &result) != nil || result.Config.Provider != tokenplanProviderID {
		return line
	}
	// Leave selection to app-server. A start without a model must not be
	// forced through the picker's explicit model and effort validation.
	params, err := fieldObject(msg.Params)
	if err != nil {
		return line
	}
	cfg, err := fieldObject(params["config"])
	if err != nil {
		return line
	}
	return writeThreadSettings(line, params, cfg)
}

func (q *threadLookup) resolve(line []byte, send func([]byte) error) (forward, reply []byte) {
	if !bytes.Contains(line, []byte("thread/start")) && !bytes.Contains(line, []byte("thread/resume")) && !bytes.Contains(line, []byte("thread/fork")) {
		return line, nil
	}
	var msg rpcMessage
	if json.Unmarshal(line, &msg) != nil {
		return line, nil
	}
	if msg.Method == "thread/start" {
		return q.newThread(line, msg, send), nil
	}
	if msg.Method != "thread/resume" && msg.Method != "thread/fork" {
		return line, nil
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
	if json.Unmarshal(msg.Params, &p) != nil || p.ThreadID == "" || p.History != nil {
		return line, nil
	}
	for _, provider := range []string{p.ModelProvider, p.Config.ModelProvider} {
		if provider != "" && provider != tokenplanProviderID {
			return line, nil
		}
	}
	fail := func(reason string) ([]byte, []byte) {
		return nil, rpcErrorLine(msg.ID, rpcLookupErrorCode,
			"cannot safely forward "+msg.Method+": "+reason)
	}
	resultData, reason := q.read("thread/read", map[string]any{"threadId": p.ThreadID, "includeTurns": false}, send)
	if reason != "" {
		return fail(reason)
	}
	var result struct {
		Thread struct{ ID, ModelProvider, Model, Path, ReasoningEffort string }
	}
	if json.Unmarshal(resultData, &result) != nil || result.Thread.ID == "" {
		return fail("invalid thread/read result")
	}
	if result.Thread.ID != p.ThreadID {
		return fail("thread/read returned another thread")
	}
	if result.Thread.ModelProvider == "" {
		return fail("thread/read returned no provider")
	}
	if result.Thread.ModelProvider != tokenplanProviderID {
		return line, nil
	}
	// Codex can load a rollout by path instead of ID. A lookup for a different
	// rollout cannot authorize rewriting this request. Do not disclose paths.
	if p.Path != nil && (*p.Path == "" || result.Thread.Path == "" || rolloutPath(*p.Path) != rolloutPath(result.Thread.Path)) {
		return fail("thread/read did not confirm the requested path")
	}
	if result.Thread.Model == "" {
		return fail("Tokenplan thread/read returned no model")
	}
	model := result.Thread.Model
	for _, selected := range []string{p.Config.Model, p.Model} {
		if selected == "" {
			continue
		}
		if selected != result.Thread.Model && (q.catalog == nil || !q.catalog.isAdded(selected)) {
			return line, nil
		}
		model = selected
	}
	var envelope, params map[string]json.RawMessage
	if json.Unmarshal(line, &envelope) != nil || envelope == nil || json.Unmarshal(msg.Params, &params) != nil || params == nil {
		return fail("invalid request")
	}
	params["model"], _ = json.Marshal(model)
	params["modelProvider"], _ = json.Marshal(tokenplanProviderID)
	if model == result.Thread.Model && result.Thread.ReasoningEffort != "" {
		cfg := map[string]json.RawMessage{}
		if raw := params["config"]; raw != nil && json.Unmarshal(raw, &cfg) != nil {
			return fail("invalid configuration")
		}
		if cfg == nil {
			cfg = map[string]json.RawMessage{}
		}
		if _, ok := cfg["model_reasoning_effort"]; !ok {
			cfg["model_reasoning_effort"], _ = json.Marshal(result.Thread.ReasoningEffort)
			params["config"], _ = json.Marshal(cfg)
		}
	}
	encoded, err := json.Marshal(params)
	if err != nil {
		return fail("cannot encode rewritten params")
	}
	envelope["params"] = encoded
	out, err := json.Marshal(envelope)
	if err != nil {
		return fail("cannot encode rewritten request")
	}
	return append(out, '\n'), nil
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
	q.reply <- append(json.RawMessage(nil), line...)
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
		var params struct {
			ModelProvider string          `json:"modelProvider"`
			Cursor        json.RawMessage `json:"cursor"`
		}
		if len(msg.Params) > 0 && json.Unmarshal(msg.Params, &params) != nil {
			return line
		}
		if params.ModelProvider != "" && params.ModelProvider != "openai" {
			return line
		}
		mu.Lock()
		pending[idKey(msg.ID)] = params.Cursor == nil || string(params.Cursor) == "null"
		mu.Unlock()
		return line
	}
	switch msg.Method {
	case "thread/start":
		return configureThread(line, msg.Params, catalog)
	case "thread/resume", "thread/fork":
		// The saved provider (or an explicit choice) takes precedence over
		// a matching picker slug. A native thread must keep its search setting.
		return configureThread(line, msg.Params, nil)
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
	if !owned && model != "" && catalog != nil && catalog.isAdded(model) {
		owned = true
	}
	if !owned || (provider == tokenplanProviderID && (cfg["model_provider"] == nil || override == tokenplanProviderID) && string(cfg["web_search"]) == `"disabled"`) {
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
	return writeThreadSettings(line, params, cfg)
}

func writeThreadSettings(line []byte, params, cfg rawFields) []byte {
	var envelope map[string]json.RawMessage
	if json.Unmarshal(line, &envelope) != nil || envelope == nil {
		return line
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
	if err := json.Unmarshal(line, &msg); err != nil || len(msg.ID) == 0 || msg.Method != "" {
		return line
	}
	key := idKey(msg.ID)
	mu.Lock()
	mergeable, tracked := pending[key]
	if tracked {
		delete(pending, key)
	}
	mu.Unlock()
	if !tracked {
		return line
	}
	// We can only exclude native slug collisions with a complete list. A
	// continuation can also end with nextCursor:null, so check both cursors.
	var result map[string]json.RawMessage
	var data []json.RawMessage
	if !mergeable || json.Unmarshal(msg.Result, &result) != nil ||
		(result["nextCursor"] != nil && string(result["nextCursor"]) != "null") ||
		json.Unmarshal(result["data"], &data) != nil || len(data) == 0 {
		catalog.setAdded(nil)
		return line
	}
	existing := map[string]bool{}
	for _, item := range data {
		var native struct{ Model, ID, Slug string }
		if json.Unmarshal(item, &native) != nil || (native.Model == "" && native.ID == "" && native.Slug == "") {
			catalog.setAdded(nil)
			return line
		}
		existing[native.Model], existing[native.ID], existing[native.Slug] = true, true, true
	}
	addedSet := map[string]bool{}
	for _, m := range catalog.get() {
		if existing[m.Slug] || addedSet[m.Slug] {
			continue
		}
		item, err := json.Marshal(m.pickerEntry())
		if err != nil {
			catalog.setAdded(nil)
			return line
		}
		data = append(data, item)
		addedSet[m.Slug] = true
	}
	if len(addedSet) == 0 {
		catalog.setAdded(nil)
		return line
	}
	result["data"], _ = json.Marshal(data)
	newResult, err := json.Marshal(result)
	if err != nil {
		catalog.setAdded(nil)
		return line
	}
	var full map[string]json.RawMessage
	if err := json.Unmarshal(line, &full); err != nil {
		catalog.setAdded(nil)
		return line
	}
	full["result"] = newResult
	out, err := json.Marshal(full)
	if err != nil {
		catalog.setAdded(nil)
		return line
	}
	catalog.setAdded(addedSet)
	logf("model/list id=%s appended %d tokenplan models", key, len(addedSet))
	return append(out, '\n')
}
