package backend

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	uihist "github.com/layerflow/terminal/internal/ui/history"
	"github.com/layerflow/terminal/internal/ui/permission"
	uipub "github.com/layerflow/terminal/internal/ui/pubsub"
)

// Files the agent writes feed the sidebar's modified-files list: the content
// before the first write is the initial version, each write a later one,
// every version is published, and undo adds the restored content.
func TestToolResultsFillSidebarHistory(t *testing.T) {
	e := newTestEnv(t,
		[]string{
			toolCall("c1", "edit_file", `{"path":"a.txt","edits":[{"old":"one","new":"two"}]}`),
			usage,
		},
		[]string{toolCall("c2", "write_file", `{"path":"b.txt","content":"new\n"}`), usage},
		[]string{text("Edited both."), usage},
	)
	if err := os.WriteFile(filepath.Join(e.root, "a.txt"), []byte("one\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := e.app.History.Subscribe(ctx)

	e.answer(t, permission.ActionAllow)
	e.run(t, "edit a, create b")

	latest, err := e.app.History.ListLatestSessionFiles(ctx, e.session)
	if err != nil {
		t.Fatal(err)
	}
	all, _ := e.app.History.ListBySession(ctx, e.session)
	initial := map[string]string{}
	for _, f := range all {
		if f.Version == uihist.InitialVersion {
			initial[f.Path] = f.Content
		}
	}
	got := map[string]string{}
	for _, f := range latest {
		got[f.Path] = f.Content
	}
	if initial["a.txt"] != "one\n" || got["a.txt"] != "two\n" {
		t.Errorf("a.txt initial=%q latest=%q", initial["a.txt"], got["a.txt"])
	}
	if c, ok := initial["b.txt"]; !ok || c != "" || got["b.txt"] != "new\n" {
		t.Errorf("b.txt initial=%q (%v) latest=%q", c, ok, got["b.txt"])
	}

	published := 0
	timeout := time.After(2 * time.Second)
	for published < 4 {
		select {
		case ev := <-events:
			if ev.Type != uipub.CreatedEvent || ev.Payload.SessionID != e.session {
				t.Errorf("event = %+v", ev)
			}
			published++
		case <-timeout:
			t.Fatalf("published %d history events, want 4", published)
		}
	}

	if _, err := e.app.CoderAgent.Undo(ctx, e.session, false); err != nil {
		t.Fatal(err)
	}
	latest, _ = e.app.History.ListLatestSessionFiles(ctx, e.session)
	for _, f := range latest {
		if f.Path == "a.txt" && f.Content != "one\n" {
			t.Errorf("a.txt after undo = %q", f.Content)
		}
		if f.Path == "b.txt" && f.Content != "" {
			t.Errorf("b.txt after undo = %q", f.Content)
		}
	}
}
