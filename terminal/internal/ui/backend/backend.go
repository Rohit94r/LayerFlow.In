// Package backend connects the ported opencode UI layer to LayerFlow: SQLite
// sessions, the shared coding-agent loop (internal/agent) and the approval
// dialog.
package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/checkpoints"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/session"
	lfsync "github.com/layerflow/terminal/internal/sync"
	"github.com/layerflow/terminal/internal/tools"

	uiagent "github.com/layerflow/terminal/internal/ui/agent"
	uiapp "github.com/layerflow/terminal/internal/ui/app"
	uiconfig "github.com/layerflow/terminal/internal/ui/config"
	uihist "github.com/layerflow/terminal/internal/ui/history"
	uilsp "github.com/layerflow/terminal/internal/ui/lsp"
	uimsg "github.com/layerflow/terminal/internal/ui/message"
	uimodels "github.com/layerflow/terminal/internal/ui/models"
	"github.com/layerflow/terminal/internal/ui/permission"
	uipub "github.com/layerflow/terminal/internal/ui/pubsub"
	uisess "github.com/layerflow/terminal/internal/ui/session"
	uitools "github.com/layerflow/terminal/internal/ui/tools"
)

// newSessionTitle is the placeholder title the chat page gives new sessions;
// the first prompt replaces it.
const newSessionTitle = "New Session"

// deltaFlushInterval coalesces streamed text so a fast model does not
// re-render (and re-save) the message on every token.
const deltaFlushInterval = 50 * time.Millisecond

// State is what the TUI needs from the CLI's bootstrap.
type State struct {
	Client       *cloud.Client // the gateway; nil makes every run fail with a login hint
	Sessions     *session.SQLStore
	Project      string // project root; every tool is confined to it
	Model        string
	Models       []string // gateway models available to this workspace
	ProjectID    string   // linked LayerFlow project ("" when unlinked)
	ProjectName  string
	SystemPrompt string
	JobID        string
	Policy       tools.PolicyMap
	// Mode is the starting mode (Build unless lf --plan).
	Mode tools.Mode
	// Checkpoints records file writes for undo (nil: no checkpoints).
	Checkpoints *checkpoints.Store
	// ContextWindow is the model's context window in tokens (0: the
	// default). Above agent.CompactThreshold of it, a run first compacts.
	ContextWindow int
	// TestCommand verifies Build-mode runs that changed files ("": off);
	// TestMaxAttempts bounds the repairs (0: agent.DefaultMaxAttempts).
	TestCommand     string
	TestMaxAttempts int
	// InitialSession opens this session at start (lf resume).
	InitialSession string
	// TestRunner replaces running TestCommand through the approval path
	// (tests only).
	TestRunner func(ctx context.Context, command string) agent.TestRun
	// Audit records every executed tool call (nil: off).
	Audit agent.Auditor
	// Recorder journals sessions and messages for cloud sync (nil: off).
	Recorder *lfsync.Recorder
	// AfterTurn runs after each finished run, e.g. to push the journal.
	AfterTurn func(ctx context.Context)

	// InitialPrompt, when set, is sent as the first message of a new session
	// as soon as the TUI opens (lf task accept).
	InitialPrompt string
	// Observer's callbacks run in addition to the TUI's own for every run
	// (status, tool results, test runs, turns), e.g. to report a task.
	Observer agent.Handlers
	// OnRunStart and OnRunEnd bracket every run of a session.
	OnRunStart func(sessionID, runID string)
	OnRunEnd   func(sessionID, runID string, outcome agent.Outcome, err error)
}

// NewApp builds an *app.App wired to the LayerFlow backend. It makes no
// network calls.
func NewApp(st *State) *uiapp.App {
	model := st.Model
	if model == "" {
		model = cloud.DefaultModel
	}
	registerModels(model, st.Models)

	cfg := &uiconfig.Config{
		WorkingDir: st.Project,
		Agents: map[uiconfig.AgentName]uiconfig.Agent{
			uiconfig.AgentCoder: {Model: uimodels.ModelID(model)},
		},
		Providers: map[uimodels.ModelProvider]uiconfig.Provider{
			uimodels.ProviderLayerFlow: {},
		},
		JobID:       st.JobID,
		ProjectName: st.ProjectName,
		Mode:        st.Mode.String(),

		InitialSessionID: st.InitialSession,
		InitialPrompt:    st.InitialPrompt,
	}
	uiconfig.Set(cfg)

	sessA := &sessionAdapter{store: st.Sessions, project: st.Project, broker: uipub.NewBroker[uisess.Session]()}
	msgA := &messageAdapter{store: st.Sessions, broker: uipub.NewBroker[uimsg.Message]()}
	perms := permission.NewPermissionService()

	svc := &agentService{
		st:          st,
		cfg:         cfg,
		broker:      uipub.NewBroker[uiagent.AgentEvent](),
		sessions:    sessA,
		messages:    msgA,
		history:     newHistoryAdapter(),
		permissions: perms,
	}
	svc.approver = &tools.Approver{Policy: st.Policy, Prompt: svc.askUser}
	svc.mode.Store(int32(st.Mode))

	return &uiapp.App{
		Sessions:    sessA,
		Messages:    msgA,
		History:     svc.history,
		Permissions: perms,
		CoderAgent:  svc,
		LSPClients:  map[string]*uilsp.Client{},
	}
}

