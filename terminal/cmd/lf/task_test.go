package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/taskrun"
	"github.com/layerflow/terminal/internal/tools"
	"github.com/layerflow/terminal/internal/ui/backend"
)

const testDevice = "dev-test"

// fakeTaskAPI serves the task API, the sync handshake and (via next) the
// model gateway. It enforces what the real server does: offered → accepted
// with a version check, one idempotency key per task, the accepting device.
type fakeTaskAPI struct {
	next http.Handler

	mu             sync.Mutex
	tasks          map[string]map[string]any
	events         map[string][]cloud.TaskEventRequest
	keys           map[string]bool
	enrolled       map[string]bool
	accepts        int
	jobRequests    []string
	eventsDown     bool // drop connections on the events endpoint
	notEnrolledErr bool // accept always answers device_not_enrolled
}

func (f *fakeTaskAPI) lock(fn func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	fn()
}

func (f *fakeTaskAPI) status(id string) (v any) {
	f.lock(func() { v = f.tasks[id]["status"] })
	return
}

func (f *fakeTaskAPI) eventsOf(id string) (v []cloud.TaskEventRequest) {
	f.lock(func() { v = append(v, f.events[id]...) })
	return
}

func (f *fakeTaskAPI) acceptCount() (n int) {
	f.lock(func() { n = f.accepts })
	return
}

func (f *fakeTaskAPI) jobReqs() (v []string) {
	f.lock(func() { v = append(v, f.jobRequests...) })
	return
}

func (f *fakeTaskAPI) isEnrolled(d string) (v bool) {
	f.lock(func() { v = f.enrolled[d] })
	return
}

func newFakeTaskAPI(next http.Handler) *fakeTaskAPI {
	return &fakeTaskAPI{next: next, tasks: map[string]map[string]any{}, events: map[string][]cloud.TaskEventRequest{},
		keys: map[string]bool{}, enrolled: map[string]bool{}}
}

func (f *fakeTaskAPI) addTask(id, title, status string, device any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tasks[id] = map[string]any{
		"id": id, "projectId": "proj_1", "title": title, "status": status, "version": 3, "deviceId": device,
		"requirements":    "Add a greeting endpoint.",
		"proposedFiles":   []any{map[string]any{"path": "a.go", "reason": "the handler"}},
		"acceptanceTests": []any{"`go test ./...`", "The endpoint answers 200"},
		"createdAt":       time.Now().Add(-3 * time.Hour).UTC().Format(time.RFC3339Nano),
	}
}

