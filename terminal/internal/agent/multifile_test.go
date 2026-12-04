package agent

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/tools"
)

type auditRow struct {
	session, kind, summary, detail string
	meta                           map[string]any
}

type fakeAuditor struct{ rows []auditRow }

func (f *fakeAuditor) Append(session, kind, summary, detail string, metadata any) error {
	m, _ := metadata.(map[string]any)
	f.rows = append(f.rows, auditRow{session, kind, summary, detail, m})
	return nil
}

// One run edits two files: both edits are approved separately, both land on
// disk, both are reported as file changes, and every executed call (the
// edits and a refused command) is written to the audit log.
func TestRunEditsTwoFilesInOneRun(t *testing.T) {
	root := t.TempDir()
	for name, body := range map[string]string{"a.go": "package a\n\nconst A = 1\n", "b.go": "package b\n\nconst B = 1\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	gw := &fakeGateway{t: t}
	gw.turns = []func(http.ResponseWriter){
		func(w http.ResponseWriter) {
			sse(w,
				toolCallChunk(0, "call_a", "edit_file", `{"path":"a.go","edits":[{"old":"A = 1","new":"A = 2"}]}`),
				toolCallChunk(1, "call_b", "edit_file", `{"path":"b.go","edits":[{"old":"B = 1","new":"B = 2"}]}`),
			)
		},
		func(w http.ResponseWriter) {
			sse(w, toolCallChunk(0, "call_rm", "run_command", `{"command":"rm -rf vendor"}`))
		},
		func(w http.ResponseWriter) { sse(w, textChunk("Both constants bumped.")) },
	}
	srv := httptest.NewServer(gw)
	defer srv.Close()

	user := &recordingUser{answer: tools.AllowOnce}
	asked := 0
	prompt := func(ctx context.Context, req tools.ApprovalRequest) tools.Decision {
		asked++
		if req.Command != "" {
			return tools.Deny
		}
		return user.prompt(ctx, req)
	}
	aud := &fakeAuditor{}
	a := &Agent{
		Client: cloud.NewClient(srv.URL, "k"), Model: "m", Root: root,
		Approver: &tools.Approver{Prompt: prompt},
		Audit:    aud, SessionID: "sess-1",
	}
	var changes []tools.FileChange
	_, err := a.Run(context.Background(), []cloud.Message{{Role: "user", Content: "bump both"}}, Handlers{
		OnToolResult: func(_ cloud.ToolCall, r tools.CallResult) {
			if r.Change != nil {
				changes = append(changes, *r.Change)
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"a.go": "package a\n\nconst A = 2\n", "b.go": "package b\n\nconst B = 2\n"} {
		if got, _ := os.ReadFile(filepath.Join(root, name)); string(got) != want {
			t.Errorf("%s = %q", name, got)
		}
	}
	if len(user.asked) != 2 || user.asked[0].Path != "a.go" || user.asked[1].Path != "b.go" {
		t.Fatalf("edit approvals = %+v", user.asked)
	}
	if asked != 3 {
		t.Errorf("prompts = %d, want 3 (two edits, one command)", asked)
	}
	if len(changes) != 2 || changes[0].Path != "a.go" || changes[1].Path != "b.go" || changes[1].Before != "package b\n\nconst B = 1\n" {
		t.Fatalf("changes = %+v", changes)
	}

	if len(aud.rows) != 3 {
		t.Fatalf("audit rows = %+v", aud.rows)
	}
	want := []struct{ kind, summary string }{{"tool_run", "edit_file a.go"}, {"tool_run", "edit_file b.go"}, {"tool_deny", "run_command"}}
	for i, w := range want {
		r := aud.rows[i]
		if r.session != "sess-1" || r.kind != w.kind || r.summary != w.summary {
			t.Errorf("audit[%d] = %+v, want %+v", i, r, w)
		}
	}
	if aud.rows[2].detail != `{"command":"rm -rf vendor"}` || aud.rows[2].meta["denied"] != true {
		t.Errorf("denied command row = %+v", aud.rows[2])
	}
}
