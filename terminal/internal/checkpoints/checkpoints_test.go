package checkpoints

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/layerflow/terminal/internal/session"
	"github.com/layerflow/terminal/internal/storage"
	"github.com/layerflow/terminal/internal/tools"
)

type fixture struct {
	t       *testing.T
	store   *Store
	root    string
	session string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	db, err := storage.Open(&storage.Options{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { storage.Close() })
	sess := &session.Session{Title: "t", ProjectPath: "x"}
	if err := session.NewSQLStore(db).Create(context.Background(), sess); err != nil {
		t.Fatal(err)
	}
	return &fixture{t: t, store: New(db), root: t.TempDir(), session: sess.ID}
}

// write runs an approved write_file through the real Execute path, as the
// agent does, checkpointed under run.
func (f *fixture) write(run, path, content string) {
	f.t.Helper()
	args := `{"path":"` + path + `","content":` + quote(content) + `}`
	res := tools.ExecuteWith(context.Background(), "write_file", args, f.root, &tools.Approver{AutoYes: true},
		tools.Options{Checkpoint: f.store.Recorder(f.root, f.session, run)})
	if res.IsError {
		f.t.Fatalf("write %s: %s", path, res.Content)
	}
}

func (f *fixture) edit(run, path, old, new string) {
	f.t.Helper()
	args := `{"path":"` + path + `","edits":[{"old":` + quote(old) + `,"new":` + quote(new) + `}]}`
	res := tools.ExecuteWith(context.Background(), "edit_file", args, f.root, &tools.Approver{AutoYes: true},
		tools.Options{Checkpoint: f.store.Recorder(f.root, f.session, run)})
	if res.IsError {
		f.t.Fatalf("edit %s: %s", path, res.Content)
	}
}

func (f *fixture) read(path string) (string, bool) {
	data, err := os.ReadFile(filepath.Join(f.root, path))
	return string(data), err == nil
}

func (f *fixture) put(path, content string) {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(f.root, path), []byte(content), 0o644); err != nil {
		f.t.Fatal(err)
	}
}

func quote(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)
	return `"` + r.Replace(s) + `"`
}

