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

	"github.com/layerflow/terminal/internal/checkpoints"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/link"
	"github.com/layerflow/terminal/internal/session"
	"github.com/layerflow/terminal/internal/storage"
	"github.com/layerflow/terminal/internal/tools"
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
	db, err := storage.Open(&storage.Options{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { storage.Close() })
	srv := httptest.NewServer(f)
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
