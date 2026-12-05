// Package checkpoints records the previous state of every file the agent
// writes (in the file_snapshots table) and undoes a run's — or a whole
// session's — file changes without ever overwriting edits made since.
//
// Each approved write_file/edit_file saves one row before it writes: the
// session, the run, the file's content before the write (or that it did not
// exist) and a hash of the content written. Undo restores the oldest "before"
// of each file in scope, but only when the file still hashes to what the
// agent last wrote; otherwise the file is reported as a conflict and left as
// it is. Changes made by shell commands (run_command) are not tracked.
package checkpoints

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/layerflow/terminal/internal/tools"
)

// UntrackedNote is shown with every undo summary.
const UntrackedNote = "Changes made by shell commands (run_command) are not tracked and were not undone."

// ErrNothingToUndo means the session has no file changes left to undo.
var ErrNothingToUndo = errors.New("nothing to undo: the agent has not changed any files in this session (or they were already undone)")

// Store reads and writes checkpoints in the local database.
type Store struct {
	db *sql.DB
}

// New returns a Store on db (opened by internal/storage, migrations applied).
func New(db *sql.DB) *Store { return &Store{db: db} }

// Hash is the content hash stored for each write.
func Hash(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

// Recorder returns the tools.Checkpointer for one run of one session.
func (s *Store) Recorder(root, sessionID, runID string) *Recorder {
	return &Recorder{store: s, root: root, sessionID: sessionID, runID: runID}
}

// Recorder saves checkpoints for one run.
type Recorder struct {
	store     *Store
	root      string
	sessionID string
	runID     string
}

// Checkpoint implements tools.Checkpointer.
func (r *Recorder) Checkpoint(ctx context.Context, ch tools.FileChange) error {
	existed := 0
	if ch.Existed {
		existed = 1
	}
	_, err := r.store.db.ExecContext(ctx, `
		INSERT INTO file_snapshots (id, session_id, project_path, rel_path, content, kind,
			created_at, run_id, existed, post_hash)
		VALUES (?, ?, ?, ?, ?, 'pre', ?, ?, ?, ?)`,
		uuid.New().String(), r.sessionID, r.root, filepath.ToSlash(ch.Path), ch.Before,
		time.Now().UnixMilli(), r.runID, existed, Hash(ch.After),
	)
	return err
}

// Action is what undo did with one file.
type Action string

const (
	Restored  Action = "restored"  // previous content written back
	Removed   Action = "removed"   // the agent created it; deleted again
	Unchanged Action = "unchanged" // already back to its previous state
)

// Reverted is one file undo put back.
type Reverted struct {
	Path   string
	Action Action
}

// Conflict is a file undo refused to touch.
type Conflict struct {
	Path   string
	Reason string
}

// Options choose what Undo reverts.
type Options struct {
	All    bool // the whole session instead of the last run
	DryRun bool // report what would happen; change nothing
}

// Result is the outcome of one undo.
type Result struct {
	All       bool   // the whole session, not just the last run
	DryRun    bool   // nothing was changed
	RunID     string // the run undone (when !All)
	Reverted  []Reverted
	Conflicts []Conflict
}

type snapshot struct {
	rowid    int64
	root     string
	rel      string
	content  string
	existed  bool
	postHash string
}

// Undo reverts the file changes of the session's most recent run that still
// has changes to undo, or of the whole session with opts.All. Files edited
// since the agent wrote them are left alone and reported as conflicts; their
// checkpoints stay, so undo can be retried once the conflict is resolved.
func (s *Store) Undo(ctx context.Context, sessionID string, opts Options) (*Result, error) {
	all := opts.All
	res := &Result{All: all, DryRun: opts.DryRun}
	query := `SELECT rowid, project_path, rel_path, content, existed, post_hash
		FROM file_snapshots WHERE session_id = ? AND reverted_at IS NULL`
	args := []any{sessionID}
	if !all {
		err := s.db.QueryRowContext(ctx, `SELECT run_id FROM file_snapshots
			WHERE session_id = ? AND reverted_at IS NULL ORDER BY rowid DESC LIMIT 1`, sessionID).Scan(&res.RunID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNothingToUndo
		}
		if err != nil {
			return nil, err
		}
		query += " AND run_id = ?"
		args = append(args, res.RunID)
	}
	rows, err := s.db.QueryContext(ctx, query+" ORDER BY rowid ASC", args...)
	if err != nil {
		return nil, err
	}
	var snaps []snapshot
	for rows.Next() {
		var sn snapshot
		var existed int
		if err := rows.Scan(&sn.rowid, &sn.root, &sn.rel, &sn.content, &existed, &sn.postHash); err != nil {
			rows.Close()
			return nil, err
		}
		sn.existed = existed != 0
		snaps = append(snaps, sn)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(snaps) == 0 {
		return nil, ErrNothingToUndo
	}

	// Per file: the oldest snapshot holds the state to go back to, the newest
	// holds the hash of the agent's last write.
	type group struct {
		first, last snapshot
		ids         []int64
	}
	var order []string
	groups := map[string]*group{}
	for _, sn := range snaps {
		key := sn.root + "\x00" + sn.rel
		g, ok := groups[key]
		if !ok {
			g = &group{first: sn}
			groups[key] = g
			order = append(order, key)
		}
		g.last = sn
		g.ids = append(g.ids, sn.rowid)
	}

	now := time.Now().UnixMilli()
	for _, key := range order {
		g := groups[key]
		rev, conflict := revertFile(g.first, g.last, opts.DryRun)
		if conflict != nil {
			res.Conflicts = append(res.Conflicts, *conflict)
			continue
		}
		res.Reverted = append(res.Reverted, *rev)
		if opts.DryRun {
			continue
		}
		if err := s.markReverted(ctx, g.ids, now); err != nil {
			return res, err
		}
	}
	return res, nil
}

// revertFile puts one file back to first's "before" state if it still holds
// what the agent last wrote (last.postHash).
func revertFile(first, last snapshot, dryRun bool) (*Reverted, *Conflict) {
	rel := first.rel
	abs, err := tools.Confine(first.root, rel)
	if err != nil {
		return nil, &Conflict{Path: rel, Reason: "outside the project root: " + err.Error()}
	}
	data, err := os.ReadFile(abs)
	exists := err == nil
	if err != nil && !os.IsNotExist(err) {
		return nil, &Conflict{Path: rel, Reason: "cannot read it: " + err.Error()}
	}
	current := string(data)

	// Already back where it started (e.g. the write failed, or the user
	// reverted it by hand): nothing to do.
	if exists == first.existed && (!exists || current == first.content) {
		return &Reverted{Path: rel, Action: Unchanged}, nil
	}
	if !exists {
		return nil, &Conflict{Path: rel, Reason: "deleted since the agent wrote it; left as is"}
	}
	if Hash(current) != last.postHash {
		return nil, &Conflict{Path: rel, Reason: "changed since the agent wrote it; left as is"}
	}

	if dryRun {
		if !first.existed {
			return &Reverted{Path: rel, Action: Removed}, nil
		}
		return &Reverted{Path: rel, Action: Restored}, nil
	}
	if !first.existed {
		if err := os.Remove(abs); err != nil {
			return nil, &Conflict{Path: rel, Reason: "cannot remove it: " + err.Error()}
		}
		return &Reverted{Path: rel, Action: Removed}, nil
	}
	mode := os.FileMode(0o644)
	if st, err := os.Stat(abs); err == nil {
		mode = st.Mode().Perm()
	}
	if err := os.WriteFile(abs, []byte(first.content), mode); err != nil {
		return nil, &Conflict{Path: rel, Reason: "cannot write it: " + err.Error()}
	}
	return &Reverted{Path: rel, Action: Restored}, nil
}

func (s *Store) markReverted(ctx context.Context, ids []int64, at int64) error {
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	args := []any{at}
	for _, id := range ids {
		args = append(args, id)
	}
	_, err := s.db.ExecContext(ctx, "UPDATE file_snapshots SET reverted_at = ? WHERE rowid IN ("+placeholders+")", args...)
	return err
}

// Summary is the multi-line report printed by lf undo.
func (r *Result) Summary() string {
	var b strings.Builder
	scope := "the last run"
	if r.All {
		scope = "the whole session"
	}
	one, many := "file reverted", "files reverted"
	if r.DryRun {
		one, many = "file to revert", "files to revert"
	}
	fmt.Fprintf(&b, "Undo %s: %s, %s.\n", scope, plural(len(r.Reverted), one, many), plural(len(r.Conflicts), "conflict", "conflicts"))
	for _, f := range r.Reverted {
		note := ""
		switch f.Action {
		case Removed:
			note = " (the agent created it)"
		case Unchanged:
			note = " (already at its previous content)"
		}
		fmt.Fprintf(&b, "  %-9s %s%s\n", f.Action, f.Path, note)
	}
	for _, c := range r.Conflicts {
		fmt.Fprintf(&b, "  %-9s %s — %s\n", "conflict", c.Path, c.Reason)
	}
	if len(r.Conflicts) > 0 && !r.DryRun {
		b.WriteString("Conflicting files keep your edits. Resolve them and run undo again, or keep them as they are.\n")
	}
	b.WriteString(UntrackedNote + "\n")
	return b.String()
}

// Short is a one-line report for the TUI status bar.
func (r *Result) Short() string {
	var parts []string
	if len(r.Reverted) > 0 {
		paths := make([]string, len(r.Reverted))
		for i, f := range r.Reverted {
			paths[i] = f.Path
		}
		parts = append(parts, "reverted "+strings.Join(paths, ", "))
	}
	if len(r.Conflicts) > 0 {
		paths := make([]string, len(r.Conflicts))
		for i, c := range r.Conflicts {
			paths[i] = c.Path
		}
		parts = append(parts, "conflict (changed since, left as is): "+strings.Join(paths, ", "))
	}
	if len(parts) == 0 {
		parts = append(parts, "no files to revert")
	}
	return "Undo: " + strings.Join(parts, " · ") + " · run_command changes are not tracked"
}

func plural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}
