package sync

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	stdsync "sync"
	"testing"
)

// newSyncDB is newTestDB plus the sync_meta table the recorder needs.
func newSyncDB(t *testing.T) *sql.DB {
	t.Helper()
	db := newTestDB(t)
	if _, err := db.Exec(`CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`); err != nil {
		t.Fatalf("create sync_meta: %v", err)
	}
	return db
}

// fakeServer mimics /api/v1/sync/*: it records what the client sends and
// answers with canned ops.
type fakeServer struct {
	mu            stdsync.Mutex
	auth          []string
	lastWatermark []int64
	since         []int64
	pushed        []map[string]any
	pushCalls     int
	backlog       string // handshake ops JSON
	pullOps       string // pull ops JSON
	watermark     int64
}

func (f *fakeServer) handler(t *testing.T) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.auth = append(f.auth, r.Header.Get("Authorization"))
		var body map[string]json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("%s: bad body: %v", r.URL.Path, err)
		}
		switch r.URL.Path {
		case "/api/v1/sync/handshake":
			var wm int64
			_ = json.Unmarshal(body["last_watermark"], &wm)
			f.lastWatermark = append(f.lastWatermark, wm)
			fmt.Fprintf(w, `{"server_watermark":%d,"ops":%s}`, f.watermark, orEmpty(f.backlog))
		case "/api/v1/sync/push":
			f.pushCalls++
			var ops []map[string]any
			_ = json.Unmarshal(body["ops"], &ops)
			ids := []string{}
			for _, op := range ops {
				f.pushed = append(f.pushed, op)
				ids = append(ids, fmt.Sprintf("%q", op["op_id"]))
			}
			fmt.Fprintf(w, `{"accepted":[%s],"rejected":[],"server_watermark":%d}`, strings.Join(ids, ","), f.watermark+100)
		case "/api/v1/sync/pull":
			var since int64
			_ = json.Unmarshal(body["since"], &since)
			f.since = append(f.since, since)
			fmt.Fprintf(w, `{"ops":%s,"server_watermark":%d}`, orEmpty(f.pullOps), f.watermark)
		default:
			http.NotFound(w, r)
		}
	})
}

func orEmpty(s string) string {
	if s == "" {
		return "[]"
	}
	return s
}

func remoteOp(id, device string, seq int64) string {
	return fmt.Sprintf(`{"op_id":%q,"entity":"message","entity_id":"msg_%s","payload":{"session_id":"s","role":"user","content":"hi","created_at":1},"device_id":%q,"op_tick":1,"state":"synced","attempts":0,"sequence":%d}`, id, id, device, seq)
}

func keys(m map[string]any) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func TestSyncPullsFromClientWatermarkAndTagsProject(t *testing.T) {
	ctx := context.Background()
	db := newSyncDB(t)
	deviceID, err := GetDeviceID(ctx, db)
	if err != nil {
		t.Fatal(err)
	}

	rec := &Recorder{DB: db, ProjectID: "proj_1"}
	if err := rec.Session(ctx, "sess_1", "Fix the build", "lf/auto", 1000, 2000); err != nil {
		t.Fatal(err)
	}
	if err := rec.Message(ctx, "msg_1", "sess_1", "user", "fix it", "", 1500); err != nil {
		t.Fatal(err)
	}
	if err := rec.Message(ctx, "msg_2", "sess_1", "assistant", "done", "lf/auto", 1600); err != nil {
		t.Fatal(err)
	}

	f := &fakeServer{
		watermark: 20,
		backlog:   "[" + remoteOp("op_a", "other", 8) + "]",
		pullOps: "[" + strings.Join([]string{
			remoteOp("op_a", "other", 8), // repeated from the backlog
			remoteOp("op_b", "other", 9),
			remoteOp("op_c", deviceID, 13), // our own op, echoed back
		}, ",") + "]",
	}
	srv := httptest.NewServer(f.handler(t))
	defer srv.Close()

	syncer := NewSyncer(NewHTTPClientWithKey(srv.URL, "lf_live_test"), NewSQLJournal(db), DefaultMerger{}, deviceID, nil)
	res, err := syncer.Sync(ctx, 7)
	if err != nil {
		t.Fatal(err)
	}

	// The pull starts at the client's watermark, not the server head.
	if len(f.since) != 1 || f.since[0] != 7 {
		t.Errorf("pull since = %v, want [7] (the client's watermark)", f.since)
	}
	if len(f.lastWatermark) != 1 || f.lastWatermark[0] != 7 {
		t.Errorf("handshake last_watermark = %v, want [7]", f.lastWatermark)
	}
	for _, a := range f.auth {
		if a != "Bearer lf_live_test" {
			t.Errorf("Authorization = %q", a)
		}
	}

	// Pushed ops match the server's strict schema and the pinned payloads.
	if len(f.pushed) != 3 {
		t.Fatalf("pushed %d ops, want 3", len(f.pushed))
	}
	wantOpKeys := "attempts,device_id,entity,entity_id,op_id,op_tick,payload,state"
	seen := map[string]bool{}
	for _, op := range f.pushed {
		if got := strings.Join(keys(op), ","); got != wantOpKeys {
			t.Errorf("op keys = %s, want %s", got, wantOpKeys)
		}
		if op["device_id"] != deviceID || op["state"] != "queued" {
			t.Errorf("op device/state = %v/%v", op["device_id"], op["state"])
		}
		id, _ := op["op_id"].(string)
		if seen[id] {
			t.Errorf("duplicate op id %q", id)
		}
		seen[id] = true
	}
	sess := f.pushed[0]["payload"].(map[string]any)
	if f.pushed[0]["entity"] != "session" || strings.Join(keys(sess), ",") != "created_at,model,project_id,title,updated_at" {
		t.Errorf("session op = %v", f.pushed[0])
	}
	if sess["project_id"] != "proj_1" || sess["created_at"] != float64(1000) || sess["updated_at"] != float64(2000) {
		t.Errorf("session payload = %v", sess)
	}
	user := f.pushed[1]["payload"].(map[string]any)
	if strings.Join(keys(user), ",") != "content,created_at,project_id,role,session_id" {
		t.Errorf("user message payload = %v (model omitted when empty)", user)
	}
	asst := f.pushed[2]["payload"].(map[string]any)
	if strings.Join(keys(asst), ",") != "content,created_at,model,project_id,role,session_id" || asst["session_id"] != "sess_1" {
		t.Errorf("assistant message payload = %v", asst)
	}

	if res.Pushed != 3 || res.Accepted != 3 || res.Rejected != 0 {
		t.Errorf("push result = %+v", res)
	}
	if res.Pulled != 2 {
		t.Errorf("pulled = %d, want 2 (deduped, own op skipped)", res.Pulled)
	}
	// The push reply's server_watermark (120) must not leak into the
	// watermark; it advances to the highest pulled sequence.
	if res.Watermark != 13 {
		t.Errorf("watermark = %d, want 13", res.Watermark)
	}
	if pending, _ := NewSQLJournal(db).Pending(ctx); len(pending) != 0 {
		t.Errorf("acked ops still pending: %+v", pending)
	}
}

