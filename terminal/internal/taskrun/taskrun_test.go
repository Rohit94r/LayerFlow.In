package taskrun

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/storage"
	"github.com/layerflow/terminal/internal/tools"
)

// fakeTasks is a minimal task API: it enforces idempotency keys, the device
// and the status version like the real one.
type fakeTasks struct {
	mu      sync.Mutex
	down    bool // drop connections
	status  string
	version int
	device  string
	keys    map[string]bool
	events  []cloud.TaskEventRequest
	auth    []string
}

func newFakeTasks() *fakeTasks {
	return &fakeTasks{status: "accepted", version: 2, device: "dev-1", keys: map[string]bool{}}
}

func (f *fakeTasks) task() map[string]any {
	return map[string]any{"id": "task_1", "status": f.status, "version": f.version}
}

func (f *fakeTasks) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down {
		conn, _, _ := w.(http.Hijacker).Hijack()
		conn.Close()
		return
	}
	f.auth = append(f.auth, r.Header.Get("Authorization")+"|"+r.Header.Get("x-lf-device"))
	writeErr := func(status int, code string) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": code, "message": code}})
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/api/tasks/task_1":
		_ = json.NewEncoder(w).Encode(map[string]any{"task": f.task(), "events": []any{}})
	case r.Method == http.MethodPost && r.URL.Path == "/api/tasks/task_1/events":
		var req cloud.TaskEventRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.DeviceID != f.device {
			writeErr(403, "wrong_device")
			return
		}
		if f.keys[req.IdempotencyKey] {
			_ = json.NewEncoder(w).Encode(map[string]any{"event": map[string]any{}, "task": f.task(), "duplicate": true})
			return
		}
		if cloud.TaskClosed(f.status) {
			writeErr(409, "task_closed")
			return
		}
		if req.Status != "" {
			if req.ExpectedVersion != f.version {
				writeErr(409, "version_conflict")
				return
			}
			f.status = req.Status
			f.version++
		}
		f.keys[req.IdempotencyKey] = true
		f.events = append(f.events, req)
		w.WriteHeader(201)
		_ = json.NewEncoder(w).Encode(map[string]any{"event": map[string]any{}, "task": f.task(), "duplicate": false})
	default:
		http.NotFound(w, r)
	}
}

