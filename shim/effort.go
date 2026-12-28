package main

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Keep the device identity, never the key or the conversation input. A
// replacement login must not inherit the previous device's chat selection.
type catalogIdentity [sha256.Size]byte

func currentIdentity() catalogIdentity {
	data, _ := os.ReadFile(filepath.Join(codexHome(), "tokenplan", "credential.json"))
	return sha256.Sum256(append(data, os.Getenv("TOKENPLAN_CATALOG_URL")...))
}

type selection struct {
	account catalogIdentity
	model   string
	effort  string
}

type pendingSelection struct {
	selection
	turnThread string
}

// Request and response processing run on different goroutines. Only a
// successful thread RPC binds a thread and only an accepted turn changes
// its selection. A native thread's slug alone is never sufficient.
type effortPolicy struct {
	catalog *catalogSource
	mu      sync.Mutex
	threads map[string]selection
	pending map[string]pendingSelection
}

func newEffortPolicy(catalog *catalogSource) *effortPolicy {
	return &effortPolicy{catalog: catalog, threads: make(map[string]selection), pending: make(map[string]pendingSelection)}
}

func (p *effortPolicy) observe(line []byte) {
	if !bytes.Contains(line, []byte(`"id"`)) && !bytes.Contains(line, []byte("thread/closed")) {
		return
	}
	var response struct {
		ID     json.RawMessage
		Method string
		Params struct{ ThreadID string }
		Result *struct {
			Model, ModelProvider string
			Thread               struct{ ID, ModelProvider string }
			Turn                 *struct{ ID string }
		}
	}
	if json.Unmarshal(line, &response) != nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if response.Method == "thread/closed" {
		delete(p.threads, response.Params.ThreadID)
	}
	if response.Method != "" || len(response.ID) == 0 {
		return
	}
	key := idKey(response.ID)
	change, ok := p.pending[key]
	delete(p.pending, key)
	r := response.Result
	if !ok || r == nil {
		return
	}
	if id := change.turnThread; id != "" {
		if r.Turn != nil && r.Turn.ID != "" && p.threads[id].account == change.account {
			p.threads[id] = change.selection
		}
		return
	}
	if id := r.Thread.ID; id != "" {
		delete(p.threads, id)
		if change.model != "" && r.ModelProvider == tokenplanProviderID && r.Model == change.model &&
			(r.Thread.ModelProvider == "" || r.Thread.ModelProvider == tokenplanProviderID) {
			p.threads[id] = change.selection
		}
	}
}

func (p *effortPolicy) prepare(line []byte) ([]byte, []byte) {
	var msg rpcMessage
	if json.Unmarshal(line, &msg) != nil || len(msg.ID) == 0 {
		return line, nil
	}
	var params struct {
		ModelProvider, ThreadID string
	}
	if json.Unmarshal(msg.Params, &params) != nil {
		return line, nil
	}
	var prior selection
	var pending pendingSelection
	key := idKey(msg.ID)
	switch msg.Method {
	case "thread/start", "thread/resume", "thread/fork":
		if params.ModelProvider != tokenplanProviderID {
			// A native resume can replace an earlier binding with the same id.
			p.mu.Lock()
			p.pending[key] = pendingSelection{}
			p.mu.Unlock()
			return line, nil
		}
	case "turn/start":
		p.mu.Lock()
		prior = p.threads[params.ThreadID]
		p.mu.Unlock()
		if prior.model == "" {
			return line, nil
		}
		pending.turnThread = params.ThreadID
	default:
		return line, nil
	}
	out, choice, err := p.applyEffort(line, msg, prior)
	if err != nil {
		if _, invalid := err.(invalidEffort); invalid {
			return nil, rpcErrorLine(msg.ID, -32602, err.Error())
		}
		return nil, rpcErrorLine(msg.ID, rpcLookupErrorCode, "cannot safely forward "+msg.Method+": "+err.Error())
	}
	pending.selection = choice
	p.mu.Lock()
	p.pending[key] = pending
	p.mu.Unlock()
	return out, nil
}

type rawFields = map[string]json.RawMessage

func fieldObject(raw json.RawMessage) (rawFields, error) {
	v := rawFields{}
	if len(raw) != 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &v); err != nil {
			return nil, fmt.Errorf("invalid model settings")
		}
	}
	return v, nil
}

type effortArgs struct {
	Model  string
	Effort *string
	Config struct {
		Model  string
		Effort string `json:"model_reasoning_effort"`
	}
	CollaborationMode *struct {
		Settings struct {
			Model  string
			Effort *string `json:"reasoning_effort"`
		}
	}
}