// registerModels fills ui/models.SupportedModels so the model dialog and
// KnownModel lookups know every gateway model.
func registerModels(current string, ids []string) {
	registered := map[uimodels.ModelID]uimodels.Model{}
	for _, id := range append([]string{current}, ids...) {
		mid := uimodels.ModelID(id)
		registered[mid] = uimodels.Model{
			ID:                  mid,
			Name:                prettifyModelID(mid),
			Provider:            uimodels.ProviderLayerFlow,
			APIModel:            id,
			ContextWindow:       agent.DefaultContextWindow,
			DefaultMaxTokens:    4096,
			SupportsAttachments: true,
		}
	}
	uimodels.RegisterModels(registered)
}

func prettifyModelID(id uimodels.ModelID) string {
	words := strings.Fields(strings.ReplaceAll(strings.ReplaceAll(string(id), "-", " "), "_", " "))
	for i, w := range words {
		words[i] = strings.ToUpper(w[:1]) + w[1:]
	}
	return strings.Join(words, " ")
}

// ─── session adapter ───────────────────────────────────────────────────────────

type sessionAdapter struct {
	store   *session.SQLStore
	project string
	broker  *uipub.Broker[uisess.Session]
}

func (a *sessionAdapter) Subscribe(ctx context.Context) <-chan uipub.Event[uisess.Session] {
	return a.broker.Subscribe(ctx)
}

func (a *sessionAdapter) Create(ctx context.Context, title string) (uisess.Session, error) {
	lf := &session.Session{Title: title, ProjectPath: a.project}
	if err := a.store.Create(ctx, lf); err != nil {
		return uisess.Session{}, err
	}
	out := toUISession(lf)
	a.broker.Publish(uipub.CreatedEvent, out)
	return out, nil
}

func (a *sessionAdapter) CreateTitleSession(ctx context.Context, parentSessionID string) (uisess.Session, error) {
	return a.createChild(ctx, "title-"+parentSessionID, parentSessionID, "Generate a title")
}

func (a *sessionAdapter) CreateTaskSession(ctx context.Context, toolCallID, parentSessionID, title string) (uisess.Session, error) {
	return a.createChild(ctx, toolCallID, parentSessionID, title)
}

func (a *sessionAdapter) createChild(ctx context.Context, id, parentID, title string) (uisess.Session, error) {
	lf := &session.Session{ID: id, Title: title, ProjectPath: a.project}
	if p, err := a.store.Get(ctx, parentID); err == nil && p != nil {
		lf.ParentID = &parentID
	}
	if err := a.store.Create(ctx, lf); err != nil {
		return uisess.Session{}, err
	}
	out := toUISession(lf)
	a.broker.Publish(uipub.CreatedEvent, out)
	return out, nil
}

func (a *sessionAdapter) Get(ctx context.Context, id string) (uisess.Session, error) {
	lf, err := a.store.Get(ctx, id)
	if err != nil {
		return uisess.Session{}, err
	}
	return toUISession(lf), nil
}

func (a *sessionAdapter) List(ctx context.Context) ([]uisess.Session, error) {
	lfSess, err := a.store.List(ctx, a.project, 1000)
	if err != nil {
		return nil, err
	}
	out := make([]uisess.Session, len(lfSess))
	for i := range lfSess {
		out[i] = toUISession(&lfSess[i])
	}
	return out, nil
}

// Save stores the UI-editable fields (title, usage) and keeps the rest.
func (a *sessionAdapter) Save(ctx context.Context, s uisess.Session) (uisess.Session, error) {
	return a.update(ctx, s.ID, func(lf *session.Session) {
		lf.Title = s.Title
		lf.InputTokens = int(s.PromptTokens)
		lf.OutputTokens = int(s.CompletionTokens)
		lf.CostMicro = int64(s.Cost * 1e6)
	})
}

func (a *sessionAdapter) update(ctx context.Context, id string, change func(*session.Session)) (uisess.Session, error) {
	lf, err := a.store.Get(ctx, id)
	if err != nil {
		return uisess.Session{}, err
	}
	change(lf)
	if err := a.store.Update(ctx, lf); err != nil {
		return uisess.Session{}, err
	}
	out := toUISession(lf)
	a.broker.Publish(uipub.UpdatedEvent, out)
	return out, nil
}

// addUsage adds one model turn's tokens and spend to the session.
func (a *sessionAdapter) addUsage(ctx context.Context, id string, u cloud.Usage) {
	if _, err := a.update(ctx, id, func(lf *session.Session) {
		lf.InputTokens += u.PromptTokens
		lf.OutputTokens += u.CompletionTokens
		lf.CostMicro += u.CostMicro
	}); err != nil {
		slog.Warn("update session usage", "session", id, "err", err)
	}
}

// setStatus records a run status on the session and tells the UI.
func (a *sessionAdapter) setStatus(id string, status agent.Status) {
	ctx := context.Background()
	if err := a.store.SetStatus(ctx, id, string(status)); err != nil {
		slog.Warn("set session status", "session", id, "err", err)
		return
	}
	if lf, err := a.store.Get(ctx, id); err == nil {
		a.broker.Publish(uipub.UpdatedEvent, toUISession(lf))
	}
}

// titleFromPrompt names a new session after its first prompt.
func (a *sessionAdapter) titleFromPrompt(ctx context.Context, id, prompt string) {
	_, _ = a.update(ctx, id, func(lf *session.Session) {
		if lf.Title == newSessionTitle || lf.Title == "" {
			lf.Title = shortTitle(prompt)
		}
	})
}

