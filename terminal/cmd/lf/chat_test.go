package main

import (
	"bytes"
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

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/checkpoints"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/link"
	"github.com/layerflow/terminal/internal/session"
	"github.com/layerflow/terminal/internal/storage"
	"github.com/layerflow/terminal/internal/tools"
	"github.com/layerflow/terminal/internal/ui/backend"
)

// fakeLayerFlow serves scripted chat turns and records sync pushes.
type fakeLayerFlow struct {
	t      *testing.T
	mu     sync.Mutex
	turns  [][]string
	chats  int
	pushed []map[string]any
}

func (f *fakeLayerFlow) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch r.URL.Path {
	case "/v1/chat/completions":
		if f.chats >= len(f.turns) {
			f.t.Errorf("unexpected chat request #%d", f.chats+1)
			http.Error(w, "no more turns", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		for _, c := range f.turns[f.chats] {
			fmt.Fprintf(w, "data: %s\n\n", c)
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
		f.chats++
	case "/api/v1/sync/push":
		var body struct {
			Ops []map[string]any `json:"ops"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		var ids []string
		for _, op := range body.Ops {
			f.pushed = append(f.pushed, op)
			ids = append(ids, fmt.Sprintf("%q", op["op_id"]))
		}
		fmt.Fprintf(w, `{"accepted":[%s],"rejected":[],"server_watermark":1}`, strings.Join(ids, ","))
	default:
		http.NotFound(w, r)
	}
}

func chunk(delta map[string]any) string {
	b, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": delta}}})
	return string(b)
}

func callChunk(id, name, args string) string {
	return chunk(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": id, "type": "function",
		"function": map[string]any{"name": name, "arguments": args}}}})
}

func testEnv(t *testing.T, f *fakeLayerFlow) *agentEnv {
	t.Helper()
	return testEnvHandler(t, f)
}

func testEnvHandler(t *testing.T, h http.Handler) *agentEnv {
	t.Helper()
	db, err := storage.Open(&storage.Options{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { storage.Close() })
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return &agentEnv{
		cfg:     &config.Config{},
		db:      db,
		store:   session.NewSQLStore(db),
		client:  cloud.NewClient(srv.URL, "lf_live_test"),
		metered: true,
		baseURL: srv.URL,
		key:     "lf_live_test",
		root:    t.TempDir(),
		link:    &link.Link{ProjectID: "proj_1", Name: "Demo"},
		model:   "test-model",
	}
}

// lf chat -n: no prompt, no --yes → the command is refused, the model is told,
// and the exchange is saved and synced to the linked project.
func TestHeadlessNonInteractiveRefusesCommands(t *testing.T) {
	f := &fakeLayerFlow{t: t, turns: [][]string{
		{callChunk("c1", "run_command", `{"command":"echo hi > marker.txt"}`)},
		{chunk(map[string]any{"content": "I could not run it."})},
	}}
	env := testEnv(t, f)
	var out, info bytes.Buffer

	err := runHeadless(context.Background(), env, &tools.Approver{}, headlessRun{sessionID: "", query: "make a marker"}, &out, &info)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(env.root, "marker.txt")); err == nil {
		t.Fatal("a non-interactive run executed a command without --yes")
	}
	if !strings.Contains(out.String(), "I could not run it.") || !strings.Contains(info.String(), "denied") {
		t.Errorf("out = %q, info = %q", out.String(), info.String())
	}

	// Synced: the session and the user/assistant messages, tagged with the project.
	entities := map[string]int{}
	for _, op := range f.pushed {
		entities[op["entity"].(string)]++
		if p := op["payload"].(map[string]any); p["project_id"] != "proj_1" {
			t.Errorf("op without project_id: %v", op)
		}
	}
	if entities["session"] != 1 || entities["message"] != 2 {
		t.Errorf("pushed = %v, want 1 session and 2 messages", entities)
	}
}

// The run status is stored on the session; lf sessions lists it; --continue
// picks the latest session of the project and the next message continues it.
func TestSessionsStatusAndContinue(t *testing.T) {
	f := &fakeLayerFlow{t: t, turns: [][]string{
		{chunk(map[string]any{"content": "First answer."})},
		{chunk(map[string]any{"content": "Second answer."})},
	}}
	env := testEnv(t, f)
	ctx := context.Background()
	var out, info bytes.Buffer
	if err := runHeadless(ctx, env, &tools.Approver{}, headlessRun{query: "first question"}, &out, &info); err != nil {
		t.Fatal(err)
	}
	latest, err := env.store.Latest(ctx, env.root)
	if err != nil || latest == nil || latest.Status != "completed" {
		t.Fatalf("latest = %+v, %v", latest, err)
	}

	var list bytes.Buffer
	if err := listSessions(ctx, env.store, env.root, 10, &list); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(list.String(), latest.ID) || !strings.Contains(list.String(), "completed") || !strings.Contains(list.String(), "first question") {
		t.Errorf("lf sessions = %q", list.String())
	}

	opts := chatOptions{continueLatest: true}
	if err := resolveContinue(ctx, env, &opts); err != nil || opts.sessionID != latest.ID {
		t.Fatalf("continue → %q, %v", opts.sessionID, err)
	}
	if err := runHeadless(ctx, env, &tools.Approver{}, headlessRun{sessionID: opts.sessionID, query: "second"}, &out, &info); err != nil {
		t.Fatal(err)
	}
	hist, _ := backend.History(ctx, env.store, latest.ID)
	if len(hist) != 4 || hist[0].Content != "first question" {
		t.Errorf("continued history = %+v", hist)
	}

	empty := testEnv(t, f)
	if err := resolveContinue(ctx, empty, &chatOptions{continueLatest: true}); err == nil {
		t.Error("--continue with no sessions should fail")
	}
}

// lf chat --yes runs the tests after changes; still-failing tests end the
// command with a failed status and an error (non-zero exit).
func TestHeadlessVerifyReportsFailedStatus(t *testing.T) {
	f := &fakeLayerFlow{t: t, turns: [][]string{
		{callChunk("c1", "write_file", `{"path":"a.go","content":"1"}`)},
		{chunk(map[string]any{"content": "Done."})},
		{chunk(map[string]any{"content": "I cannot fix it."})},
	}}
	env := testEnv(t, f)
	var out, info bytes.Buffer
	run := headlessRun{query: "write a.go", verify: &agent.Verifier{Command: "go test ./...",
		Run: func(context.Context, string) agent.TestRun { return agent.TestRun{Output: "FAIL"} }}}
	err := runHeadless(context.Background(), env, &tools.Approver{AutoYes: true}, run, &out, &info)
	if err == nil || !strings.Contains(err.Error(), "failed") {
		t.Fatalf("err = %v, want a failed run", err)
	}
	if !strings.Contains(info.String(), "tests failed: go test ./...") || !strings.Contains(info.String(), "[status: failed") {
		t.Errorf("info = %q", info.String())
	}
}

// A continued session past 70% of the context window is compacted before the
// run; lf compact compacts on demand.
func TestHeadlessCompactsLongSessions(t *testing.T) {
	f := &fakeLayerFlow{t: t, turns: [][]string{
		{chunk(map[string]any{"content": "## Goal\nA CLI."})},
		{chunk(map[string]any{"content": "Next."})},
		{chunk(map[string]any{"content": "## Goal\nA CLI, again."})},
	}}
	env := testEnv(t, f)
	env.contextWindow = 1000
	ctx := context.Background()
	sess := &session.Session{Title: "long", ProjectPath: env.root}
	if err := env.store.Create(ctx, sess); err != nil {
		t.Fatal(err)
	}
	for i, m := range []*session.Message{
		{Role: "user", Content: "Write a CLI in main.go"},
		{Role: "assistant", Content: strings.Repeat("words ", 700)},
	} {
		m.SessionID, m.CreatedAt = sess.ID, int64(1000+i)
		if err := env.store.AddMessage(ctx, m); err != nil {
			t.Fatal(err)
		}
	}

	var out, info bytes.Buffer
	if err := runHeadless(ctx, env, &tools.Approver{}, headlessRun{sessionID: sess.ID, query: "continue"}, &out, &info); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(info.String(), "compacting") || !strings.Contains(out.String(), "Next.") {
		t.Errorf("out = %q, info = %q", out.String(), info.String())
	}
	hist, err := backend.History(ctx, env.store, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(hist) != 3 || !strings.Contains(hist[0].Content, "Write a CLI in main.go") || hist[1].Content != "continue" {
		t.Fatalf("history = %+v", hist)
	}

	var report bytes.Buffer
	if err := runCompact(ctx, env, sess.ID, &report); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(report.String(), "A CLI, again.") || !strings.Contains(report.String(), "Write a CLI in main.go") {
		t.Errorf("lf compact output = %q", report.String())
	}
}

// lf chat writes a file, lf undo (after confirming) reverts it and says that
// shell-command changes are not tracked; declining changes nothing.
func TestUndoAfterHeadlessRun(t *testing.T) {
	f := &fakeLayerFlow{t: t, turns: [][]string{
		{callChunk("c1", "write_file", `{"path":"out.txt","content":"hi\n"}`)},
		{chunk(map[string]any{"content": "Wrote it."})},
	}}
	env := testEnv(t, f)
	var out, info bytes.Buffer
	if err := runHeadless(context.Background(), env, &tools.Approver{AutoYes: true}, headlessRun{query: "write out.txt"}, &out, &info); err != nil {
		t.Fatal(err)
	}
	cps := checkpoints.New(env.db)
	no := func() bool { return false }
	var report bytes.Buffer
	if err := runUndo(context.Background(), env.store, cps, undoRequest{root: env.root, confirm: no}, &report); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(env.root, "out.txt")); err != nil {
		t.Fatal("declined undo removed the file")
	}
	if !strings.Contains(report.String(), "removed   out.txt") || !strings.Contains(report.String(), "Nothing changed") {
		t.Errorf("preview = %q", report.String())
	}

	report.Reset()
	if err := runUndo(context.Background(), env.store, cps, undoRequest{root: env.root}, &report); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(env.root, "out.txt")); !os.IsNotExist(err) {
		t.Error("undo did not remove the file the agent created")
	}
	if !strings.Contains(report.String(), "1 file reverted") || !strings.Contains(report.String(), "run_command") {
		t.Errorf("report = %q", report.String())
	}
}

// --yes approves writes without asking, and a continued session sends the
// earlier exchange (including tool results) back to the model.
func TestHeadlessYesApprovesAndContinuesSession(t *testing.T) {
	f := &fakeLayerFlow{t: t, turns: [][]string{
		{callChunk("c1", "write_file", `{"path":"out.txt","content":"hi\n"}`)},
		{chunk(map[string]any{"content": "Wrote it."})},
		{chunk(map[string]any{"content": "Still there."})},
	}}
	env := testEnv(t, f)
	var out, info bytes.Buffer

	if err := runHeadless(context.Background(), env, &tools.Approver{AutoYes: true}, headlessRun{sessionID: "", query: "write out.txt"}, &out, &info); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(filepath.Join(env.root, "out.txt")); err != nil || string(data) != "hi\n" {
		t.Fatalf("out.txt = %q, %v", data, err)
	}

	sessions, err := env.store.List(context.Background(), env.root, 10)
	if err != nil || len(sessions) != 1 {
		t.Fatalf("sessions = %v, %v", sessions, err)
	}
	if err := runHeadless(context.Background(), env, &tools.Approver{}, headlessRun{sessionID: sessions[0].ID, query: "still there?"}, &out, &info); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "Still there.") {
		t.Errorf("out = %q", out.String())
	}
}