func (a effortArgs) requested(prior selection) (model, requested string, explicit bool) {
	if prior.model == "" {
		return cmp.Or(a.Model, a.Config.Model), a.Config.Effort, false
	}
	model, effort := a.Model, a.Effort
	if mode := a.CollaborationMode; mode != nil {
		model = cmp.Or(model, mode.Settings.Model)
		effort = cmp.Or(effort, mode.Settings.Effort)
	}
	model = cmp.Or(model, prior.model)
	if effort != nil {
		// During a model switch Desktop may echo the previous selection.
		// A different value is an explicit choice, even during the switch.
		carried := model != prior.model && *effort == cmp.Or(prior.effort, "none")
		return model, *effort, !carried
	}
	if model == prior.model {
		return model, prior.effort, false
	}
	return model, "", false
}

type invalidEffort string

func (message invalidEffort) Error() string { return string(message) }

// Never silently change an explicit user choice before a billable turn.
// Only validated catalog values are safe to echo in the diagnostic.
func (m tpModel) resolveEffort(requested string, explicit bool) (string, error) {
	selected := m.effort(requested)
	if !explicit || selected != "" && selected == requested {
		return selected, nil
	}
	if len(m.Efforts) == 0 {
		if requested == "none" {
			return "", nil
		}
		return "", invalidEffort("Эта модель не поддерживает выбор уровня рассуждений. Снимите выбор и отправьте сообщение снова.")
	}
	allowed := make([]string, len(m.Efforts))
	for i, level := range m.Efforts {
		allowed[i] = level.Effort
	}
	return "", invalidEffort("Запрос не отправлен. Выберите доступный уровень рассуждений (" + strings.Join(allowed, ", ") + ") и повторите отправку.")
}

func (p *effortPolicy) selectModel(args effortArgs, prior selection) (selection, error) {
	slug, requested, explicit := args.requested(prior)
	account := currentIdentity()
	if prior.model != "" && prior.account != account || p.catalog.changedSincePicker(slug, account) {
		return selection{}, fmt.Errorf("Tokenplan login changed, refresh models and reopen this chat")
	}
	// A picker result is only evidence that the slug is not native. Load
	// current capabilities even for a cold resume or an already open chat.
	models, err := fetchGatewayCatalog()
	if err != nil || account != currentIdentity() {
		return selection{}, fmt.Errorf("Tokenplan catalog is unavailable or invalid")
	}
	for _, entry := range models {
		if entry.Slug == slug {
			chosen, err := entry.resolveEffort(requested, explicit)
			if err != nil {
				return selection{}, err
			}
			return selection{account: account, model: slug, effort: chosen}, nil
		}
	}
	return selection{}, fmt.Errorf("model unavailable in Tokenplan catalog")
}

func (p *effortPolicy) applyEffort(line []byte, msg rpcMessage, prior selection) ([]byte, selection, error) {
	var args effortArgs
	if json.Unmarshal(msg.Params, &args) != nil {
		return nil, selection{}, fmt.Errorf("invalid model or effort")
	}
	next, err := p.selectModel(args, prior)
	if err != nil {
		return nil, next, err
	}
	params, err := fieldObject(msg.Params)
	if err != nil {
		return nil, next, err
	}
	if msg.Method != "turn/start" {
		cfg, err := fieldObject(params["config"])
		if err != nil {
			return nil, next, err
		}
		cfg["model_reasoning_effort"], _ = json.Marshal(cmp.Or(next.effort, "none"))
		params["config"], _ = json.Marshal(cfg)
	} else {
		if err := next.applyTurn(params, args.CollaborationMode != nil); err != nil {
			return nil, next, err
		}
	}
	envelope, err := fieldObject(line)
	if err != nil {
		return nil, next, err
	}
	envelope["params"], _ = json.Marshal(params)
	data, err := json.Marshal(envelope)
	return append(data, '\n'), next, err
}

// In Codex Desktop the collaboration settings take precedence over effort.
// A null top-level effort alone would inherit the global preference. A
// mode with null reasoning_effort clears it on the wire.
func (s selection) applyTurn(params rawFields, hasMode bool) error {
	if s.effort != "" {
		params["effort"], _ = json.Marshal(s.effort)
		if !hasMode {
			return nil
		}
	} else {
		delete(params, "effort")
	}
	mode, err := fieldObject(params["collaborationMode"])
	if err != nil {
		return err
	}
	settings, err := fieldObject(mode["settings"])
	if err != nil {
		return err
	}
	if !hasMode {
		mode["mode"] = json.RawMessage(`"default"`)
	}
	settings["model"], _ = json.Marshal(s.model)
	settings["reasoning_effort"] = params["effort"] // nil RawMessage serializes to null.
	mode["settings"], _ = json.Marshal(settings)
	params["collaborationMode"], _ = json.Marshal(mode)
	return nil
}