func TestNextWatermark(t *testing.T) {
	seqOps := []Operation{{OpID: "a", Sequence: 4}, {OpID: "b", Sequence: 9}}
	full := make([]Operation, pullLimit)
	cases := []struct {
		name string
		ops  []Operation
		page *PullResult
		want int64
	}{
		{"max sequence", seqOps, &PullResult{Ops: seqOps, ServerWatermark: 50}, 9},
		{"nothing new", nil, &PullResult{ServerWatermark: 3}, 3},
		{"no sequence, short page", []Operation{{OpID: "a"}}, &PullResult{Ops: []Operation{{OpID: "a"}}, ServerWatermark: 12}, 12},
		{"no sequence, full page", full, &PullResult{Ops: full, ServerWatermark: 900}, 5},
		{"never goes back", nil, &PullResult{ServerWatermark: 2}, 5},
	}
	for _, c := range cases {
		last := int64(5)
		if c.name == "nothing new" {
			last = 0
		}
		if got := nextWatermark(last, c.ops, c.page); got != c.want {
			t.Errorf("%s: nextWatermark = %d, want %d", c.name, got, c.want)
		}
	}
}

func TestPushPendingBatchesAndKeepsWatermark(t *testing.T) {
	ctx := context.Background()
	db := newSyncDB(t)
	if err := SetWatermark(ctx, db, 5); err != nil {
		t.Fatal(err)
	}
	rec := &Recorder{DB: db}
	for i := 0; i < pushBatch+50; i++ {
		if err := rec.Message(ctx, fmt.Sprintf("m%d", i), "s", "user", "x", "", int64(i)); err != nil {
			t.Fatal(err)
		}
	}
	f := &fakeServer{watermark: 99}
	srv := httptest.NewServer(f.handler(t))
	defer srv.Close()

	n, err := PushPending(ctx, db, NewHTTPClientWithKey(srv.URL, "k"))
	if err != nil {
		t.Fatal(err)
	}
	if n != pushBatch+50 || f.pushCalls != 2 {
		t.Errorf("accepted %d in %d calls, want %d in 2", n, f.pushCalls, pushBatch+50)
	}
	if wm, _ := GetWatermark(ctx, db); wm != 5 {
		t.Errorf("watermark = %d after push, want 5 (push must not move it)", wm)
	}
	if _, ok := f.pushed[0]["payload"].(map[string]any)["project_id"]; ok {
		t.Error("unlinked folder still sent project_id")
	}
}

func TestRecorderUniqueOpsAndTicks(t *testing.T) {
	ctx := context.Background()
	db := newSyncDB(t)
	rec := &Recorder{DB: db}
	for i := 0; i < 3; i++ {
		if err := rec.Session(ctx, "sess_1", fmt.Sprintf("title %d", i), "", 1, int64(i)); err != nil {
			t.Fatal(err)
		}
	}
	ops, err := NewSQLJournal(db).Pending(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(ops) != 3 {
		t.Fatalf("got %d ops, want 3 (re-recording a session must not overwrite)", len(ops))
	}
	for i, op := range ops {
		if op.OpTick != int64(i+1) || op.State != StateQueued {
			t.Errorf("op %d tick/state = %d/%s", i, op.OpTick, op.State)
		}
	}
	if wm, _ := GetWatermark(ctx, db); wm != 0 {
		t.Errorf("recording moved the pull watermark to %d", wm)
	}
}
