package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"

	"github.com/spf13/cobra"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/remote"
	"github.com/layerflow/terminal/internal/storage"
	lfsync "github.com/layerflow/terminal/internal/sync"
)

func newRemoteCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "remote",
		Short: "Run commands sent from the web dashboard, each confirmed here",
		Long: `Let the LayerFlow web dashboard send shell commands to this machine.

Every command is shown here with its working directory and runs only after
you answer y. Anything else refuses it, and the dashboard is told it was
denied on the device. Runs until Ctrl+C.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if !isTerminal(os.Stdin) {
				return errors.New("lf remote needs a terminal: every command must be confirmed by a person at this machine")
			}
			cfg, err := config.Load("")
			if err != nil {
				return fmt.Errorf("load config: %w", err)
			}
			key, err := cloud.ResolveAPIKey(cfg)
			if err != nil {
				return err
			}
			db, err := storage.Open(&storage.Options{})
			if err != nil {
				return fmt.Errorf("open storage: %w", err)
			}
			defer storage.Close()

			ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
			defer stop()
			deviceID, err := lfsync.GetDeviceID(ctx, db)
			if err != nil {
				return err
			}

			w := remote.NewWorker(remote.NewClient(cloud.ResolveBaseURL(cfg), key), deviceID)
			w.Confirm = terminalConfirm(os.Stdin, os.Stdout)
			w.Out = os.Stdout
			fmt.Printf("Waiting for commands from the dashboard (device %s). Ctrl+C to stop.\n", deviceID)
			w.Run(ctx)
			return nil
		},
	}
}

// terminalConfirm asks y/N on the terminal before a remote command runs.
// Only y or yes runs it; a cancelled context refuses.
func terminalConfirm(in io.Reader, out io.Writer) func(context.Context, *remote.Command) bool {
	lines := make(chan string)
	go func() {
		s := bufio.NewScanner(in)
		for s.Scan() {
			lines <- s.Text()
		}
		close(lines)
	}()
	return func(ctx context.Context, c *remote.Command) bool {
		fmt.Fprintln(out, "\nThe dashboard wants to run on this machine:")
		fmt.Fprintf(out, "  $ %s\n", c.Command)
		if c.Cwd != "" {
			fmt.Fprintf(out, "  in %s\n", c.Cwd)
		}
		fmt.Fprint(out, "Run it? [y/N] ")
		select {
		case line, ok := <-lines:
			answer := strings.ToLower(strings.TrimSpace(line))
			return ok && (answer == "y" || answer == "yes")
		case <-ctx.Done():
			return false
		}
	}
}
