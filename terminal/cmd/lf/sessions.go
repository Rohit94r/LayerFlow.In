package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/layerflow/terminal/internal/link"
	"github.com/layerflow/terminal/internal/session"
	"github.com/layerflow/terminal/internal/storage"
)

// newSessionsCmd creates `lf sessions`.
func newSessionsCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "sessions",
		Short: "List recent agent sessions in this project",
		Long: `List the recent local sessions of the current project (the linked folder, or
the working directory): id, title, last update and the last run's status
(running, awaiting_approval, completed, failed, cancelled or blocked).

Continue one with lf resume <id> (TUI) or lf chat --id <id> "message".`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			limit, _ := cmd.Flags().GetInt("limit")
			store, root, done, err := openProjectStore()
			if err != nil {
				return err
			}
			defer done()
			return listSessions(cmd.Context(), store, root, limit, os.Stdout)
		},
	}
	cmd.Flags().IntP("limit", "l", 20, "How many sessions to show")
	return cmd
}

// newResumeCmd creates `lf resume`.
func newResumeCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "resume [id]",
		Short: "Reopen a session in the TUI (default: the latest in this project)",
		Long: `Open the coding agent TUI on an existing session: the given id, or the most
recent session of this project. The conversation is shown and the next
message continues it. For one headless message use lf chat --continue
"message" (latest) or lf chat --id <id> "message".`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			opts := chatOptions{continueLatest: true}
			if len(args) > 0 {
				opts.sessionID = args[0]
				opts.continueLatest = false
			}
			opts.noVerify, _ = cmd.Flags().GetBool("no-verify")
			if plan, _ := cmd.Flags().GetBool("plan"); plan {
				opts.mode = planMode
			}
			return runTUI(opts)
		},
	}
	cmd.Flags().Bool("plan", false, "Resume in Plan mode (read-only)")
	cmd.Flags().Bool("no-verify", false, "Do not run the tests after Build-mode changes")
	return cmd
}

// openProjectStore opens local storage for the current project.
func openProjectStore() (*session.SQLStore, string, func(), error) {
	cwd, err := os.Getwd()
	if err != nil {
		return nil, "", nil, err
	}
	_, root, err := link.Find(cwd)
	if err != nil {
		return nil, "", nil, err
	}
	db, err := storage.Open(&storage.Options{})
	if err != nil {
		return nil, "", nil, fmt.Errorf("open storage: %w", err)
	}
	return session.NewSQLStore(db), root, func() { _ = storage.Close() }, nil
}

func listSessions(ctx context.Context, store *session.SQLStore, root string, limit int, out io.Writer) error {
	if ctx == nil {
		ctx = context.Background()
	}
	list, err := store.List(ctx, root, limit)
	if err != nil {
		return err
	}
	if len(list) == 0 {
		fmt.Fprintf(out, "No sessions in %s yet. Start one with lf or lf chat \"…\".\n", root)
		return nil
	}
	w := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "ID\tTITLE\tUPDATED\tSTATUS")
	for _, s := range list {
		status := s.Status
		if status == "" {
			status = "-"
		}
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", s.ID, shorten(s.Title, 48), time.UnixMilli(s.UpdatedAt).Format("2006-01-02 15:04"), status)
	}
	if err := w.Flush(); err != nil {
		return err
	}
	fmt.Fprintln(out, "\nlf resume <id> opens one in the TUI; lf chat --continue \"…\" continues the latest.")
	return nil
}