func shortTitle(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 60 {
		return strings.TrimSpace(string(r[:59])) + "…"
	}
	return s
}

func (a *sessionAdapter) Delete(ctx context.Context, id string) error {
	return a.store.Delete(ctx, id)
}

func toUISession(s *session.Session) uisess.Session {
	var parentID string
	if s.ParentID != nil {
		parentID = *s.ParentID
	}
	return uisess.Session{
		ID:               s.ID,
		ParentSessionID:  parentID,
		Title:            s.Title,
		PromptTokens:     int64(s.InputTokens),
		CompletionTokens: int64(s.OutputTokens),
		Cost:             float64(s.CostMicro) / 1e6,
		CreatedAt:        s.CreatedAt,
		UpdatedAt:        s.UpdatedAt,
		Status:           s.Status,
	}
}

// ─── message adapter ──────────────────────────────────────────────────────────

type messageAdapter struct {
	store  *session.SQLStore
	broker *uipub.Broker[uimsg.Message]
}

func (a *messageAdapter) Subscribe(ctx context.Context) <-chan uipub.Event[uimsg.Message] {
	return a.broker.Subscribe(ctx)
}

func toCloudCalls(parts []uimsg.ContentPart) []cloud.ToolCall {
	var tc []cloud.ToolCall
	for _, p := range parts {
		if t, ok := p.(uimsg.ToolCall); ok {
			call := cloud.ToolCall{ID: t.ID, Type: "function"}
			call.Function.Name = t.Name
			call.Function.Arguments = t.Input
			tc = append(tc, call)
		}
	}
	return tc
}

func (a *messageAdapter) Create(ctx context.Context, sessionID string, params uimsg.CreateMessageParams) (uimsg.Message, error) {
	parts := params.Parts
	if params.Role != uimsg.Assistant {
		parts = append(parts, uimsg.Finish{Reason: uimsg.FinishReasonEndTurn, Time: time.Now().UnixMilli()})
	}
	partsJSON, err := uimsg.MarshallParts(parts)
	if err != nil {
		return uimsg.Message{}, err
	}
	lf := &session.Message{
		ID:        newID(),
		SessionID: sessionID,
		Role:      string(params.Role),
		Content:   string(partsJSON),
		Model:     string(params.Model),
		ToolCalls: toCloudCalls(parts),
	}
	if err := a.store.AddMessage(ctx, lf); err != nil {
		return uimsg.Message{}, err
	}
	out := toUIMessage(lf)
	a.broker.Publish(uipub.CreatedEvent, out)
	return out, nil
}

func (a *messageAdapter) Update(ctx context.Context, msg uimsg.Message) error {
	partsJSON, err := uimsg.MarshallParts(msg.Parts)
	if err != nil {
		return err
	}
	lf := &session.Message{ID: msg.ID, Content: string(partsJSON)}
	if err := a.store.UpdateMessage(ctx, lf); err != nil {
		return err
	}
	a.broker.Publish(uipub.UpdatedEvent, msg)
	return nil
}

// Get is not needed by the screens this backend serves; the store has no
// lookup by message id alone.
func (a *messageAdapter) Get(ctx context.Context, id string) (uimsg.Message, error) {
	return uimsg.Message{}, fmt.Errorf("message not found: %s", id)
}

func (a *messageAdapter) List(ctx context.Context, sessionID string) ([]uimsg.Message, error) {
	lfMsgs, err := a.store.GetMessages(ctx, sessionID, 0)
	if err != nil {
		return nil, err
	}
	out := make([]uimsg.Message, len(lfMsgs))
	for i := range lfMsgs {
		out[i] = toUIMessage(&lfMsgs[i])
	}
	return out, nil
}

func (a *messageAdapter) Delete(ctx context.Context, id string) error {
	return nil // not needed for core flow
}

func (a *messageAdapter) DeleteSessionMessages(ctx context.Context, sessionID string) error {
	_, err := a.store.HideMessages(ctx, sessionID, time.Now().UnixMilli())
	return err
}

// toUIMessage reads a stored message: the TUI stores its parts as JSON;
// `lf chat` stores plain text plus tool-call columns.
func toUIMessage(m *session.Message) uimsg.Message {
	role := uimsg.MessageRole(m.Role)
	var parts []uimsg.ContentPart
	// An assistant/tool message created before its first part is stored as
	// "[]": it has no parts yet, it is not the text "[]".
	if m.Content == "[]" && (role == uimsg.Assistant || role == uimsg.Tool) && len(m.ToolCalls) == 0 {
		parts = []uimsg.ContentPart{}
	}
	if len(m.Content) > 2 && (m.Content[0] == '[' || m.Content[0] == '{') && json.Valid([]byte(m.Content)) {
		if parsed, err := uimsg.UnmarshallParts([]byte(m.Content)); err == nil && len(parsed) > 0 {
			parts = parsed
		}
	}
	if parts == nil && m.Kind == session.KindSummary {
		parts = []uimsg.ContentPart{uimsg.TextContent{Text: "**Session compacted.** Earlier messages stay here for you, but the agent now continues from this summary:\n\n" + m.Content}}
	}
	if parts == nil {
		if role == uimsg.Tool && m.ToolCallID != "" {
			parts = []uimsg.ContentPart{uimsg.ToolResult{ToolCallID: m.ToolCallID, Content: m.Content}}
		} else {
			parts = []uimsg.ContentPart{uimsg.TextContent{Text: m.Content}}
		}
		for _, tc := range m.ToolCalls {
			parts = append(parts, uimsg.ToolCall{ID: tc.ID, Name: tc.Function.Name, Input: tc.Function.Arguments, Type: tc.Type, Finished: true})
		}
	}
	var updatedAt int64
	if m.EditedAt != nil {
		updatedAt = *m.EditedAt
	}
	return uimsg.Message{
		ID:        m.ID,
		SessionID: m.SessionID,
		Role:      role,
		Parts:     parts,
		Model:     uimodels.ModelID(m.Model),
		CreatedAt: m.CreatedAt,
		UpdatedAt: updatedAt,
	}
}

