package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/tools"
)

// fakeGateway is an OpenAI-compatible streaming endpoint. Each request is
// answered by the next scripted turn; requests are recorded for assertions.
type fakeGateway struct {
	t        *testing.T
	mu       sync.Mutex
	turns    []func(w http.ResponseWriter)
	requests []map[string]any
	headers  []http.Header
}

func (g *fakeGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/v1/chat/completions" {
		http.NotFound(w, r)
		return
	}
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		g.t.Errorf("decode request: %v", err)
	}
	g.mu.Lock()
	n := len(g.requests)
	g.requests = append(g.requests, body)
	g.headers = append(g.headers, r.Header.Clone())
	g.mu.Unlock()
	if n >= len(g.turns) {
		g.t.Errorf("unexpected request #%d", n+1)
		http.Error(w, "no more turns", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	g.turns[n](w)
}

func sse(w http.ResponseWriter, chunks ...string) {
	for _, c := range chunks {
		fmt.Fprintf(w, "data: %s\n\n", c)
	}
	fmt.Fprint(w, "data: [DONE]\n\n")
}

func toolCallChunk(index int, id, name, args string) string {
	b, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{
		"tool_calls": []any{map[string]any{"index": index, "id": id, "type": "function",
			"function": map[string]any{"name": name, "arguments": args}}},
	}}}})
	return string(b)
}

func textChunk(text string) string {
	b, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": text}}}})
	return string(b)
}

const usageChunk = `{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"cost_micro":42}}`

type recordingUser struct {
	answer tools.Decision
	asked  []tools.ApprovalRequest
}

func (u *recordingUser) prompt(_ context.Context, req tools.ApprovalRequest) tools.Decision {
	u.asked = append(u.asked, req)
	return u.answer
}