// Undo goes back one run at a time: restored content for edited files,
// deletion for files the agent created; then there is nothing left.
func TestUndoRestoresRunByRun(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.put("a.txt", "v0\n")

	f.write("run1", "a.txt", "v1\n")
	f.edit("run2", "a.txt", "v1", "v2")
	f.write("run2", "new/created.txt", "fresh\n")

	res, err := f.store.Undo(ctx, f.session, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if res.RunID != "run2" || len(res.Reverted) != 2 || len(res.Conflicts) != 0 {
		t.Fatalf("undo run2 = %+v", res)
	}
	if got, _ := f.read("a.txt"); got != "v1\n" {
		t.Errorf("a.txt after undo run2 = %q, want v1", got)
	}
	if _, ok := f.read("new/created.txt"); ok {
		t.Error("the file the agent created was not removed")
	}
	if res.Reverted[1].Action != Removed {
		t.Errorf("created file action = %v", res.Reverted[1].Action)
	}
	if s := res.Summary(); !strings.Contains(s, "run_command") || !strings.Contains(s, "2 files reverted") {
		t.Errorf("summary = %q", s)
	}

	res, err = f.store.Undo(ctx, f.session, Options{})
	if err != nil || res.RunID != "run1" {
		t.Fatalf("undo run1 = %+v, %v", res, err)
	}
	if got, _ := f.read("a.txt"); got != "v0\n" {
		t.Errorf("a.txt after undo run1 = %q, want v0", got)
	}
	if _, err := f.store.Undo(ctx, f.session, Options{}); !errors.Is(err, ErrNothingToUndo) {
		t.Errorf("third undo err = %v, want ErrNothingToUndo", err)
	}
}

// A file edited after the agent wrote it is never overwritten: it is a
// conflict, the user's content stays, and the other files of the run are
// still reverted. The conflicted checkpoint stays for a later retry.
func TestUndoRefusesFilesChangedSince(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.put("a.txt", "orig a\n")
	f.put("b.txt", "orig b\n")
	f.write("run1", "a.txt", "agent a\n")
	f.write("run1", "b.txt", "agent b\n")
	f.put("a.txt", "agent a\nuser line\n")

	res, err := f.store.Undo(ctx, f.session, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Conflicts) != 1 || res.Conflicts[0].Path != "a.txt" || !strings.Contains(res.Conflicts[0].Reason, "changed since") {
		t.Fatalf("conflicts = %+v", res.Conflicts)
	}
	if got, _ := f.read("a.txt"); got != "agent a\nuser line\n" {
		t.Errorf("user edit lost: a.txt = %q", got)
	}
	if got, _ := f.read("b.txt"); got != "orig b\n" {
		t.Errorf("b.txt = %q, want restored", got)
	}
	if !strings.Contains(res.Short(), "conflict") || !strings.Contains(res.Summary(), "conflict  a.txt") {
		t.Errorf("summaries do not report the conflict: %q / %q", res.Short(), res.Summary())
	}

	// Once the user puts the agent's version back, undo can finish.
	f.put("a.txt", "agent a\n")
	res, err = f.store.Undo(ctx, f.session, Options{})
	if err != nil || len(res.Reverted) != 1 || len(res.Conflicts) != 0 {
		t.Fatalf("retry = %+v, %v", res, err)
	}
	if got, _ := f.read("a.txt"); got != "orig a\n" {
		t.Errorf("a.txt after retry = %q", got)
	}
}

// A file the agent wrote and the user then deleted is a conflict (undo does
// not resurrect or recreate it); a file the agent created and the user
// deleted is already back to "did not exist".
func TestUndoHandlesDeletedFiles(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.put("kept.txt", "orig\n")
	f.write("run1", "kept.txt", "agent\n")
	f.write("run1", "made.txt", "agent made\n")
	if err := os.Remove(filepath.Join(f.root, "kept.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(f.root, "made.txt")); err != nil {
		t.Fatal(err)
	}
	res, err := f.store.Undo(ctx, f.session, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Conflicts) != 1 || res.Conflicts[0].Path != "kept.txt" || !strings.Contains(res.Conflicts[0].Reason, "deleted") {
		t.Errorf("conflicts = %+v", res.Conflicts)
	}
	if len(res.Reverted) != 1 || res.Reverted[0].Path != "made.txt" || res.Reverted[0].Action != Unchanged {
		t.Errorf("reverted = %+v", res.Reverted)
	}
	if _, ok := f.read("kept.txt"); ok {
		t.Error("undo recreated a file the user deleted")
	}
}

// --all reverts every run of the session at once, back to the oldest state;
// --dry-run reports without touching anything.
func TestUndoAllAndDryRun(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.put("a.txt", "v0\n")
	f.write("run1", "a.txt", "v1\n")
	f.write("run2", "a.txt", "v2\n")
	f.write("run3", "b.txt", "b\n")

	preview, err := f.store.Undo(ctx, f.session, Options{All: true, DryRun: true})
	if err != nil || len(preview.Reverted) != 2 || !preview.DryRun {
		t.Fatalf("dry run = %+v, %v", preview, err)
	}
	if got, _ := f.read("a.txt"); got != "v2\n" {
		t.Fatalf("dry run changed a.txt: %q", got)
	}
	if !strings.Contains(preview.Summary(), "2 files to revert") {
		t.Errorf("dry-run summary = %q", preview.Summary())
	}

	res, err := f.store.Undo(ctx, f.session, Options{All: true})
	if err != nil || len(res.Reverted) != 2 {
		t.Fatalf("undo all = %+v, %v", res, err)
	}
	if got, _ := f.read("a.txt"); got != "v0\n" {
		t.Errorf("a.txt = %q, want v0", got)
	}
	if _, ok := f.read("b.txt"); ok {
		t.Error("b.txt not removed")
	}
	if _, err := f.store.Undo(ctx, f.session, Options{All: true}); !errors.Is(err, ErrNothingToUndo) {
		t.Errorf("second undo all err = %v", err)
	}
}

// Checkpoints are kept per session: undo in one session never touches files
// written in another.
func TestUndoIsScopedToTheSession(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.write("run1", "a.txt", "a\n")
	if _, err := f.store.Undo(ctx, "another-session", Options{}); !errors.Is(err, ErrNothingToUndo) {
		t.Errorf("err = %v", err)
	}
	if got, _ := f.read("a.txt"); got != "a\n" {
		t.Error("another session's undo touched the file")
	}
}