var idCounter atomic.Int64

func newID() string {
	return strconv.FormatInt(time.Now().UnixNano(), 36) + "-" + strconv.FormatInt(idCounter.Add(1), 16)
}

// History rebuilds a stored session as model messages (without a system
// prompt). Tool calls left without a result by an interrupted run are
// dropped so the transcript stays valid for the next request.
func History(ctx context.Context, store *session.SQLStore, sessionID string) ([]cloud.Message, error) {
	rows, err := store.GetMessages(ctx, sessionID, 0)
	if err != nil {
		return nil, err
	}
	// The model's history restarts at the latest compaction summary.
	start := 0
	for i := range rows {
		if rows[i].Kind == session.KindSummary {
			start = i
		}
	}
	var out []cloud.Message
	for i := start; i < len(rows); i++ {
		switch rows[i].Kind {
		case session.KindSummary:
			out = append(out, cloud.Message{Role: "user", Content: agent.SummaryPreamble + rows[i].Content})
			continue
		case session.KindNotice:
			continue // shown to the user only
		}
		m := toUIMessage(&rows[i])
		switch m.Role {
		case uimsg.User:
			out = append(out, cloud.Message{Role: "user", Content: m.Content().String()})
		case uimsg.Assistant:
			out = append(out, cloud.Message{Role: "assistant", Content: m.Content().String(), ToolCalls: toCloudCalls(m.Parts)})
		case uimsg.Tool:
			for _, r := range m.ToolResults() {
				out = append(out, cloud.Message{Role: "tool", Content: r.Content, ToolCallID: r.ToolCallID})
			}
		}
	}
	return validTranscript(out), nil
}

// validTranscript keeps only answered tool calls, only tool results whose
// call is kept, and drops empty assistant turns.
func validTranscript(msgs []cloud.Message) []cloud.Message {
	answered := map[string]bool{}
	for _, m := range msgs {
		if m.Role == "tool" {
			answered[m.ToolCallID] = true
		}
	}
	called := map[string]bool{}
	var out []cloud.Message
	for _, m := range msgs {
		switch m.Role {
		case "assistant":
			var kept []cloud.ToolCall
			for _, tc := range m.ToolCalls {
				if answered[tc.ID] && !called[tc.ID] {
					kept = append(kept, tc)
					called[tc.ID] = true
				}
			}
			m.ToolCalls = kept
			if m.Content == "" && len(kept) == 0 {
				continue
			}
		case "tool":
			if !called[m.ToolCallID] {
				continue
			}
			delete(called, m.ToolCallID) // one result per call
		}
		out = append(out, m)
	}
	return out
}

// ─── history adapter ──────────────────────────────────────────────────────────

// historyAdapter keeps file versions in memory for the sidebar: the first
// version of a path is its content before the agent's first write in the
// session, later versions follow each write (see recordChange).
type historyAdapter struct {
	mu     sync.Mutex
	files  map[string][]uihist.File // sessionID → []File
	seq    int64                    // orders versions created in the same millisecond
	broker *uipub.Broker[uihist.File]
}

func newHistoryAdapter() *historyAdapter {
	return &historyAdapter{files: map[string][]uihist.File{}, broker: uipub.NewBroker[uihist.File]()}
}

func (a *historyAdapter) Subscribe(ctx context.Context) <-chan uipub.Event[uihist.File] {
	return a.broker.Subscribe(ctx)
}

// recordChange adds a version for a file the agent wrote: the content before
// the write becomes the initial version the first time the path is seen.
func (a *historyAdapter) recordChange(ctx context.Context, sessionID string, c tools.FileChange) {
	if _, err := a.GetByPathAndSession(ctx, c.Path, sessionID); err != nil {
		_, _ = a.Create(ctx, sessionID, c.Path, c.Before)
	}
	_, _ = a.CreateVersion(ctx, sessionID, c.Path, c.After)
}

func (a *historyAdapter) Create(ctx context.Context, sessionID, path, content string) (uihist.File, error) {
	return a.createVersion(sessionID, path, content, uihist.InitialVersion)
}

func (a *historyAdapter) CreateVersion(ctx context.Context, sessionID, path, content string) (uihist.File, error) {
	return a.createVersion(sessionID, path, content, "")
}

func (a *historyAdapter) createVersion(sessionID, path, content, version string) (uihist.File, error) {
	a.mu.Lock()
	// CreatedAt must order versions even within one millisecond:
	// ListLatestSessionFiles picks the newest by it.
	now := time.Now().UnixMilli()
	if now <= a.seq {
		now = a.seq + 1
	}
	a.seq = now
	if version == "" {
		version = fmt.Sprintf("v%d", now)
	}
	file := uihist.File{
		ID:        newID(),
		SessionID: sessionID,
		Path:      path,
		Content:   content,
		Version:   version,
		CreatedAt: now,
	}
	a.files[sessionID] = append(a.files[sessionID], file)
	a.mu.Unlock()
	if a.broker != nil {
		a.broker.Publish(uipub.CreatedEvent, file)
	}
	return file, nil
}