func setup(t *testing.T) (*fakeTasks, *Sender) {
	t.Helper()
	db, err := storage.Open(&storage.Options{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { storage.Close() })
	f := newFakeTasks()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	s := NewSender(cloud.NewClient(srv.URL, "lf_live_x"), NewSpool(db), "dev-1")
	s.SetVersion("task_1", 2)
	return f, s
}

func pending(t *testing.T, s *Sender) int {
	t.Helper()
	n, err := s.Spool.Count(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestReporterPushSequence(t *testing.T) {
	f, s := setup(t)
	rep := NewReporter(s, "task_1", "run-1", "sess-1")
	h := rep.Handlers()

	rep.Start("started")
	h.OnStatus(agent.StatusAwaitingApproval)
	h.OnStatus(agent.StatusRunning)
	h.OnTurn(cloud.Message{}, cloud.Usage{PromptTokens: 10, CompletionTokens: 5, CostMicro: 700})
	h.OnToolResult(cloud.ToolCall{}, tools.CallResult{Change: &tools.FileChange{Path: "a.go", Before: "x\ny\n", After: "x\nz\nw\n"}})
	h.OnToolResult(cloud.ToolCall{}, tools.CallResult{Change: &tools.FileChange{Path: "new.go", After: "1\n2\n"}})
	h.OnVerify(agent.VerifyEvent{Command: "go test ./...", Run: agent.TestRun{Passed: true, Output: "ok"}})
	rep.Finish(agent.Outcome{Status: agent.StatusCompleted, Verified: true, TestCommand: "go test ./...", Detail: "tests pass"}, nil)

	type step struct{ typ, status string }
	var got []step
	keys := map[string]bool{}
	for _, e := range f.events {
		got = append(got, step{e.Type, e.Status})
		if keys[e.IdempotencyKey] || !strings.HasPrefix(e.IdempotencyKey, "task_1:run-1:") || len(e.IdempotencyKey) < 8 {
			t.Errorf("bad idempotency key %q", e.IdempotencyKey)
		}
		keys[e.IdempotencyKey] = true
		if e.Actor != "device" || e.DeviceID != "dev-1" {
			t.Errorf("actor/device = %q/%q", e.Actor, e.DeviceID)
		}
	}
	want := []step{
		{"status", "in_progress"}, {"status", "awaiting_approval"}, {"status", "in_progress"},
		{"file_changed", ""}, {"file_changed", ""}, {"test_result", ""}, {"status", "completed"},
	}
	if len(got) != len(want) {
		t.Fatalf("events = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("event %d = %v, want %v", i, got[i], want[i])
		}
	}
	last := f.events[len(f.events)-1]
	if last.Data == nil || last.Data.DiffStats == nil || last.Data.DiffStats.Files != 2 || last.Data.DiffStats.Additions != 4 || last.Data.DiffStats.Deletions != 1 {
		t.Errorf("final diffStats = %+v", last.Data)
	}
	if last.Data.Tokens == nil || last.Data.Tokens.Input != 10 || last.Data.CostMicro == nil || *last.Data.CostMicro != 700 {
		t.Errorf("final tokens/cost = %+v", last.Data)
	}
	if f.status != "completed" || pending(t, s) != 0 {
		t.Errorf("status = %s, pending = %d", f.status, pending(t, s))
	}
	if f.auth[0] != "Bearer lf_live_x|dev-1" {
		t.Errorf("auth = %q", f.auth[0])
	}
}

func TestFinalStatusMapping(t *testing.T) {
	for in, want := range map[agent.Status]string{
		agent.StatusCompleted: "completed", agent.StatusFailed: "failed",
		agent.StatusBlocked: "blocked", agent.StatusCancelled: "cancelled",
	} {
		if got := FinalStatus(in); got != want {
			t.Errorf("FinalStatus(%s) = %s, want %s", in, got, want)
		}
	}
}

// A replay of the same key is harmless: the server answers duplicate and
// stores nothing twice.
func TestReplayedEventIsDuplicate(t *testing.T) {
	f, s := setup(t)
	ctx := context.Background()
	req := cloud.TaskEventRequest{IdempotencyKey: "task_1:run-1:1", Type: "progress", Summary: "hi"}
	for i := 0; i < 2; i++ {
		if err := s.Spool.Add(ctx, "task_1", req); err != nil {
			t.Fatal(err)
		}
		res := s.Flush(ctx)
		if res.Err != nil || res.Sent != 1 {
			t.Fatalf("flush %d = %+v", i, res)
		}
		if i == 1 && res.Duplicate != 1 {
			t.Errorf("replay was not reported as duplicate: %+v", res)
		}
	}
	if len(f.events) != 1 {
		t.Errorf("server stored %d events, want 1", len(f.events))
	}
}

// Offline: events are spooled, then sent in order (the status change with
// the version fetched at that time) once the server is back.
func TestOfflineSpoolThenFlush(t *testing.T) {
	f, s := setup(t)
	f.down = true
	rep := NewReporter(s, "task_1", "run-2", "sess-1")
	h := rep.Handlers()
	rep.Start("started")
	h.OnToolResult(cloud.ToolCall{}, tools.CallResult{Change: &tools.FileChange{Path: "a.go", After: "1\n"}})
	rep.Finish(agent.Outcome{Status: agent.StatusFailed, Detail: "tests failing"}, nil)

	if got := pending(t, s); got != 3 || !s.Offline() {
		t.Fatalf("pending = %d offline = %v, want 3 spooled events", got, s.Offline())
	}
	if len(f.events) != 0 {
		t.Fatal("events reached a down server")
	}

	f.mu.Lock()
	f.down = false
	f.version = 5 // the task moved on while we were away
	f.mu.Unlock()
	s2 := NewSender(s.Client, s.Spool, "dev-1") // a later run: no cached version
	res := s2.Flush(context.Background())
	if res.Err != nil || res.Sent != 3 {
		t.Fatalf("flush = %+v", res)
	}
	var types []string
	for _, e := range f.events {
		types = append(types, e.Type+":"+e.Status)
	}
	if strings.Join(types, ",") != "status:in_progress,file_changed:,status:failed" {
		t.Errorf("order = %v", types)
	}
	if f.status != "failed" || pending(t, s) != 0 {
		t.Errorf("status = %s pending = %d", f.status, pending(t, s))
	}
}

// Events the server will never take are dropped, not retried forever; a
// finished task also tells the reporter to stop.
func TestClosedTaskDropsEventsAndSignals(t *testing.T) {
	f, s := setup(t)
	f.status = "cancelled"
	rep := NewReporter(s, "task_1", "run-3", "")
	closed := make(chan struct{}, 1)
	rep.OnClosed = func() { closed <- struct{}{} }
	rep.Start("started")
	<-closed
	if pending(t, s) != 0 || !s.Closed("task_1") {
		t.Errorf("pending = %d closed = %v", pending(t, s), s.Closed("task_1"))
	}
}

func TestLineDiff(t *testing.T) {
	for _, c := range []struct {
		before, after string
		add, del      int
	}{
		{"", "a\nb\n", 2, 0},
		{"a\nb\n", "a\nb\n", 0, 0},
		{"a\nb\nc\n", "a\nX\nc\n", 1, 1},
		{"a\nb\n", "", 0, 2},
		{"a\nb\nc\nd\n", "b\nd\ne\n", 1, 2},
	} {
		if a, d := LineDiff(c.before, c.after); a != c.add || d != c.del {
			t.Errorf("LineDiff(%q,%q) = +%d -%d, want +%d -%d", c.before, c.after, a, d, c.add, c.del)
		}
	}
}
