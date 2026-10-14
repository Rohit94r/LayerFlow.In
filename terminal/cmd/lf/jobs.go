package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"text/tabwriter"

	"github.com/spf13/cobra"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
)

// newJobsCmd creates the `lf jobs` command.
//
// This is the third leg of the product. `lf chat` already picks up the
// workspace's open job (attachJob in chat.go) so the terminal continues the
// thread the user was reading in the browser. What was missing was the ability
// to SEE it — this command shows the job, its budget, and anything waiting on a
// human, which is what makes the terminal a real second surface rather than a
// separate chat client.
func newJobsCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "jobs [id]",
		Short: "Show your agent runs",
		Long: `Show the workspace's open agent job: its state, budget spent, the
shared blackboard, and any approval waiting on you.

With no argument, shows the job you are already attached to. With an id, shows
that job.

This is the same job 'lf chat' continues — starting a run in the browser and
then working on it here is one thread, not two.`,
		RunE: func(cmd *cobra.Command, args []string) error {
			asJSON, _ := cmd.Flags().GetBool("json")
			explicit := ""
			if len(args) > 0 {
				explicit = strings.TrimSpace(args[0])
			}
			return runJobs(explicit, asJSON)
		},
	}

	cmd.Flags().Bool("json", false, "Emit machine-readable JSON")

	return cmd
}

func runJobs(explicit string, asJSON bool) error {
	cfg, err := config.Load("")
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}

	ctx := context.Background()
	c := cloud.NewClient(cloud.ResolveBaseURL(cfg), mustAPIKey(cfg))

	jobID := explicit
	if jobID == "" {
		job, err := c.GetActiveJob(ctx)
		if err != nil {
			return fmt.Errorf("%w (run 'lf doctor' to check connectivity)", err)
		}
		if job == nil || strings.TrimSpace(job.ID) == "" {
			if asJSON {
				return json.NewEncoder(os.Stdout).Encode(map[string]any{"job": nil})
			}
			fmt.Println("No open job in this workspace.")
			fmt.Println("Start one in the browser, or keep chatting — 'lf chat' picks it up automatically.")
			return nil
		}
		jobID = job.ID
	}

	jobCtx, err := c.GetJobContext(ctx, jobID)
	if err != nil {
		return err
	}

	approvals, pending, aerr := c.ListApprovals(ctx, jobID, "")
	if aerr != nil {
		// Approvals are a bonus on top of the job, not the point of the
		// command — a job still means something without them.
		approvals, pending = nil, nil
	}

	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]any{
			"job": jobCtx.Job, "blackboard": jobCtx.Blackboard,
			"budget": jobCtx.Budget, "approvals": approvals, "pending": pending,
		})
	}

	w := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)

	fmt.Fprintf(w, "JOB\t%s\n", jobCtx.Job.ID)
	fmt.Fprintf(w, "title\t%s\n", jobCtx.Job.Title)
	if jobCtx.Job.Objective != "" {
		fmt.Fprintf(w, "goal\t%s\n", jobCtx.Job.Objective)
	}
	fmt.Fprintf(w, "state\t%s\n", jobCtx.Job.State)
	if jobCtx.Job.Origin != "" {
		fmt.Fprintf(w, "origin\t%s\n", jobCtx.Job.Origin)
	}

	if jobCtx.Budget.BudgetMicro > 0 || jobCtx.Budget.SpentMicro > 0 {
		fmt.Fprintf(w, "budget\t$%.4f spent of $%.2f\n",
			float64(jobCtx.Budget.SpentMicro)/1e6, float64(jobCtx.Budget.BudgetMicro)/1e6)
	}
	w.Flush()

	// The approval gate is the thing that actually blocks a run, so it goes
	// first and says what to do about it.
	if pending != nil {
		fmt.Println()
		fmt.Println("WAITING ON YOU")
		fmt.Fprintf(os.Stdout, "  %s\n", pending.Title)
		fmt.Println()
		fmt.Println("  approve it:  lf approve " + jobID)
		fmt.Println("  reject it:   lf reject  " + jobID + " --note \"why\"")
	}

	if len(jobCtx.Blackboard) > 0 {
		fmt.Println()
		fmt.Println("BLACKBOARD")
		// Newest last on screen: the last thing written is the state a step
		// would pick up next.
		for i := len(jobCtx.Blackboard) - 1; i >= 0; i-- {
			e := jobCtx.Blackboard[i]
			fmt.Fprintf(os.Stdout, "  v%d  %-18s  %s\n", e.Version, truncate(e.Key, 18), truncate(e.Key, 60))
		}
	}

	if len(approvals) > 1 {
		fmt.Println()
		fmt.Println("DECIDED")
		for _, a := range approvals {
			if a.Status == "pending" {
				continue
			}
			fmt.Fprintf(os.Stdout, "  %-9s %s\n", a.Status, truncate(a.Title, 60))
		}
	}

	return nil
}

func newApproveCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "approve [id]",
		Short: "Approve a step waiting on you",
		Long: `Approve the step a job is blocked on and let it continue.

Same gate as the Approve button in the browser — the job does not care which
one you press. Use --no-resume to clear several gates before paying for one
run.`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			note, _ := cmd.Flags().GetString("note")
			resume, _ := cmd.Flags().GetBool("resume")
			explicit := ""
			if len(args) > 0 {
				explicit = strings.TrimSpace(args[0])
			}
			return decideGate(explicit, "approved", note, resume)
		},
	}
	cmd.Flags().String("note", "", "Note recorded with the decision")
	cmd.Flags().Bool("resume", true, "Kick the orchestrator straight away")
	return cmd
}

func newRejectCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "reject [id]",
		Short: "Reject a step waiting on you",
		Long: `Reject the step a job is blocked on. A note is required — a
rejection nobody can act on is not a decision.`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			note, _ := cmd.Flags().GetString("note")
			resume, _ := cmd.Flags().GetBool("resume")
			explicit := ""
			if len(args) > 0 {
				explicit = strings.TrimSpace(args[0])
			}
			return decideGate(explicit, "rejected", note, resume)
		},
	}
	cmd.Flags().String("note", "", "Why it was rejected (required)")
	cmd.Flags().Bool("resume", true, "Kick the orchestrator straight away")
	return cmd
}

func decideGate(explicit, decision, note string, resume bool) error {
	// A rejection with no reason cannot be acted on, so refuse it here rather
	// than storing an unusable decision.
	if decision == "rejected" && strings.TrimSpace(note) == "" {
		return fmt.Errorf("a rejection needs --note explaining why")
	}

	cfg, err := config.Load("")
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}

	ctx := context.Background()
	c := cloud.NewClient(cloud.ResolveBaseURL(cfg), mustAPIKey(cfg))

	jobID := explicit
	if jobID == "" {
		job, err := c.GetActiveJob(ctx)
		if err != nil {
			return fmt.Errorf("%w (run 'lf doctor' to check connectivity)", err)
		}
		if job == nil || strings.TrimSpace(job.ID) == "" {
			return fmt.Errorf("no open job in this workspace — nothing to %s", strings.TrimSuffix(decision, "d"))
		}
		jobID = job.ID
	}

	_, pending, err := c.ListApprovals(ctx, jobID, "pending")
	if err != nil {
		return err
	}
	if pending == nil {
		fmt.Printf("Nothing in %s is waiting on you.\n", jobID)
		return nil
	}

	out, err := c.DecideApproval(ctx, jobID, pending.ID, decision, note, resume)
	if err != nil {
		return err
	}

	fmt.Printf("%s: %s\n", strings.ToUpper(decision), jobID)
	if out != nil && out.Title != "" {
		fmt.Printf("  %s\n", out.Title)
	}
	if !resume {
		fmt.Println("  Not resumed — pass --resume, or run the job when you are ready.")
	}
	return nil
}

func truncate(s string, n int) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\n", " "))
	if len(s) <= n {
		return s
	}
	if n <= 1 {
		return s[:n]
	}
	return s[:n-1] + "…"
}

// mustAPIKey resolves the cloud key, or explains what to do instead of
// returning an empty key that would fail later as a confusing 401.
func mustAPIKey(cfg *config.Config) string {
	key, err := cloud.ResolveAPIKey(cfg)
	if err != nil || strings.TrimSpace(key) == "" {
		fmt.Fprintln(os.Stderr, "No LayerFlow API key. Run 'lf login' first.")
		os.Exit(1)
	}
	return key
}

// newTellCmd creates the `lf tell` command.
//
// This is the third leg of the loop and the one that was entirely missing:
// the terminal could look at a job and clear its gates, but there was no way to
// redirect one that was going the wrong way. `lf tell` writes the instruction
// onto the job's blackboard under the reserved `operator.instruction` key — the
// same versioned channel every step already reads — so an instruction typed
// over SSH is the same object as one typed in the browser, and a step already
// running picks up the newest version on its next turn.
func newTellCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "tell <instruction>",
		Short: "Give a running job new instructions",
		Long: `Send an instruction to the job you are attached to.

The instruction lands on the job's blackboard, so a step already running sees
it on its next turn. Use it to redirect work, narrow scope, or tell an agent to
stop chasing something that is not paying off.

  lf tell "ignore their pricing page, they have none"
  lf tell job_abc123 "just do the two biggest gaps"`,
		Args: cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			explicit := ""
			if len(args) > 1 {
				explicit = strings.TrimSpace(args[0])
				args = args[1:]
			}
			return runTell(explicit, strings.Join(args, " "))
		},
	}
	return cmd
}

func runTell(explicit, instruction string) error {
	instruction = strings.TrimSpace(instruction)
	if instruction == "" {
		return fmt.Errorf("say what the job should do")
	}

	cfg, err := config.Load("")
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	ctx := context.Background()
	c := cloud.NewClient(cloud.ResolveBaseURL(cfg), mustAPIKey(cfg))

	jobID := explicit
	if jobID == "" {
		job, err := c.GetActiveJob(ctx)
		if err != nil {
			return fmt.Errorf("%w (run 'lf doctor' to check connectivity)", err)
		}
		if job == nil || strings.TrimSpace(job.ID) == "" {
			return fmt.Errorf("no open job in this workspace to tell")
		}
		jobID = job.ID
	}

	if err := c.SendInstruction(ctx, jobID, instruction); err != nil {
		return err
	}
	fmt.Printf("Told %s:\n  %s\n", jobID, instruction)
	return nil
}