func (a *historyAdapter) Get(_ context.Context, id string) (uihist.File, error) {
	return uihist.File{}, fmt.Errorf("not found: %s", id)
}

func (a *historyAdapter) GetByPathAndSession(_ context.Context, path, sessionID string) (uihist.File, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	files := a.files[sessionID]
	for i := len(files) - 1; i >= 0; i-- { // latest version
		if files[i].Path == path {
			return files[i], nil
		}
	}
	return uihist.File{}, fmt.Errorf("not found")
}

func (a *historyAdapter) ListBySession(_ context.Context, sessionID string) ([]uihist.File, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]uihist.File(nil), a.files[sessionID]...), nil
}

func (a *historyAdapter) ListLatestSessionFiles(_ context.Context, sessionID string) ([]uihist.File, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	latest := make(map[string]uihist.File)
	for _, f := range a.files[sessionID] {
		if existing, ok := latest[f.Path]; !ok || f.CreatedAt > existing.CreatedAt {
			latest[f.Path] = f
		}
	}
	out := make([]uihist.File, 0, len(latest))
	for _, f := range latest {
		out = append(out, f)
	}
	return out, nil
}

func (a *historyAdapter) Update(_ context.Context, f uihist.File) (uihist.File, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	files := a.files[f.SessionID]
	for i := range files {
		if files[i].ID == f.ID {
			files[i] = f
			return f, nil
		}
	}
	return f, nil
}

func (a *historyAdapter) Delete(_ context.Context, id string) error {
	return nil
}

func (a *historyAdapter) DeleteSessionFiles(_ context.Context, sessionID string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.files, sessionID)
	return nil
}

// ─── agent service ────────────────────────────────────────────────────────────

// agentService runs the shared coding agent for the TUI and mirrors its
// progress into UI messages: streamed text, tool-call cards and results.
type agentService struct {
	st          *State
	cfg         *uiconfig.Config
	broker      *uipub.Broker[uiagent.AgentEvent]
	sessions    *sessionAdapter
	messages    *messageAdapter
	history     *historyAdapter // file versions behind the sidebar's modified-files list
	permissions permission.Service
	// approver keeps "allow for session" grants for the life of the TUI.
	approver *tools.Approver

	active sync.Map // sessionID → context.CancelFunc
	busy   atomic.Int32
	mode   atomic.Int32 // tools.Mode for the next run
}

func (a *agentService) modelID() string {
	id := string(a.cfg.Agents[uiconfig.AgentCoder].Model)
	if id == "" {
		id = cloud.DefaultModel
	}
	return id
}

func (a *agentService) Model() uimodels.Model {
	return uimodels.KnownModel(uimodels.ModelID(a.modelID()))
}

func (a *agentService) Update(name uiconfig.AgentName, modelID uimodels.ModelID) (uimodels.Model, error) {
	ag := a.cfg.Agents[name]
	ag.Model = modelID
	a.cfg.Agents[name] = ag
	return uimodels.KnownModel(modelID), nil
}

func (a *agentService) Mode() string { return tools.Mode(a.mode.Load()).String() }

func (a *agentService) SetMode(mode string) error {
	m, err := tools.ParseMode(mode)
	if err != nil {
		return err
	}
	a.mode.Store(int32(m))
	a.cfg.Mode = m.String()
	return nil
}

// Undo reverts the agent's file changes in a session; see checkpoints.Undo.
func (a *agentService) Undo(ctx context.Context, sessionID string, all bool) (string, error) {
	if a.st.Checkpoints == nil {
		return "", errors.New("undo is not available: no checkpoint store")
	}
	if a.IsSessionBusy(sessionID) {
		return "", errors.New("the agent is still working on this session; cancel it (esc) before undoing")
	}
	res, err := a.st.Checkpoints.Undo(ctx, sessionID, checkpoints.Options{All: all})
	if err != nil {
		return "", err
	}
	// Keep the sidebar's modified-files list in step with the files on disk.
	for _, r := range res.Reverted {
		path := filepath.FromSlash(r.Path)
		content := ""
		if b, err := os.ReadFile(filepath.Join(a.st.Project, path)); err == nil {
			content = string(b)
		}
		_, _ = a.history.CreateVersion(ctx, sessionID, path, content)
	}
	return res.Short(), nil
}

func (a *agentService) IsBusy() bool {
	return a.busy.Load() > 0
}

func (a *agentService) IsSessionBusy(sessionID string) bool {
	_, ok := a.active.Load(sessionID)
	return ok
}

func (a *agentService) Cancel(sessionID string) {
	if cancel, ok := a.active.Load(sessionID); ok {
		cancel.(context.CancelFunc)()
	}
}

func (a *agentService) Subscribe(ctx context.Context) <-chan uipub.Event[uiagent.AgentEvent] {
	return a.broker.Subscribe(ctx)
}