// The full loop: tools are sent, two parallel streamed tool calls are kept
// apart, the read runs without asking, the write asks (with a diff), both
// results go back to the model, and the loop ends on the text answer.
func TestRunExecutesToolCallsAndFeedsResultsBack(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "notes.txt"), []byte("alpha\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gw := &fakeGateway{t: t}
	gw.turns = []func(http.ResponseWriter){
		func(w http.ResponseWriter) {
			sse(w,
				textChunk("Let me look."),
				toolCallChunk(0, "call_read", "read_file", ""),
				toolCallChunk(1, "call_write", "write_file", ""),
				toolCallChunk(0, "", "", `{"path":"notes.txt"}`),
				toolCallChunk(1, "", "", `{"path":"out.txt",`),
				toolCallChunk(1, "", "", `"content":"beta\n"}`),
				usageChunk,
			)
		},
		func(w http.ResponseWriter) { sse(w, textChunk("Done: "), textChunk("wrote out.txt."), usageChunk) },
	}
	srv := httptest.NewServer(gw)
	defer srv.Close()

	user := &recordingUser{answer: tools.AllowOnce}
	a := &Agent{
		Client:    cloud.NewClient(srv.URL, "lf_live_test"),
		Model:     "test-model",
		Root:      root,
		Approver:  &tools.Approver{Prompt: user.prompt},
		ProjectID: "proj_123",
	}

	var deltas strings.Builder
	var turns []cloud.Message
	var costs int64
	var results []tools.CallResult
	added, err := a.Run(context.Background(), []cloud.Message{
		{Role: "system", Content: "sys"},
		{Role: "user", Content: "copy notes"},
	}, Handlers{
		OnDelta:      func(d string) { deltas.WriteString(d) },
		OnTurn:       func(m cloud.Message, u cloud.Usage) { turns = append(turns, m); costs += u.CostMicro },
		OnToolResult: func(_ cloud.ToolCall, r tools.CallResult) { results = append(results, r) },
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	// Side effects.
	if data, err := os.ReadFile(filepath.Join(root, "out.txt")); err != nil || string(data) != "beta\n" {
		t.Fatalf("out.txt = %q, %v", data, err)
	}
	if len(user.asked) != 1 || user.asked[0].Tool != "write_file" || !strings.Contains(user.asked[0].Diff, "+beta") {
		t.Fatalf("approvals = %+v, want one write_file prompt with a diff", user.asked)
	}

	// Transcript shape: assistant(tool_calls), tool, tool, assistant(text).
	if len(added) != 4 {
		t.Fatalf("added %d messages: %+v", len(added), added)
	}
	if len(added[0].ToolCalls) != 2 || added[0].ToolCalls[0].Function.Name != "read_file" || added[0].ToolCalls[1].Function.Arguments != `{"path":"out.txt","content":"beta\n"}` {
		t.Fatalf("tool calls = %+v", added[0].ToolCalls)
	}
	if added[1].ToolCallID != "call_read" || !strings.Contains(added[1].Content, "alpha") {
		t.Errorf("read result = %+v", added[1])
	}
	if added[2].ToolCallID != "call_write" || added[2].Role != "tool" {
		t.Errorf("write result = %+v", added[2])
	}
	if added[3].Content != "Done: wrote out.txt." {
		t.Errorf("final = %q", added[3].Content)
	}
	if deltas.String() != "Let me look.Done: wrote out.txt." {
		t.Errorf("deltas = %q", deltas.String())
	}
	if len(turns) != 2 || costs != 84 {
		t.Errorf("turns=%d cost=%d, want 2 turns and 84 micro", len(turns), costs)
	}
	if len(results) != 2 || results[1].Diff == "" {
		t.Errorf("tool results = %+v", results)
	}

	// Requests: tools advertised, results fed back, attribution header set.
	if len(gw.requests) != 2 {
		t.Fatalf("requests = %d", len(gw.requests))
	}
	sent, _ := gw.requests[0]["tools"].([]any)
	if len(sent) == 0 {
		t.Fatal("no tools sent to the model")
	}
	names := map[string]bool{}
	for _, raw := range sent {
		fn, _ := raw.(map[string]any)["function"].(map[string]any)
		names[fn["name"].(string)] = true
	}
	for _, want := range []string{"read_file", "write_file", "edit_file", "run_command", "grep"} {
		if !names[want] {
			t.Errorf("tool %s not advertised (got %v)", want, names)
		}
	}
	second, _ := gw.requests[1]["messages"].([]any)
	var toolIDs []string
	for _, raw := range second {
		m := raw.(map[string]any)
		if m["role"] == "tool" {
			toolIDs = append(toolIDs, m["tool_call_id"].(string))
		}
	}
	if strings.Join(toolIDs, ",") != "call_read,call_write" {
		t.Errorf("tool results sent back = %v", toolIDs)
	}
	if got := gw.headers[0].Get("x-lf-project"); got != "proj_123" {
		t.Errorf("x-lf-project = %q", got)
	}
	if got := gw.headers[0].Get("Authorization"); got != "Bearer lf_live_test" {
		t.Errorf("Authorization = %q", got)
	}
}

func TestRunFeedsDenialBackToModel(t *testing.T) {
	root := t.TempDir()
	gw := &fakeGateway{t: t}
	gw.turns = []func(http.ResponseWriter){
		func(w http.ResponseWriter) {
			sse(w, toolCallChunk(0, "call_rm", "run_command", `{"command":"rm -rf build"}`))
		},
		func(w http.ResponseWriter) { sse(w, textChunk("OK, I will not run it.")) },
	}
	srv := httptest.NewServer(gw)
	defer srv.Close()

	user := &recordingUser{answer: tools.Deny}
	a := &Agent{Client: cloud.NewClient(srv.URL, "k"), Model: "m", Root: root, Approver: &tools.Approver{Prompt: user.prompt}}
	added, err := a.Run(context.Background(), []cloud.Message{{Role: "user", Content: "clean"}}, Handlers{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(user.asked) != 1 || user.asked[0].Command != "rm -rf build" {
		t.Fatalf("approval requests = %+v", user.asked)
	}
	if !strings.Contains(added[1].Content, "denied") {
		t.Errorf("denial not fed back: %q", added[1].Content)
	}
}

// Without a prompt (lf chat -n) commands are refused, not run.
func TestRunNonInteractiveRefusesCommands(t *testing.T) {
	root := t.TempDir()
	gw := &fakeGateway{t: t}
	gw.turns = []func(http.ResponseWriter){
		func(w http.ResponseWriter) {
			sse(w, toolCallChunk(0, "c1", "run_command", `{"command":"touch pwned"}`))
		},
		func(w http.ResponseWriter) { sse(w, textChunk("ok")) },
	}
	srv := httptest.NewServer(gw)
	defer srv.Close()

	a := &Agent{Client: cloud.NewClient(srv.URL, "k"), Model: "m", Root: root, Approver: &tools.Approver{Policy: tools.PolicyMap{"all": tools.PolicyAllow}}}
	if _, err := a.Run(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "pwned")); !os.IsNotExist(err) {
		t.Fatal("non-interactive run executed a command")
	}
}

func TestRunStopsAtMaxSteps(t *testing.T) {
	gw := &fakeGateway{t: t}
	loop := func(w http.ResponseWriter) { sse(w, toolCallChunk(0, "c", "list_dir", `{}`)) }
	gw.turns = []func(http.ResponseWriter){loop, loop, loop}
	srv := httptest.NewServer(gw)
	defer srv.Close()

	a := &Agent{Client: cloud.NewClient(srv.URL, "k"), Model: "m", Root: t.TempDir(), MaxSteps: 3}
	added, err := a.Run(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{})
	if !errors.Is(err, ErrMaxSteps) {
		t.Fatalf("err = %v, want ErrMaxSteps", err)
	}
	if len(added) != 6 || added[5].Role != "tool" {
		t.Errorf("transcript after max steps = %d messages", len(added))
	}
}

// sentToolNames lists the function names in one recorded request.
func sentToolNames(req map[string]any) map[string]bool {
	names := map[string]bool{}
	sent, _ := req["tools"].([]any)
	for _, raw := range sent {
		fn, _ := raw.(map[string]any)["function"].(map[string]any)
		names[fn["name"].(string)] = true
	}
	return names
}

// Plan mode: only read tools are offered, the system prompt asks for a plan,
// and a write the model tries anyway is refused without asking the user.
func TestPlanModeOffersReadToolsAndRefusesWrites(t *testing.T) {
	root := t.TempDir()
	gw := &fakeGateway{t: t}
	gw.turns = []func(http.ResponseWriter){
		func(w http.ResponseWriter) {
			sse(w, toolCallChunk(0, "c1", "write_file", `{"path":"x.txt","content":"x"}`))
		},
		func(w http.ResponseWriter) { sse(w, textChunk("1. Goal: …")) },
	}
	srv := httptest.NewServer(gw)
	defer srv.Close()

	user := &recordingUser{answer: tools.AllowSession}
	a := &Agent{Client: cloud.NewClient(srv.URL, "k"), Model: "m", Root: root,
		Approver: &tools.Approver{Prompt: user.prompt, AutoYes: true}, Mode: tools.ModePlan}
	msgs := []cloud.Message{{Role: "system", Content: "sys"}, {Role: "user", Content: "add x"}}
	added, err := a.Run(context.Background(), msgs, Handlers{})
	if err != nil {
		t.Fatal(err)
	}
	if len(user.asked) != 0 {
		t.Errorf("plan mode asked for approval: %+v", user.asked)
	}
	if _, err := os.Stat(filepath.Join(root, "x.txt")); !os.IsNotExist(err) {
		t.Fatal("plan mode wrote a file")
	}
	if !strings.Contains(added[1].Content, "Plan mode") {
		t.Errorf("refusal fed back = %q", added[1].Content)
	}
	names := sentToolNames(gw.requests[0])
	for _, banned := range []string{"write_file", "edit_file", "run_command", "git_push", "git_pull"} {
		if names[banned] {
			t.Errorf("plan mode offered %s", banned)
		}
	}
	if !names["read_file"] || !names["grep"] || !names["git_diff"] {
		t.Errorf("plan mode tools = %v", names)
	}
	sys := gw.requests[0]["messages"].([]any)[0].(map[string]any)["content"].(string)
	if !strings.HasPrefix(sys, "sys") || !strings.Contains(sys, "PLAN MODE") || !strings.Contains(sys, "Acceptance checks") {
		t.Errorf("plan system prompt = %q", sys)
	}
	if msgs[0].Content != "sys" {
		t.Error("Run modified the caller's messages")
	}
}

func TestBuildModeKeepsPromptAndTools(t *testing.T) {
	out := WithModePrompt([]cloud.Message{{Role: "system", Content: "sys"}}, tools.ModeBuild)
	if out[0].Content != "sys" {
		t.Errorf("build prompt = %q", out[0].Content)
	}
	if len(ToolsFor(tools.ModeBuild)) != len(Tools()) || len(ToolsFor(tools.ModePlan)) >= len(Tools()) {
		t.Error("tool filtering by mode is wrong")
	}
	if got := WithModePrompt([]cloud.Message{{Role: "user", Content: "hi"}}, tools.ModePlan); got[0].Role != "system" || len(got) != 2 {
		t.Errorf("plan prompt without a system message = %+v", got)
	}
}

func TestSystemPromptCarriesProjectContext(t *testing.T) {
	p := SystemPrompt(Env{Root: "/work/app", OS: "linux", Shell: "sh", ProjectName: "Demo", ContextText: "Brief: build a todo app"})
	for _, want := range []string{"/work/app", "Demo", "Brief: build a todo app", "sh"} {
		if !strings.Contains(p, want) {
			t.Errorf("system prompt missing %q", want)
		}
	}
	if strings.Contains(SystemPrompt(Env{Root: "/x"}), "Project context") {
		t.Error("empty context should not add a context section")
	}
}
