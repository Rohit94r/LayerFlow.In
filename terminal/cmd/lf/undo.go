package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/layerflow/terminal/internal/checkpoints"
	"github.com/layerflow/terminal/internal/link"
	"github.com/layerflow/terminal/internal/session"
	"github.com/layerflow/terminal/internal/storage"
)

// newUndoCmd creates `lf undo`.
func newUndoCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "undo",
		Short: "Revert the agent's file changes from the last run (or the whole session)",
		Long: `Revert the files the agent wrote in the last run of a session — by default
the most recent session in this project — or, with --all, every file change
of the session.

A file is only reverted if it still holds exactly what the agent wrote. If
you (or anything else) changed it since, it is reported as a conflict and
left as it is. Files the agent created are deleted again. Changes made by
shell commands (run_command) are not tracked and cannot be undone.

The files to revert are listed first and you are asked to confirm; pass --yes
to skip the question (required when stdin is not a terminal).`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, _ := cmd.Flags().GetString("session")
			all, _ := cmd.Flags().GetBool("all")
			yes, _ := cmd.Flags().GetBool("yes")
			dryRun, _ := cmd.Flags().GetBool("dry-run")
			cwd, err := os.Getwd()
			if err != nil {
				return err
			}
			_, root, err := link.Find(cwd)
			if err != nil {
				return err
			}
			db, err := storage.Open(&storage.Options{})
			if err != nil {
				return fmt.Errorf("open storage: %w", err)
			}
			defer storage.Close()
			var confirm func() bool
			if !yes && !dryRun {
				if !isTerminal(os.Stdin) {
					return errors.New("lf undo changes files: pass --yes to confirm (or --dry-run to preview)")
				}
				confirm = confirmOnTerminal(os.Stdin, os.Stdout, "Revert these files?")
			}
			return runUndo(cmd.Context(), session.NewSQLStore(db), checkpoints.New(db), undoRequest{
				root: root, sessionID: sessionID, all: all, dryRun: dryRun, confirm: confirm,
			}, os.Stdout)
		},
	}
	cmd.Flags().String("session", "", "Session ID (default: the most recent session in this project)")
	cmd.Flags().Bool("all", false, "Revert every file change of the session, not just the last run")
	cmd.Flags().Bool("dry-run", false, "Only show what would be reverted")
	cmd.Flags().BoolP("yes", "y", false, "Do not ask for confirmation")
	return cmd
}

type undoRequest struct {
	root      string
	sessionID string
	all       bool
	dryRun    bool
	confirm   func() bool // nil: do not ask
}

func runUndo(ctx context.Context, store *session.SQLStore, cps *checkpoints.Store, req undoRequest, out io.Writer) error {
	if ctx == nil {
		ctx = context.Background()
	}
	sess, err := resolveSession(ctx, store, req.root, req.sessionID)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "Session %s · %s\n", sess.ID, sess.Title)

	opts := checkpoints.Options{All: req.all}
	if req.confirm != nil || req.dryRun {
		preview, err := cps.Undo(ctx, sess.ID, checkpoints.Options{All: req.all, DryRun: true})
		if err != nil {
			return err
		}
		fmt.Fprint(out, preview.Summary())
		if req.dryRun {
			return nil
		}
		if len(preview.Reverted) == 0 {
			return nil
		}
		if !req.confirm() {
			fmt.Fprintln(out, "Nothing changed.")
			return nil
		}
	}
	res, err := cps.Undo(ctx, sess.ID, opts)
	if err != nil {
		return err
	}
	fmt.Fprint(out, res.Summary())
	return nil
}

// resolveSession returns the session with id, or the most recent session of
// the project at root.
func resolveSession(ctx context.Context, store *session.SQLStore, root, id string) (*session.Session, error) {
	if id != "" {
		return store.Get(ctx, id)
	}
	list, err := store.List(ctx, root, 1)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, fmt.Errorf("no sessions for %s yet", root)
	}
	return &list[0], nil
}

// confirmOnTerminal asks a yes/no question; anything but y/yes is no.
func confirmOnTerminal(in io.Reader, out io.Writer, question string) func() bool {
	r := bufio.NewReader(in)
	return func() bool {
		fmt.Fprintf(out, "%s [y/N]: ", question)
		line, _ := r.ReadString('\n')
		switch strings.ToLower(strings.TrimSpace(line)) {
		case "y", "yes":
			return true
		}
		return false
	}
}