// Summarize compacts a session (/compact): the model writes a structured
// summary (goal, decisions, constraints, files, open questions, next steps),
// it is saved as a summary message, and later runs start from it.
func (a *agentService) Summarize(ctx context.Context, sessionID string) error {
	fail := func(err error) error {
		a.broker.Publish(uipub.UpdatedEvent, uiagent.AgentEvent{Type: uiagent.AgentEventTypeError, SessionID: sessionID, Error: err})
		return err
	}
	if a.st.Client == nil {
		return fail(errors.New("not logged in: run `lf login` or set LF_API_KEY"))
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	if _, busy := a.active.LoadOrStore(sessionID, context.CancelFunc(cancel)); busy {
		return fail(errors.New("the agent is still working on this session; wait or cancel (esc) before compacting"))
	}
	a.busy.Add(1)
	defer func() {
		a.active.Delete(sessionID)
		a.busy.Add(-1)
	}()

	history, err := History(runCtx, a.sessions.store, sessionID)
	if err != nil {
		return fail(err)
	}
	if _, err := a.compact(runCtx, sessionID, a.modelID(), history, 0); err != nil {
		return fail(err)
	}
	a.broker.Publish(uipub.UpdatedEvent, uiagent.AgentEvent{Type: uiagent.AgentEventTypeSummarize, SessionID: sessionID, Done: true, Progress: "Session compacted"})
	return nil
}

// compact summarizes history and stores the summary (created at createdAt,
// or now), showing it in the conversation.
func (a *agentService) compact(ctx context.Context, sessionID, model string, history []cloud.Message, createdAt int64) (*session.Message, error) {
	c := &agent.Compactor{Client: a.st.Client, Model: model, ProjectID: a.st.ProjectID, JobID: a.st.JobID}
	m, err := CompactHistory(ctx, a.sessions.store, c, sessionID, history, createdAt)
	if err != nil {
		return nil, err
	}
	a.messages.broker.Publish(uipub.CreatedEvent, toUIMessage(m))
	return m, nil
}

// CompactHistory summarizes history with c and saves the summary as a
// KindSummary message of the session. createdAt (0: now) places it in the
// session; it must sort after every message it replaces. Shared by the TUI
// and headless lf chat / lf compact.
func CompactHistory(ctx context.Context, store *session.SQLStore, c *agent.Compactor, sessionID string, history []cloud.Message, createdAt int64) (*session.Message, error) {
	summary, err := c.Summarize(ctx, history)
	if err != nil {
		return nil, err
	}
	m := &session.Message{
		SessionID: sessionID,
		Role:      "assistant",
		Kind:      session.KindSummary,
		Content:   summary,
		Model:     c.Model,
		CreatedAt: createdAt,
	}
	if err := store.AddMessage(context.Background(), m); err != nil {
		return nil, fmt.Errorf("save summary: %w", err)
	}
	return m, nil
}

// SummaryMessage is the model message that stands in for a stored summary.
func SummaryMessage(m *session.Message) cloud.Message {
	return cloud.Message{Role: "user", Content: agent.SummaryPreamble + m.Content}
}

// askUser shows the approval dialog: the diff for writes, the exact command
// line for commands.
func (a *agentService) askUser(ctx context.Context, req tools.ApprovalRequest) tools.Decision {
	opts := permission.CreatePermissionRequest{
		ToolName:    req.Tool,
		Description: req.Description,
		Path:        req.Path,
	}
	if req.Warning != "" {
		opts.Description = "WARNING — " + req.Warning + ". " + req.Description
	}
	if req.Risk == tools.RiskDestructive {
		opts.Description = "DESTRUCTIVE — " + opts.Description
	}
	switch {
	case req.Command != "":
		opts.Params = uitools.BashPermissionsParams{Command: req.Command}
	case req.Diff != "":
		opts.Params = uitools.EditPermissionsParams{FilePath: req.Path, Diff: req.Diff}
	}
	switch a.permissions.Ask(ctx, opts) {
	case permission.ActionAllowSession:
		return tools.AllowSession
	case permission.ActionAllow:
		return tools.AllowOnce
	}
	return tools.Deny
}

func (a *agentService) Run(ctx context.Context, sessionID, prompt string, attachments ...uimsg.Attachment) (<-chan uiagent.AgentEvent, error) {
	if a.IsSessionBusy(sessionID) {
		return nil, errors.New("the agent is still working on this session (esc cancels)")
	}
	history, err := History(ctx, a.sessions.store, sessionID)
	if err != nil {
		return nil, fmt.Errorf("load session: %w", err)
	}
	model := a.modelID()

	userParts := []uimsg.ContentPart{uimsg.TextContent{Text: prompt}}
	for _, att := range attachments {
		userParts = append(userParts, uimsg.BinaryContent{Path: att.FilePath, MIMEType: att.MimeType, Data: att.Content})
	}
	userMsg, err := a.messages.Create(ctx, sessionID, uimsg.CreateMessageParams{
		Role:  uimsg.User,
		Parts: userParts,
		Model: uimodels.ModelID(model),
	})
	if err != nil {
		return nil, fmt.Errorf("save message: %w", err)
	}
	a.sessions.titleFromPrompt(ctx, sessionID, prompt)
	a.record(func(r *lfsync.Recorder) error {
		return r.Message(context.Background(), userMsg.ID, sessionID, "user", prompt, "", userMsg.CreatedAt)
	})

	msgs := make([]cloud.Message, 0, len(history)+2)
	if a.st.SystemPrompt != "" {
		msgs = append(msgs, cloud.Message{Role: "system", Content: a.st.SystemPrompt})
	}
	msgs = append(msgs, history...)
	msgs = append(msgs, cloud.Message{Role: "user", Content: prompt})

	mode := tools.Mode(a.mode.Load())
	runCtx, cancel := context.WithCancel(context.Background())
	a.active.Store(sessionID, cancel)
	a.busy.Add(1)

	out := make(chan uiagent.AgentEvent, 1)
	go func() {
		defer close(out)
		if a.st.Client != nil && agent.NeedsCompaction(msgs, a.st.ContextWindow) {
			// Compact the history before the new message, then run from the
			// summary. The summary sorts just before the new user message.
			if sum, err := a.compact(runCtx, sessionID, model, history, userMsg.CreatedAt-1); err != nil {
				slog.Warn("auto-compact", "session", sessionID, "err", err)
			} else {
				var rebuilt []cloud.Message
				if a.st.SystemPrompt != "" {
					rebuilt = append(rebuilt, cloud.Message{Role: "system", Content: a.st.SystemPrompt})
				}
				msgs = append(rebuilt, SummaryMessage(sum), cloud.Message{Role: "user", Content: prompt})
				a.broker.Publish(uipub.UpdatedEvent, uiagent.AgentEvent{Type: uiagent.AgentEventTypeSummarize, SessionID: sessionID, Done: true, Progress: "Session compacted automatically"})
			}
		}
		final, _ := a.run(runCtx, sessionID, newID(), model, mode, msgs)
		cancel()
		a.active.Delete(sessionID)
		a.busy.Add(-1)

		ev := uiagent.AgentEvent{Type: uiagent.AgentEventTypeResponse, Message: final, Done: true}
		out <- ev
		a.broker.Publish(uipub.UpdatedEvent, ev)

		bg := context.Background()
		if s, err := a.sessions.store.Get(bg, sessionID); err == nil {
			a.record(func(r *lfsync.Recorder) error {
				return r.Session(bg, s.ID, s.Title, model, s.CreatedAt, s.UpdatedAt)
			})
		}
		if a.st.AfterTurn != nil {
			a.st.AfterTurn(bg)
		}
	}()
	return out, nil
}

// run drives one agent run and returns the last assistant message.
func (a *agentService) run(ctx context.Context, sessionID, runID, model string, mode tools.Mode, msgs []cloud.Message) (uimsg.Message, agent.Outcome) {
	// Persistence uses its own context: a cancel must not lose what happened.
	bg := context.Background()
	var cur, toolMsg *uimsg.Message
	var last uimsg.Message
	var lastFlush time.Time

	ensure := func() *uimsg.Message {
		if cur == nil {
			m, err := a.messages.Create(bg, sessionID, uimsg.CreateMessageParams{Role: uimsg.Assistant, Model: uimodels.ModelID(model)})
			if err != nil {
				slog.Error("save assistant message", "err", err)
			}
			cur = &m
		}
		return cur
	}
	flush := func() {
		if err := a.messages.Update(bg, *cur); err != nil {
			slog.Error("update assistant message", "err", err)
		}
		lastFlush = time.Now()
	}

	if a.st.Client == nil {
		m := ensure()
		m.Parts = append(m.Parts, uimsg.ErrorPart{Message: "Not logged in. Run `lf login` or set LF_API_KEY."})
		m.AddFinish(uimsg.FinishReasonError)
		flush()
		a.sessions.setStatus(sessionID, agent.StatusBlocked)
		return *m, agent.Outcome{Status: agent.StatusBlocked, Detail: "not logged in"}
	}

	ag := &agent.Agent{
		Client:    a.st.Client,
		Model:     model,
		Root:      a.st.Project,
		Approver:  a.approver,
		ProjectID: a.st.ProjectID,
		JobID:     a.st.JobID,
		Mode:      mode,
		Audit:     a.st.Audit,
		SessionID: sessionID,
	}
	if a.st.Checkpoints != nil {
		ag.Checkpoints = a.st.Checkpoints.Recorder(a.st.Project, sessionID, runID)
	}
	if mode == tools.ModeBuild && a.st.TestCommand != "" {
		ag.Verify = &agent.Verifier{Command: a.st.TestCommand, MaxAttempts: a.st.TestMaxAttempts, Run: a.st.TestRunner}
	}
	obs := a.st.Observer
	if a.st.OnRunStart != nil {
		a.st.OnRunStart(sessionID, runID)
	}
	_, outcome, err := ag.RunTask(ctx, msgs, agent.Handlers{
		OnStatus: func(s agent.Status) {
			a.sessions.setStatus(sessionID, s)
			if obs.OnStatus != nil {
				obs.OnStatus(s)
			}
		},
		OnVerify: func(ev agent.VerifyEvent) {
			if obs.OnVerify != nil {
				obs.OnVerify(ev)
			}
			cur, toolMsg = nil, nil
			if ev.Repair != "" {
				// The repair request is part of the conversation the model sees.
				if _, err := a.messages.Create(bg, sessionID, uimsg.CreateMessageParams{
					Role: uimsg.User, Parts: []uimsg.ContentPart{uimsg.TextContent{Text: ev.Repair}}, Model: uimodels.ModelID(model),
				}); err != nil {
					slog.Error("save repair message", "err", err)
				}
				return
			}
			switch {
			case ev.Run.Passed:
				a.notice(sessionID, fmt.Sprintf("Tests pass: `%s` (run %d).", ev.Command, ev.Attempt))
			case ev.Run.Blocked:
				a.notice(sessionID, fmt.Sprintf("Tests could not run: `%s` was not approved.", ev.Command))
			}
		},
		OnDelta: func(d string) {
			ensure().AppendContent(d)
			if time.Since(lastFlush) >= deltaFlushInterval {
				flush()
			}
		},
		OnToolCall: func(tc cloud.ToolCall) {
			ensure().AddToolCall(uimsg.ToolCall{ID: tc.ID, Name: tc.Function.Name, Input: tc.Function.Arguments, Type: "function"})
			flush()
		},
		OnTurn: func(reply cloud.Message, usage cloud.Usage) {
			if obs.OnTurn != nil {
				obs.OnTurn(reply, usage)
			}
			m := ensure()
			setText(m, reply.Content) // the final text is authoritative
			for _, tc := range reply.ToolCalls {
				m.AddToolCall(uimsg.ToolCall{ID: tc.ID, Name: tc.Function.Name, Input: tc.Function.Arguments, Type: "function", Finished: true})
			}
			reason := uimsg.FinishReasonEndTurn
			if len(reply.ToolCalls) > 0 {
				reason = uimsg.FinishReasonToolUse
			}
			m.AddFinish(reason)
			flush()
			a.sessions.addUsage(bg, sessionID, usage)
			if reply.Content != "" {
				id, created := m.ID, m.CreatedAt
				a.record(func(r *lfsync.Recorder) error {
					return r.Message(bg, id, sessionID, "assistant", reply.Content, model, created)
				})
			}
			last = *m
			cur, toolMsg = nil, nil
		},
		OnToolResult: func(call cloud.ToolCall, res tools.CallResult) {
			if obs.OnToolResult != nil {
				obs.OnToolResult(call, res)
			}
			if toolMsg == nil {
				m, err := a.messages.Create(bg, sessionID, uimsg.CreateMessageParams{Role: uimsg.Tool, Model: uimodels.ModelID(model)})
				if err != nil {
					slog.Error("save tool message", "err", err)
				}
				toolMsg = &m
			}
			if res.Change != nil {
				a.history.recordChange(bg, sessionID, *res.Change)
			}
			meta, _ := json.Marshal(map[string]any{"diff": res.Diff, "path": res.Path, "denied": res.Denied})
			toolMsg.AddToolResult(uimsg.ToolResult{
				ToolCallID: call.ID,
				Name:       call.Function.Name,
				Content:    res.Content,
				Metadata:   string(meta),
				IsError:    res.IsError,
			})
			if err := a.messages.Update(bg, *toolMsg); err != nil {
				slog.Error("update tool message", "err", err)
			}
		},
	})
	if a.st.OnRunEnd != nil {
		a.st.OnRunEnd(sessionID, runID, outcome, err)
	}
	if outcome.TestRuns > 0 || outcome.Status != agent.StatusCompleted {
		a.notice(sessionID, "Run "+outcome.String()+".")
	}
	if err == nil {
		return last, outcome
	}

	m := ensure()
	switch {
	case ctx.Err() != nil:
		m.AddFinish(uimsg.FinishReasonCanceled)
	case errors.Is(err, agent.ErrMaxSteps):
		m.Parts = append(m.Parts, uimsg.ErrorPart{Message: "Stopped after too many tool steps. Send a message to let the agent continue.", RawError: err.Error()})
		m.AddFinish(uimsg.FinishReasonError)
	default:
		slog.Error("agent run", "err", err)
		m.Parts = append(m.Parts, friendlyStreamError(err))
		m.AddFinish(uimsg.FinishReasonError)
	}
	flush()
	return *m, outcome
}

// notice stores a status line for the user (never sent to the model) and
// shows it in the conversation.
func (a *agentService) notice(sessionID, text string) {
	m := &session.Message{SessionID: sessionID, Role: "assistant", Kind: session.KindNotice, Content: text}
	if err := a.sessions.store.AddMessage(context.Background(), m); err != nil {
		slog.Warn("save notice", "err", err)
		return
	}
	a.messages.broker.Publish(uipub.CreatedEvent, toUIMessage(m))
}

// setText replaces the message's text with the final turn text.
func setText(m *uimsg.Message, text string) {
	for i, p := range m.Parts {
		if _, ok := p.(uimsg.TextContent); ok {
			m.Parts[i] = uimsg.TextContent{Text: text}
			return
		}
	}
	if text != "" {
		m.Parts = append([]uimsg.ContentPart{uimsg.TextContent{Text: text}}, m.Parts...)
	}
}

// record journals for sync when a recorder is configured. Never fatal.
func (a *agentService) record(f func(*lfsync.Recorder) error) {
	if a.st.Recorder == nil {
		return
	}
	if err := f(a.st.Recorder); err != nil {
		slog.Warn("sync journal", "err", err)
	}
}

// friendlyStreamError maps a stream failure to a user-facing, actionable
// message. The raw error is preserved for diagnostics.
func friendlyStreamError(err error) uimsg.ErrorPart {
	raw := err.Error()
	msg := "Unable to generate a response. Please try again."

	switch {
	case strings.Contains(raw, "invalid LayerFlow API key"):
		msg = "No valid API key for this workspace. Run `lf login` or set LF_API_KEY."
	case strings.Contains(raw, "no API key configured"):
		msg = "No API key configured for this workspace. Run `lf login` or set LF_API_KEY."
	case strings.Contains(raw, "provider_key_missing") || strings.Contains(raw, "key_missing"):
		msg = "A provider key for this model is not configured. Add the provider key or switch models."
	case strings.Contains(raw, "not configured"):
		msg = "A required model/provider is not fully configured. Check the LayerFlow dashboard or your config."
	}

	return uimsg.ErrorPart{Message: msg, RawError: raw}
}