func (f *fakeTaskAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	writeErr := func(status int, code string) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": code, "message": code}})
	}
	p := r.URL.Path
	switch {
	case strings.HasPrefix(p, "/api/jobs"):
		f.jobRequests = append(f.jobRequests, r.Method+" "+p)
		http.NotFound(w, r)
	case p == "/api/v1/sync/handshake":
		var b struct {
			DeviceID string `json:"device_id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&b)
		f.enrolled[b.DeviceID] = true
		_, _ = w.Write([]byte(`{"server_watermark":0,"ops":[]}`))
	case p == "/api/tasks/offers":
		var out []any
		for _, t := range f.tasks {
			if t["status"] == "offered" {
				out = append(out, t)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"tasks": out})
	case p == "/api/tasks" && r.Method == http.MethodGet:
		var out []any
		for _, t := range f.tasks {
			if t["status"] != "offered" {
				out = append(out, t)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"tasks": out})
	case strings.HasPrefix(p, "/api/tasks/"):
		f.task(w, r, writeErr)
	default:
		f.mu.Unlock()
		defer f.mu.Lock()
		f.next.ServeHTTP(w, r)
	}
}

func (f *fakeTaskAPI) task(w http.ResponseWriter, r *http.Request, writeErr func(int, string)) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/tasks/"), "/")
	t, ok := f.tasks[parts[0]]
	if !ok {
		writeErr(404, "not_found")
		return
	}
	id := parts[0]
	version := func() int { return int(t["version"].(int)) }
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	switch {
	case len(parts) == 1:
		_ = json.NewEncoder(w).Encode(map[string]any{"task": t, "events": []any{}})
	case parts[1] == "accept":
		f.accepts++
		switch {
		case f.notEnrolledErr || !f.enrolled[body["deviceId"].(string)]:
			writeErr(403, "device_not_enrolled")
		case t["status"] != "offered":
			writeErr(409, "already_accepted")
		case int(body["expectedVersion"].(float64)) != version():
			writeErr(409, "version_conflict")
		default:
			t["status"], t["deviceId"], t["version"] = "accepted", body["deviceId"], version()+1
			_ = json.NewEncoder(w).Encode(map[string]any{"task": t})
		}
	case parts[1] == "cancel":
		if t["status"] == "completed" || t["status"] == "cancelled" {
			writeErr(409, "invalid_transition")
			return
		}
		t["status"], t["version"] = "cancelled", version()+1
		_ = json.NewEncoder(w).Encode(map[string]any{"task": t})
	case parts[1] == "events":
		if f.eventsDown {
			conn, _, _ := w.(http.Hijacker).Hijack()
			conn.Close()
			return
		}
		raw, _ := json.Marshal(body)
		var req cloud.TaskEventRequest
		_ = json.Unmarshal(raw, &req)
		key := id + "/" + req.IdempotencyKey
		if f.keys[key] {
			_ = json.NewEncoder(w).Encode(map[string]any{"event": map[string]any{}, "task": t, "duplicate": true})
			return
		}
		if t["status"] == "offered" {
			writeErr(409, "not_accepted")
			return
		}
		if req.Status != "" {
			if req.ExpectedVersion != version() {
				writeErr(409, "version_conflict")
				return
			}
			t["status"], t["version"] = req.Status, version()+1
		}
		f.keys[key] = true
		f.events[id] = append(f.events[id], req)
		w.WriteHeader(201)
		_ = json.NewEncoder(w).Encode(map[string]any{"event": map[string]any{}, "task": t, "duplicate": false})
	}
}

func taskTestEnv(t *testing.T, model *fakeLayerFlow) (*agentEnv, *taskEnv, *fakeTaskAPI) {
	t.Helper()
	api := newFakeTaskAPI(model)
	env := testEnvHandler(t, api)
	te := &taskEnv{cfg: env.cfg, client: env.client, db: env.db, deviceID: testDevice, link: env.link, root: env.root, baseURL: env.baseURL, key: env.key}
	return env, te, api
}

func TestTasksListsOffersAndMine(t *testing.T) {
	_, te, api := taskTestEnv(t, &fakeLayerFlow{t: t})
	api.addTask("task_offer", "Add greeting endpoint", "offered", nil)
	dev := testDevice
	api.addTask("task_mine", "Refactor the router", "in_progress", dev)
	other := "someone-else"
	api.addTask("task_other", "Not mine", "in_progress", other)

	var out bytes.Buffer
	if err := listTasks(context.Background(), te, &out, time.Now()); err != nil {
		t.Fatal(err)
	}
	s := out.String()
	for _, want := range []string{"ID", "STATUS", "AGE", "TITLE", "task_offer", "offered", "3h", "Add greeting endpoint", "task_mine", "in_progress", "Refactor the router"} {
		if !strings.Contains(s, want) {
			t.Errorf("list is missing %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, "task_other") {
		t.Errorf("another device's task is listed:\n%s", s)
	}
}

func TestTaskAcceptConfirmationAndConflicts(t *testing.T) {
	_, te, api := taskTestEnv(t, &fakeLayerFlow{t: t})
	api.addTask("t1", "Greeting", "offered", nil)
	ctx := context.Background()
	var out bytes.Buffer

	// Declining the prompt accepts nothing.
	if _, err := acceptTask(ctx, te, "t1", false, strings.NewReader("n\n"), &out); err == nil || !strings.Contains(err.Error(), "not accepted") {
		t.Fatalf("declined accept = %v", err)
	}
	if api.acceptCount() != 0 {
		t.Fatal("accept was called after the user said no")
	}
	if !strings.Contains(out.String(), "Add a greeting endpoint.") || !strings.Contains(out.String(), "a.go — the handler") || !strings.Contains(out.String(), "go test") {
		t.Errorf("the task was not shown before asking:\n%s", out.String())
	}

	// y accepts, sending the version it read; the device is enrolled first.
	got, err := acceptTask(ctx, te, "t1", false, strings.NewReader("y\n"), &out)
	if err != nil || got.Status != "accepted" || got.Version != 4 {
		t.Fatalf("accept = %+v, %v", got, err)
	}
	if !api.isEnrolled(testDevice) {
		t.Error("the device was not enrolled through the sync handshake")
	}

	// Another device accepting the same task: 409 already_accepted, clear text.
	other := *te
	other.deviceID = "dev-other"
	if _, err := acceptTask(ctx, &other, "t1", true, nil, &out); err == nil || !strings.Contains(err.Error(), "is accepted, not offered") {
		t.Errorf("accepting a taken task = %v", err)
	}
	// A stale read (the task changed between show and accept) → version_conflict.
	api.addTask("t2", "Stale", "offered", nil)
	stale := &cloud.Task{ID: "t2", Version: 1}
	if _, err := te.client.AcceptTask(ctx, stale.ID, testDevice, stale.Version); cloud.TaskErrorCode(err) != "version_conflict" || !strings.Contains(err.Error(), "changed since") {
		t.Errorf("stale accept = %v", err)
	}
	// Accepting an already accepted task through the API → already_accepted.
	if _, err := te.client.AcceptTask(ctx, "t1", testDevice, 4); cloud.TaskErrorCode(err) != "already_accepted" || !strings.Contains(err.Error(), "already accepted") {
		t.Errorf("second accept = %v", err)
	}
	// An unenrolled device is told what to do.
	api.addTask("t3", "Unenrolled", "offered", nil)
	api.lock(func() { api.notEnrolledErr = true })
	if _, err := acceptTask(ctx, te, "t3", true, nil, &out); err == nil || !strings.Contains(err.Error(), "not enrolled") {
		t.Errorf("unenrolled accept = %v", err)
	}
	// --yes skips the question.
	api.lock(func() { api.notEnrolledErr = false })
	if _, err := acceptTask(ctx, te, "t3", true, nil, &out); err != nil {
		t.Errorf("--yes accept = %v", err)
	}
}

// The accepted task runs in Build mode with a prompt built from the task;
// its events arrive in order and the task ends completed.
func TestTaskRunReportsEvents(t *testing.T) {
	model := &fakeLayerFlow{t: t, turns: [][]string{
		{callChunk("c1", "write_file", `{"path":"a.go","content":"package a\n"}`)},
		{chunk(map[string]any{"content": "Added the handler."})},
	}}
	env, te, api := taskTestEnv(t, model)
	api.addTask("t1", "Greeting", "offered", nil)
	ctx := context.Background()
	var out, info bytes.Buffer
	task, err := acceptTask(ctx, te, "t1", true, nil, &out)
	if err != nil {
		t.Fatal(err)
	}

	sender := te.sender()
	sender.SetVersion(task.ID, task.Version)
	rep := taskrun.NewReporter(sender, task.ID, uuid.New().String(), "")
	verify := taskVerifyCommand("", task, "detected-cmd")
	if verify != "go test ./..." {
		t.Fatalf("verify command = %q, want the task's own", verify)
	}
	var ran string
	err = runTaskHeadless(ctx, env, rep, task, verify, func(_ context.Context, c string) agent.TestRun {
		ran = c
		return agent.TestRun{Passed: true, Output: "ok"}
	}, &tools.Approver{AutoYes: true}, &out, &info)
	if err != nil {
		t.Fatalf("run: %v\n%s", err, info.String())
	}
	if ran != "go test ./..." {
		t.Errorf("verify ran %q", ran)
	}

	var seq []string
	keys := map[string]bool{}
	for _, e := range api.eventsOf("t1") {
		seq = append(seq, e.Type+":"+e.Status)
		if keys[e.IdempotencyKey] {
			t.Errorf("repeated idempotency key %s", e.IdempotencyKey)
		}
		keys[e.IdempotencyKey] = true
	}
	if got := strings.Join(seq, ","); got != "status:in_progress,file_changed:,test_result:,status:completed" {
		t.Errorf("events = %s", got)
	}
	if api.status("t1") != "completed" {
		t.Errorf("task status = %v", api.status("t1"))
	}
	final := api.eventsOf("t1")[3]
	if final.Data == nil || len(final.Data.FilesChanged) != 1 || final.Data.FilesChanged[0].Path != "a.go" ||
		final.Data.FilesChanged[0].Status != "added" || final.Data.FilesChanged[0].Additions != 1 || final.Data.SessionID == "" {
		t.Errorf("final data = %+v", final.Data)
	}

	// The agent's first message carries the task.
	latest, err := env.store.Latest(ctx, env.root)
	if err != nil || latest == nil || latest.Title != "Greeting" {
		t.Fatalf("session = %+v, %v", latest, err)
	}
	hist, _ := backend.History(ctx, env.store, latest.ID)
	for _, want := range []string{"Task: Greeting", "Add a greeting endpoint.", "a.go — the handler", "`go test ./...`", "The endpoint answers 200"} {
		if len(hist) == 0 || !strings.Contains(hist[0].Content, want) {
			t.Errorf("prompt is missing %q", want)
		}
	}
}

func TestTaskVerifyCommandChoice(t *testing.T) {
	task := &cloud.Task{AcceptanceTests: []string{"Users can log in", "run `npm test -- auth`", "pytest tests/", "$ go vet ./..."}}
	if got := taskVerifyCommand("make check", task, "x"); got != "make check" {
		t.Errorf("configured test_command must win, got %q", got)
	}
	if got := taskVerifyCommand("", task, "x"); got != "npm test -- auth && pytest tests/ && go vet ./..." {
		t.Errorf("task commands = %q", got)
	}
	if got := taskVerifyCommand("", &cloud.Task{AcceptanceTests: []string{"It works"}}, "go test ./..."); got != "go test ./..." {
		t.Errorf("fallback = %q", got)
	}
}

// Offline: the run's events wait in the outbox and `lf task sync` delivers them.
func TestTaskEventsSpoolOfflineThenSync(t *testing.T) {
	model := &fakeLayerFlow{t: t, turns: [][]string{{chunk(map[string]any{"content": "Nothing to change."})}}}
	env, te, api := taskTestEnv(t, model)
	api.addTask("t1", "Greeting", "offered", nil)
	ctx := context.Background()
	var out, info bytes.Buffer
	task, err := acceptTask(ctx, te, "t1", true, nil, &out)
	if err != nil {
		t.Fatal(err)
	}
	api.lock(func() { api.eventsDown = true })
	sender := te.sender()
	sender.SetVersion(task.ID, task.Version)
	rep := taskrun.NewReporter(sender, task.ID, "run-offline", "")
	if err := runTaskHeadless(ctx, env, rep, task, "", nil, &tools.Approver{}, &out, &info); err != nil {
		t.Fatal(err)
	}
	spool := taskrun.NewSpool(env.db)
	if n, _ := spool.Count(ctx); n != 2 || len(api.eventsOf("t1")) != 0 {
		t.Fatalf("spooled = %d, delivered = %d, want 2 and 0", n, len(api.eventsOf("t1")))
	}

	// Still offline: sync reports it and keeps the events.
	var syncOut bytes.Buffer
	if err := syncTaskEvents(ctx, te, &syncOut); err == nil {
		t.Error("sync while offline should fail")
	}
	if n, _ := spool.Count(ctx); n != 2 {
		t.Errorf("events lost while offline: %d left", n)
	}

	api.lock(func() { api.eventsDown = false })
	syncOut.Reset()
	if err := syncTaskEvents(ctx, te, &syncOut); err != nil || !strings.Contains(syncOut.String(), "Sent 2") {
		t.Fatalf("sync = %v, %q", err, syncOut.String())
	}
	if n, _ := spool.Count(ctx); n != 0 || api.status("t1") != "completed" {
		t.Errorf("after sync: spooled = %d, status = %v", n, api.status("t1"))
	}
}

func TestTaskCancel(t *testing.T) {
	_, te, api := taskTestEnv(t, &fakeLayerFlow{t: t})
	api.addTask("t1", "Greeting", "offered", nil)
	var out bytes.Buffer
	if err := cancelTask(context.Background(), te, "t1", "changed my mind", &out); err != nil {
		t.Fatal(err)
	}
	if api.status("t1") != "cancelled" || !strings.Contains(out.String(), "cancelled") {
		t.Errorf("status = %v, out = %q", api.status("t1"), out.String())
	}
	if err := cancelTask(context.Background(), te, "t1", "", &out); err == nil || !strings.Contains(err.Error(), "cannot move") {
		t.Errorf("cancelling a cancelled task = %v", err)
	}
}

// Starting a session no longer claims the workspace's newest job: no job is
// attached, nothing is claimed, and the user only gets a one-line hint.
func TestAttachJobClaimsNothing(t *testing.T) {
	if got := attachJob(""); got != "" {
		t.Errorf("attachJob(\"\") = %q, want no job", got)
	}
	if got := attachJob(" job_9 "); got != "job_9" {
		t.Errorf("an explicit job id must still win, got %q", got)
	}

	model := &fakeLayerFlow{t: t}
	env, _, api := taskTestEnv(t, model)
	api.addTask("t1", "Greeting", "offered", nil)
	api.addTask("t2", "More", "offered", nil)
	var warn bytes.Buffer
	env.loadRemote(context.Background(), &warn)
	if env.jobID != "" {
		t.Errorf("jobID = %q", env.jobID)
	}
	if len(api.jobReqs()) != 0 {
		t.Errorf("the job API was called: %v", api.jobReqs())
	}
	if !strings.Contains(warn.String(), "2 task(s) offered for this project, run `lf tasks`") {
		t.Errorf("hint missing: %q", warn.String())
	}
	if api.acceptCount() != 0 {
		t.Error("a task was accepted without the user asking")
	}
}
