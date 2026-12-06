package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/checkpoints"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/session"
	"github.com/layerflow/terminal/internal/storage"
	uiagent "github.com/layerflow/terminal/internal/ui/agent"
	uiapp "github.com/layerflow/terminal/internal/ui/app"
	uimsg "github.com/layerflow/terminal/internal/ui/message"
	"github.com/layerflow/terminal/internal/ui/permission"
	uitools "github.com/layerflow/terminal/internal/ui/tools"
)

// gateway is a scripted OpenAI-compatible streaming endpoint: each request
// gets the next turn's SSE chunks.
type gateway struct {
	t        *testing.T
	mu       sync.Mutex
	turns    [][]string
	requests []map[string]any
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	g.mu.Lock()
	n := len(g.requests)
	g.requests = append(g.requests, body)
	g.mu.Unlock()
	if n >= len(g.turns) {
		g.t.Errorf("unexpected request #%d", n+1)
		http.Error(w, "no more turns", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	for _, c := range g.turns[n] {
		fmt.Fprintf(w, "data: %s\n\n", c)
	}
	fmt.Fprint(w, "data: [DONE]\n\n")
}

func toolCall(id, name, args string) string {
	b, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{
		"tool_calls": []any{map[string]any{"index": 0, "id": id, "type": "function",
			"function": map[string]any{"name": name, "arguments": args}}},
	}}}})
	return string(b)
}

func text(s string) string {
	b, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": s}}}})
	return string(b)
}

const usage = `{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"cost_micro":2500}}`

type testEnv struct {
	app     *uiapp.App
	store   *session.SQLStore
	root    string
	session string
	gw      *gateway
}

