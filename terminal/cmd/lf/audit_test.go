package main

import (
	"bytes"
	"context"
	"testing"

	"github.com/layerflow/terminal/internal/audit"
	"github.com/layerflow/terminal/internal/tools"
)

// Every tool call of a headless run lands in the audit log, under the
// session, and the hash chain lf doctor --audit checks stays valid across runs.
func TestHeadlessRunWritesAuditChain(t *testing.T) {
	f := &fakeLayerFlow{t: t, turns: [][]string{
		{callChunk("c1", "write_file", `{"path":"out.txt","content":"hi\n"}`)},
		{chunk(map[string]any{"content": "Done."})},
		{callChunk("c2", "run_command", `{"command":"rm -rf build"}`)},
		{callChunk("c3", "read_file", `{"path":"out.txt"}`)},
		{chunk(map[string]any{"content": "Read it."})},
	}}
	env := testEnv(t, f)
	var out, info bytes.Buffer
	// --yes approves the write; without it the command is refused under -n.
	if err := runHeadless(context.Background(), env, &tools.Approver{AutoYes: true}, headlessRun{query: "write"}, &out, &info); err != nil {
		t.Fatal(err)
	}
	if err := runHeadless(context.Background(), env, &tools.Approver{}, headlessRun{query: "clean and read"}, &out, &info); err != nil {
		t.Fatal(err)
	}

	log, err := audit.New(env.db)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := log.Query("", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 3 {
		t.Fatalf("audit rows = %+v", rows)
	}
	// Query returns newest first.
	want := []struct {
		kind    audit.EventKind
		summary string
	}{{audit.EventToolRun, "read_file out.txt"}, {audit.EventToolDeny, "run_command"}, {audit.EventToolRun, "write_file out.txt"}}
	for i, w := range want {
		if rows[i].Kind != w.kind || rows[i].Summary != w.summary || rows[i].Session == "" {
			t.Errorf("row %d = %+v, want %+v", i, rows[i], w)
		}
	}
	vr, err := log.VerifyChain()
	if err != nil || !vr.Valid || vr.Rows != 3 {
		t.Fatalf("chain = %+v, %v", vr, err)
	}

	// Tampering is detected.
	if _, err := env.db.Exec(`UPDATE audit_log SET summary = 'edited' WHERE id = (SELECT MIN(id) FROM audit_log)`); err != nil {
		t.Fatal(err)
	}
	if vr, err := log.VerifyChain(); err != nil || vr.Valid {
		t.Fatalf("tampered chain = %+v, %v", vr, err)
	}
}
