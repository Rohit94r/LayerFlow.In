package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"

	"github.com/spf13/cobra"

	"github.com/layerflow/terminal/internal/ui/backend"
)

// newCompactCmd creates `lf compact`.
func newCompactCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "compact",
		Short: "Summarize a long session so the agent continues with less context",
		Long: `Ask the model for a structured summary of a session — the goal, decisions,
constraints, files touched, open questions and next steps — and save it in
the session. Later turns (TUI or lf chat --id) send the summary plus the
messages after it instead of the whole history. The earlier messages stay in
the session for you to read.

Sessions are also compacted automatically before a run once their history
passes 70% of the model's context window. In the TUI, use /compact.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, _ := cmd.Flags().GetString("session")
			ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
			defer stop()
			env, err := openAgentEnv(ctx, "", "", os.Stderr)
			if err != nil {
				return err
			}
			defer env.close()
			return runCompact(ctx, env, sessionID, os.Stdout)
		},
	}
	cmd.Flags().String("session", "", "Session ID (default: the most recent session in this project)")
	return cmd
}

func runCompact(ctx context.Context, env *agentEnv, sessionID string, out io.Writer) error {
	if env.client == nil {
		return errors.New("no credentials: run `lf login` or set LF_API_KEY")
	}
	sess, err := resolveSession(ctx, env.store, env.root, sessionID)
	if err != nil {
		return err
	}
	history, err := backend.History(ctx, env.store, sess.ID)
	if err != nil {
		return fmt.Errorf("load session: %w", err)
	}
	sum, err := backend.CompactHistory(ctx, env.store, env.compactor(), sess.ID, history, 0)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "Compacted session %s · %s\n\n%s", sess.ID, sess.Title, sum.Content)
	return nil
}