func newTestEnv(t *testing.T, turns ...[]string) *testEnv {
	t.Helper()
	db, err := storage.Open(&storage.Options{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("open storage: %v", err)
	}
	t.Cleanup(func() { storage.Close() })
	store := session.NewSQLStore(db)
	sess := &session.Session{Title: newSessionTitle, ProjectPath: "."}
	if err := store.Create(context.Background(), sess); err != nil {
		t.Fatal(err)
	}

	gw := &gateway{t: t, turns: turns}
	srv := httptest.NewServer(gw)
	t.Cleanup(srv.Close)

	root := t.TempDir()
	app := NewApp(&State{
		Client:       cloud.NewClient(srv.URL, "lf_live_test"),
		Sessions:     store,
		Project:      root,
		Model:        "test-model",
		ProjectID:    "proj_1",
		ProjectName:  "Demo",
		SystemPrompt: "SYSTEM PROMPT",
		Checkpoints:  checkpoints.New(db),
	})
	return &testEnv{app: app, store: store, root: root, session: sess.ID, gw: gw}
}

// answer replies to every approval request with action, recording them.
func (e *testEnv) answer(t *testing.T, action string) *[]permission.PermissionRequest {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	var mu sync.Mutex
	asked := &[]permission.PermissionRequest{}
	ch := e.app.Permissions.Subscribe(ctx)
	go func() {
		for ev := range ch {
			if ev.Type != "created" {
				continue
			}
			mu.Lock()
			*asked = append(*asked, ev.Payload)
			mu.Unlock()
			switch action {
			case permission.ActionAllow:
				e.app.Permissions.Grant(ev.Payload)
			case permission.ActionAllowSession:
				e.app.Permissions.GrantPersistant(ev.Payload)
			default:
				e.app.Permissions.Deny(ev.Payload)
			}
		}
	}()
	return asked
}

func (e *testEnv) run(t *testing.T, prompt string) uiagent.AgentEvent {
	t.Helper()
	ch, err := e.app.CoderAgent.Run(context.Background(), e.session, prompt)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	select {
	case ev := <-ch:
		return ev
	case <-time.After(10 * time.Second):
		t.Fatal("agent run did not finish")
	}
	return uiagent.AgentEvent{}
}

// The TUI path is the real agent: tools are sent, the write asks for approval
// with its diff, the result goes back to the model, and the conversation
// (including tool cards and results) is persisted.
func TestRunWritesFileAfterApproval(t *testing.T) {
	e := newTestEnv(t,
		[]string{text("Creating it."), toolCall("c1", "write_file", `{"path":"out.txt","content":"hi\n"}`), usage},
		[]string{text("Done."), usage},
	)
	asked := e.answer(t, permission.ActionAllow)

	ev := e.run(t, "create out.txt")
	if !ev.Done || ev.Message.Content().String() != "Done." {
		t.Fatalf("final event = %+v", ev)
	}
	if data, err := os.ReadFile(filepath.Join(e.root, "out.txt")); err != nil || string(data) != "hi\n" {
		t.Fatalf("out.txt = %q, %v", data, err)
	}

	if len(*asked) != 1 {
		t.Fatalf("asked %d times, want 1", len(*asked))
	}
	params, ok := (*asked)[0].Params.(uitools.EditPermissionsParams)
	if !ok || !strings.Contains(params.Diff, "+hi") || (*asked)[0].Path != "out.txt" {
		t.Errorf("approval request = %+v, want a diff for out.txt", (*asked)[0])
	}

	// Request 1 carries the system prompt, the prompt and the tools; request 2
	// carries the tool result.
	req1 := e.gw.requests[0]
	msgs := req1["messages"].([]any)
	if first := msgs[0].(map[string]any); first["role"] != "system" || first["content"] != "SYSTEM PROMPT" {
		t.Errorf("first message = %v", first)
	}
	if tools, _ := req1["tools"].([]any); len(tools) == 0 {
		t.Error("no tools sent to the model")
	}
	msgs2 := e.gw.requests[1]["messages"].([]any)
	last := msgs2[len(msgs2)-1].(map[string]any)
	if last["role"] != "tool" || last["tool_call_id"] != "c1" {
		t.Errorf("second request did not end with the tool result: %v", last)
	}

	// Stored conversation: user, assistant (finished tool card), tool result
	// with diff metadata, final answer.
	list, err := e.app.Messages.List(context.Background(), e.session)
	if err != nil {
		t.Fatal(err)
	}
	var roles []string
	for _, m := range list {
		roles = append(roles, string(m.Role))
	}
	if strings.Join(roles, ",") != "user,assistant,tool,assistant" {
		t.Fatalf("roles = %v", roles)
	}
	calls := list[1].ToolCalls()
	if len(calls) != 1 || !calls[0].Finished || calls[0].Name != "write_file" {
		t.Errorf("tool card = %+v", calls)
	}
	results := list[2].ToolResults()
	if len(results) != 1 || results[0].IsError || !strings.Contains(results[0].Metadata, "+hi") {
		t.Errorf("tool result = %+v", results)
	}

	// Session spend and title come from the run.
	sess, _ := e.app.Sessions.Get(context.Background(), e.session)
	if sess.Cost != 0.005 || sess.PromptTokens != 20 || sess.Title != "create out.txt" {
		t.Errorf("session = %+v", sess)
	}

	// The stored session rebuilds into a valid transcript for the next run.
	hist, err := History(context.Background(), e.store, e.session)
	if err != nil {
		t.Fatal(err)
	}
	if len(hist) != 4 || hist[1].ToolCalls[0].ID != "c1" || hist[2].ToolCallID != "c1" {
		t.Errorf("history = %+v", hist)
	}
}

func TestRunDeniedCommandDoesNotRun(t *testing.T) {
	e := newTestEnv(t,
		[]string{toolCall("c1", "run_command", `{"command":"echo hi > marker.txt"}`), usage},
		[]string{text("OK, I will not."), usage},
	)
	asked := e.answer(t, permission.ActionDeny)

	e.run(t, "run it")
	if _, err := os.Stat(filepath.Join(e.root, "marker.txt")); err == nil {
		t.Fatal("denied command ran")
	}
	if len(*asked) != 1 {
		t.Fatalf("asked %d times, want 1", len(*asked))
	}
	if p, ok := (*asked)[0].Params.(uitools.BashPermissionsParams); !ok || p.Command != "echo hi > marker.txt" {
		t.Errorf("approval request = %+v, want the exact command", (*asked)[0])
	}
	list, _ := e.app.Messages.List(context.Background(), e.session)
	res := list[2].ToolResults()
	if len(res) != 1 || !res[0].IsError || !strings.Contains(res[0].Metadata, `"denied":true`) {
		t.Errorf("tool result = %+v", res)
	}
}

func TestReadsInsideRootDoNotAsk(t *testing.T) {
	e := newTestEnv(t,
		[]string{toolCall("c1", "read_file", `{"path":"a.txt"}`), usage},
		[]string{text("It says alpha."), usage},
	)
	if err := os.WriteFile(filepath.Join(e.root, "a.txt"), []byte("alpha\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asked := e.answer(t, permission.ActionDeny)
	e.run(t, "read a.txt")
	if len(*asked) != 0 {
		t.Errorf("a read inside the root asked for approval: %+v", *asked)
	}
	last := e.gw.requests[1]["messages"].([]any)
	if c := last[len(last)-1].(map[string]any)["content"]; !strings.Contains(fmt.Sprint(c), "alpha") {
		t.Errorf("tool result = %v", c)
	}
}

// SetMode("plan") makes the next run read-only: only read tools are sent and
// a write is refused without asking; "build" restores the full tool set.
func TestPlanModeAppliesToNextRun(t *testing.T) {
	e := newTestEnv(t,
		[]string{toolCall("c1", "write_file", `{"path":"x.txt","content":"x"}`), usage},
		[]string{text("Plan: …"), usage},
		[]string{text("ok"), usage},
	)
	asked := e.answer(t, permission.ActionAllow)
	svc := e.app.CoderAgent
	if svc.Mode() != "build" {
		t.Fatalf("default mode = %q", svc.Mode())
	}
	if err := svc.SetMode("plan"); err != nil {
		t.Fatal(err)
	}
	e.run(t, "plan x")
	if _, err := os.Stat(filepath.Join(e.root, "x.txt")); !os.IsNotExist(err) {
		t.Fatal("plan mode wrote a file")
	}
	if len(*asked) != 0 {
		t.Errorf("plan mode asked %d time(s)", len(*asked))
	}
	toolNames := func(req map[string]any) string {
		var names []string
		for _, raw := range req["tools"].([]any) {
			names = append(names, raw.(map[string]any)["function"].(map[string]any)["name"].(string))
		}
		return strings.Join(names, ",")
	}
	if got := toolNames(e.gw.requests[0]); strings.Contains(got, "write_file") || strings.Contains(got, "run_command") {
		t.Errorf("plan run offered %s", got)
	}

	if err := svc.SetMode("build"); err != nil || svc.Mode() != "build" {
		t.Fatalf("SetMode(build): %v", err)
	}
	e.run(t, "now build")
	if got := toolNames(e.gw.requests[2]); !strings.Contains(got, "write_file") {
		t.Errorf("build run tools = %s", got)
	}
	if err := svc.SetMode("nonsense"); err == nil {
		t.Error("SetMode accepted an unknown mode")
	}
}

// /undo in the TUI reverts the last run's writes through the checkpoints
// saved during the run.
func TestUndoRevertsLastRun(t *testing.T) {
	e := newTestEnv(t,
		[]string{toolCall("c1", "edit_file", `{"path":"a.txt","edits":[{"old":"one","new":"two"}]}`), usage},
		[]string{text("Edited."), usage},
	)
	if err := os.WriteFile(filepath.Join(e.root, "a.txt"), []byte("one\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	e.answer(t, permission.ActionAllow)
	e.run(t, "edit a")
	if data, _ := os.ReadFile(filepath.Join(e.root, "a.txt")); string(data) != "two\n" {
		t.Fatalf("a.txt = %q", data)
	}
	summary, err := e.app.CoderAgent.Undo(context.Background(), e.session, false)
	if err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(filepath.Join(e.root, "a.txt")); string(data) != "one\n" {
		t.Errorf("a.txt after undo = %q", data)
	}
	if !strings.Contains(summary, "reverted a.txt") || !strings.Contains(summary, "run_command") {
		t.Errorf("summary = %q", summary)
	}
	if _, err := e.app.CoderAgent.Undo(context.Background(), e.session, false); err == nil {
		t.Error("a second undo found something to undo")
	}
}

// seedConversation stores a finished exchange that touched app.go.
func (e *testEnv) seedConversation(t *testing.T, goal string, padding int) {
	t.Helper()
	ctx := context.Background()
	tc := cloud.ToolCall{ID: "w1", Type: "function"}
	tc.Function.Name = "write_file"
	tc.Function.Arguments = `{"path":"app.go","content":"package app"}`
	for i, m := range []*session.Message{
		{Role: "user", Content: goal},
		{Role: "assistant", Content: "", ToolCalls: []cloud.ToolCall{tc}},
		{Role: "tool", Content: "wrote app.go", ToolCallID: "w1"},
		{Role: "assistant", Content: "Done. " + strings.Repeat("detail ", padding)},
	} {
		m.SessionID, m.CreatedAt = e.session, int64(1000+i)
		if err := e.store.AddMessage(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
}

// /compact: the summary is stored as a marked message, History restarts from
// it (keeping the goal and file paths), the next run sends only system +
// summary + the new prompt, and the user still sees the old messages.
func TestSummarizeReplacesHistory(t *testing.T) {
	e := newTestEnv(t,
		[]string{text("## Goal\nGreeter.\n## Next steps\nAdd tests."), usage},
		[]string{text("Continuing."), usage},
	)
	e.seedConversation(t, "Build a greeter in app.go", 0)
	ctx := context.Background()
	events := e.app.CoderAgent.Subscribe(ctx)

	if err := e.app.CoderAgent.Summarize(ctx, e.session); err != nil {
		t.Fatal(err)
	}
	select {
	case ev := <-events:
		if ev.Payload.Type != uiagent.AgentEventTypeSummarize || !ev.Payload.Done {
			t.Errorf("event = %+v", ev.Payload)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no summarize event")
	}
	if _, ok := e.gw.requests[0]["tools"]; ok {
		t.Error("compaction request offered tools")
	}

	hist, err := History(ctx, e.store, e.session)
	if err != nil {
		t.Fatal(err)
	}
	if len(hist) != 1 || hist[0].Role != "user" || !strings.HasPrefix(hist[0].Content, "Summary of the earlier part") {
		t.Fatalf("history after compaction = %+v", hist)
	}
	for _, want := range []string{"Build a greeter in app.go", "- app.go", "## Next steps"} {
		if !strings.Contains(hist[0].Content, want) {
			t.Errorf("summary lost %q: %s", want, hist[0].Content)
		}
	}

	e.run(t, "add a farewell too")
	msgs := e.gw.requests[1]["messages"].([]any)
	if len(msgs) != 3 {
		t.Fatalf("run after compaction sent %d messages, want system+summary+prompt", len(msgs))
	}
	if c := msgs[1].(map[string]any)["content"].(string); !strings.Contains(c, "Greeter.") {
		t.Errorf("second message = %q", c)
	}
	list, _ := e.app.Messages.List(ctx, e.session)
	if len(list) < 6 || !strings.Contains(list[4].Content().String(), "Session compacted") {
		t.Errorf("UI messages = %d (summary shown: %v)", len(list), len(list) > 4 && strings.Contains(list[4].Content().String(), "compacted"))
	}
}

// A run whose history passes 70% of the context window compacts first: the
// first request is the (tool-less) summary, the agent then runs from it, and
// the stored history keeps the new exchange after the summary.
func TestAutoCompactionAtThreshold(t *testing.T) {
	e := newTestEnv(t,
		[]string{text("## Goal\nGreeter."), usage},
		[]string{text("Here you go."), usage},
		[]string{text("Still here."), usage},
	)
	e.app.CoderAgent.(*agentService).st.ContextWindow = 1000 // ~2800 chars
	e.seedConversation(t, "Build a greeter in app.go", 500)  // ~3500 chars

	ev := e.run(t, "next step")
	if ev.Message.Content().String() != "Here you go." {
		t.Fatalf("final = %+v", ev.Message)
	}
	if _, ok := e.gw.requests[0]["tools"]; ok {
		t.Fatal("first request was not the compaction")
	}
	msgs := e.gw.requests[1]["messages"].([]any)
	if len(msgs) != 3 || !strings.Contains(msgs[1].(map[string]any)["content"].(string), "Build a greeter in app.go") {
		t.Fatalf("agent request after auto-compaction = %v", msgs)
	}
	if last := msgs[2].(map[string]any); last["role"] != "user" || last["content"] != "next step" {
		t.Errorf("last message = %v", last)
	}

	hist, _ := History(context.Background(), e.store, e.session)
	if len(hist) != 3 || hist[1].Content != "next step" || hist[2].Content != "Here you go." {
		t.Fatalf("history after auto-compaction = %+v", hist)
	}
	// Now well under the threshold: the next run does not compact again.
	e.run(t, "thanks")
	if _, ok := e.gw.requests[2]["tools"]; !ok {
		t.Error("compacted again below the threshold")
	}
}

// TUI verification: failing tests become a repair request in the
// conversation (and in the model's history); passing tests and the final
// status are notices the user sees but the model never gets.
func TestRunVerifiesAndRepairs(t *testing.T) {
	e := newTestEnv(t,
		[]string{toolCall("c1", "write_file", `{"path":"a.go","content":"1"}`), usage},
		[]string{text("Done."), usage},
		[]string{toolCall("c2", "write_file", `{"path":"a.go","content":"2"}`), usage},
		[]string{text("Fixed."), usage},
	)
	e.answer(t, permission.ActionAllowSession)
	runs := 0
	svc := e.app.CoderAgent.(*agentService)
	svc.st.TestCommand = "go test ./..."
	svc.st.TestRunner = func(context.Context, string) agent.TestRun {
		runs++
		return agent.TestRun{Passed: runs > 1, Output: "--- FAIL: TestA"}
	}
	ev := e.run(t, "write a")
	if ev.Message.Content().String() != "Fixed." || runs != 2 {
		t.Fatalf("final = %q, test runs = %d", ev.Message.Content().String(), runs)
	}
	rows, _ := e.store.GetMessages(context.Background(), e.session, 0)
	var notices []string
	repair := false
	for _, r := range rows {
		if r.Kind == session.KindNotice {
			notices = append(notices, r.Content)
		}
		if r.Role == "user" && strings.Contains(r.Content, "--- FAIL: TestA") {
			repair = true
		}
	}
	if !repair || len(notices) != 2 || !strings.Contains(notices[1], "completed — tests pass") {
		t.Errorf("repair stored = %v, notices = %q", repair, notices)
	}
	hist, _ := History(context.Background(), e.store, e.session)
	for _, m := range hist {
		if strings.Contains(m.Content, "Tests pass") {
			t.Error("a notice reached the model's history")
		}
	}
}

// The TUI run sets the session status (shown in the session picker).
func TestRunStoresSessionStatus(t *testing.T) {
	e := newTestEnv(t, []string{text("Hi."), usage})
	e.run(t, "hello")
	s, err := e.app.Sessions.Get(context.Background(), e.session)
	if err != nil || s.Status != "completed" {
		t.Errorf("session = %+v, %v", s, err)
	}
}

func TestRunWithoutClientExplainsLogin(t *testing.T) {
	e := newTestEnv(t)
	e.app.CoderAgent.(*agentService).st.Client = nil
	ev := e.run(t, "hello")
	errs := ev.Message.Errors()
	if len(errs) != 1 || !strings.Contains(errs[0].Message, "lf login") {
		t.Errorf("errors = %+v", errs)
	}
}

func TestHistoryDropsUnansweredToolCalls(t *testing.T) {
	e := newTestEnv(t)
	ctx := context.Background()
	call := cloud.ToolCall{ID: "orphan", Type: "function"}
	call.Function.Name = "read_file"
	// Rows as `lf chat` writes them, ending in an interrupted tool call.
	for i, m := range []*session.Message{
		{Role: "user", Content: "hi"},
		{Role: "assistant", Content: "", ToolCalls: []cloud.ToolCall{call}},
		{Role: "tool", Content: "stray", ToolCallID: "other"},
	} {
		m.SessionID, m.CreatedAt = e.session, int64(1000+i)
		if err := e.store.AddMessage(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	hist, err := History(ctx, e.store, e.session)
	if err != nil {
		t.Fatal(err)
	}
	if len(hist) != 1 || hist[0].Role != "user" {
		t.Errorf("history = %+v, want only the user message", hist)
	}
}

func TestToUIMessageDoesNotDuplicateToolCalls(t *testing.T) {
	parts := []uimsg.ContentPart{uimsg.ToolCall{ID: "c1", Name: "read_file", Finished: true}}
	raw, _ := uimsg.MarshallParts(parts)
	call := cloud.ToolCall{ID: "c1", Type: "function"}
	m := toUIMessage(&session.Message{Role: "assistant", Content: string(raw), ToolCalls: []cloud.ToolCall{call}})
	if n := len(m.ToolCalls()); n != 1 {
		t.Errorf("tool calls = %d, want 1", n)
	}
}

// A run cancelled before its first token leaves an assistant message stored as
// "[]" (no parts). It must render as nothing, not as the text "[]".
func TestToUIMessageEmptyPartsIsNotText(t *testing.T) {
	m := toUIMessage(&session.Message{Role: "assistant", Content: "[]"})
	if got := m.Content().String(); got != "" {
		t.Fatalf("assistant content = %q, want empty", got)
	}
	u := toUIMessage(&session.Message{Role: "user", Content: "[]"})
	if got := u.Content().String(); got != "[]" {
		t.Fatalf("a user who typed [] keeps it: got %q", got)
	}
}
