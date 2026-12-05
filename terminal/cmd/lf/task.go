package main

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/google/uuid"
	"github.com/spf13/cobra"

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/link"
	"github.com/layerflow/terminal/internal/storage"
	lfsync "github.com/layerflow/terminal/internal/sync"
	"github.com/layerflow/terminal/internal/taskrun"
	"github.com/layerflow/terminal/internal/tools"
	ui "github.com/layerflow/terminal/internal/ui"
)

// activeTaskStatuses are the statuses of a task this device is working on.
var activeTaskStatuses = []string{cloud.TaskAccepted, cloud.TaskInProgress, cloud.TaskAwaitingApproval, cloud.TaskBlocked}

// taskEnv is what the task commands need: the API client, this device's
// identity and the project link.
type taskEnv struct {
	cfg      *config.Config
	client   *cloud.Client
	db       *sql.DB
	deviceID string
	link     *link.Link
	root     string
	baseURL  string
	key      string
}

func (e *taskEnv) projectID() string {
	if e.link == nil {
		return ""
	}
	return e.link.ProjectID
}

func (e *taskEnv) sender() *taskrun.Sender {
	return taskrun.NewSender(e.client, taskrun.NewSpool(e.db), e.deviceID)
}

func openTaskEnv() (*taskEnv, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return nil, err
	}
	l, root, err := link.Find(cwd)
	if err != nil {
		return nil, err
	}
	cfg, err := config.Load(root)
	if err != nil {
		return nil, fmt.Errorf("load config: %w", err)
	}
	key, err := cloud.ResolveAPIKey(cfg)
	if err != nil {
		return nil, fmt.Errorf("tasks need a LayerFlow API key: %w", err)
	}
	db, err := storage.Open(&storage.Options{})
	if err != nil {
		return nil, fmt.Errorf("open storage: %w", err)
	}
	dev, err := lfsync.GetDeviceID(context.Background(), db)
	if err != nil {
		return nil, err
	}
	base := cloud.ResolveBaseURL(cfg)
	return &taskEnv{cfg: cfg, client: cloud.NewClient(base, key), db: db, deviceID: dev, link: l, root: root, baseURL: base, key: key}, nil
}

// flushTaskOutbox sends spooled task events. Quiet: a failure just leaves
// them queued for the next run or `lf task sync`.
func flushTaskOutbox(ctx context.Context, e *agentEnv) {
	if e.db == nil || e.client == nil {
		return
	}
	spool := taskrun.NewSpool(e.db)
	if n, err := spool.Count(ctx); err != nil || n == 0 {
		return
	}
	dev, err := lfsync.GetDeviceID(ctx, e.db)
	if err != nil {
		return
	}
	if res := taskrun.NewSender(e.client, spool, dev).Flush(ctx); res.Err != nil {
		slog.Warn("task outbox flush", "err", res.Err)
	}
}

// ensureEnrolled makes sure the server knows this device (the sync handshake
// enrolls it); accepting a task needs that.
func (e *taskEnv) ensureEnrolled(ctx context.Context) error {
	wm, _ := lfsync.GetWatermark(ctx, e.db)
	if _, err := lfsync.NewHTTPClientWithKey(e.baseURL, e.key).Start(ctx, e.deviceID, wm); err != nil {
		return fmt.Errorf("enroll this device: %w", err)
	}
	return nil
}

// ── commands ──────────────────────────────────────────────────────────────

func newTasksCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "tasks",
		Short: "List tasks offered to this project, and the ones this device is working on",
		Long: `List the tasks offered from the web chat for the linked project, plus the
tasks this device accepted that are still open. Accept one with
lf task accept <id>; nothing is ever started without that.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			e, err := openTaskEnv()
			if err != nil {
				return err
			}
			defer storage.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			return listTasks(ctx, e, cmd.OutOrStdout(), time.Now())
		},
	}
}

func listTasks(ctx context.Context, e *taskEnv, out io.Writer, now time.Time) error {
	offers, err := e.client.ListTaskOffers(ctx, e.projectID())
	if err != nil {
		return err
	}
	var mine []cloud.Task
	if active, err := e.client.ListTasks(ctx, activeTaskStatuses, 50); err == nil {
		for _, t := range active {
			if t.DeviceID != nil && *t.DeviceID == e.deviceID && (e.projectID() == "" || t.ProjectID == e.projectID()) {
				mine = append(mine, t)
			}
		}
	}
	if n, _ := taskrun.NewSpool(e.db).Count(ctx); n > 0 {
		defer fmt.Fprintf(out, "\n%d task event(s) waiting to be sent: run `lf task sync`.\n", n)
	}
	if len(offers) == 0 && len(mine) == 0 {
		fmt.Fprintln(out, "No tasks offered. Offer a plan from the web chat, then run `lf tasks` again.")
		return nil
	}
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tSTATUS\tAGE\tTITLE")
	for _, t := range append(offers, mine...) {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", t.ID, t.Status, age(t.CreatedAt, now), shorten(t.Title, 70))
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	if len(offers) > 0 {
		fmt.Fprintln(out, "\nSee one with `lf task show <id>`, start it with `lf task accept <id>`.")
	}
	return nil
}

// age renders an RFC 3339 timestamp as "5m", "3h", "2d".
func age(ts string, now time.Time) string {
	t, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return "?"
	}
	d := now.Sub(t)
	switch {
	case d < time.Minute:
		return "now"
	case d < time.Hour:
		return fmt.Sprintf("%dm", int(d.Minutes()))
	case d < 48*time.Hour:
		return fmt.Sprintf("%dh", int(d.Hours()))
	}
	return fmt.Sprintf("%dd", int(d.Hours()/24))
}

func newTaskCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "task",
		Short: "Show, accept, cancel or sync tasks from the web chat",
		Long: `Tasks are plans handed over from the web chat. Accept one on this device and
the agent works on it in Build mode while progress (files changed, tests,
cost, status) is reported back to the project page.`,
	}
	cmd.AddCommand(newTaskShowCmd(), newTaskAcceptCmd(), newTaskCancelCmd(), newTaskSyncCmd())
	return cmd
}

func newTaskShowCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "show <id>",
		Short: "Show a task's requirements, proposed files, acceptance tests and recent events",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			e, err := openTaskEnv()
			if err != nil {
				return err
			}
			defer storage.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			t, events, err := e.client.GetTask(ctx, args[0])
			if err != nil {
				return err
			}
			printTask(cmd.OutOrStdout(), t, events, time.Now())
			return nil
		},
	}
}

func printTask(w io.Writer, t *cloud.Task, events []cloud.TaskEvent, now time.Time) {
	fmt.Fprintf(w, "%s\n  id %s · %s · version %d · offered %s ago\n", t.Title, t.ID, t.Status, t.Version, age(t.CreatedAt, now))
	if t.Requirements != "" {
		fmt.Fprintf(w, "\nRequirements\n%s\n", indent(t.Requirements))
	}
	if len(t.ProposedFiles) > 0 {
		fmt.Fprintln(w, "\nProposed files")
		for _, f := range t.ProposedFiles {
			if f.Reason != "" {
				fmt.Fprintf(w, "  %s — %s\n", f.Path, f.Reason)
			} else {
				fmt.Fprintf(w, "  %s\n", f.Path)
			}
		}
	}
	if len(t.AcceptanceTests) > 0 {
		fmt.Fprintln(w, "\nAcceptance tests")
		for _, a := range t.AcceptanceTests {
			fmt.Fprintf(w, "  - %s\n", a)
		}
	}
	if len(t.FilesChanged) > 0 {
		fmt.Fprintln(w, "\nFiles changed")
		for _, f := range t.FilesChanged {
			fmt.Fprintf(w, "  %-9s %s (+%d -%d)\n", f.Status, f.Path, f.Additions, f.Deletions)
		}
	}
	if len(events) > 0 {
		fmt.Fprintln(w, "\nRecent events")
		from := max(0, len(events)-10)
		for _, ev := range events[from:] {
			line := ev.Type
			if ev.Status != nil {
				line += " → " + *ev.Status
			}
			if ev.Summary != nil && *ev.Summary != "" {
				line += ": " + shorten(*ev.Summary, 100)
			}
			fmt.Fprintf(w, "  %s  %s\n", ev.CreatedAt, line)
		}
	}
}

func indent(s string) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	for i, l := range lines {
		lines[i] = "  " + l
	}
	return strings.Join(lines, "\n")
}

func newTaskSyncCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "sync",
		Short: "Send task events that could not be delivered earlier",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			e, err := openTaskEnv()
			if err != nil {
				return err
			}
			defer storage.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			return syncTaskEvents(ctx, e, cmd.OutOrStdout())
		},
	}
}

func syncTaskEvents(ctx context.Context, e *taskEnv, out io.Writer) error {
	spool := taskrun.NewSpool(e.db)
	if n, _ := spool.Count(ctx); n == 0 {
		fmt.Fprintln(out, "No task events waiting.")
		return nil
	}
	res := e.sender().Flush(ctx)
	fmt.Fprintf(out, "Sent %d task event(s) (%d already on the server).\n", res.Sent, res.Duplicate)
	for _, d := range res.Dropped {
		fmt.Fprintf(out, "  dropped (the server will not take it): %s\n", d)
	}
	if res.Err != nil {
		return fmt.Errorf("%d event(s) still waiting: %w", res.Remaining, res.Err)
	}
	return nil
}

func newTaskCancelCmd() *cobra.Command {
	var reason string
	cmd := &cobra.Command{
		Use:   "cancel <id>",
		Short: "Cancel a task",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			e, err := openTaskEnv()
			if err != nil {
				return err
			}
			defer storage.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			return cancelTask(ctx, e, args[0], reason, cmd.OutOrStdout())
		},
	}
	cmd.Flags().StringVar(&reason, "reason", "", "Why the task is cancelled (shown on the project page)")
	return cmd
}

func cancelTask(ctx context.Context, e *taskEnv, id, reason string, out io.Writer) error {
	t, err := e.client.CancelTask(ctx, id, e.deviceID, reason, 0)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "Task %s is now %s.\n", t.ID, t.Status)
	return nil
}

type taskAcceptOptions struct {
	id       string
	yes      bool
	headless bool
	model    string
}

func newTaskAcceptCmd() *cobra.Command {
	var o taskAcceptOptions
	cmd := &cobra.Command{
		Use:   "accept <id>",
		Short: "Accept a task on this device and run the agent on it in Build mode",
		Long: `Show the task, ask for confirmation, accept it for this device and start
the agent in Build mode with the task's title, requirements, proposed files
and acceptance tests as its prompt. Writes and commands still need your
approval. Progress (files changed, tests, cost, final status) is reported to
the project page; events that cannot be delivered are kept and sent later
(lf task sync).

If the task lists test commands and no test_command is configured, they
become the verify command (still run through approvals).`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			o.id = args[0]
			return runTaskAccept(o, cmd.OutOrStdout(), cmd.ErrOrStderr())
		},
	}
	cmd.Flags().BoolVar(&o.yes, "yes", false, "Do not ask before accepting (writes and commands are still approved as usual)")
	cmd.Flags().BoolVarP(&o.headless, "headless", "p", false, "Run without the TUI and print the agent's progress")
	cmd.Flags().StringVarP(&o.model, "model", "m", "", "Model to use (overrides config)")
	return cmd
}

// taskPrompt is the first message the agent gets.
func taskPrompt(t *cloud.Task) string {
	var b strings.Builder
	fmt.Fprintf(&b, "You are working on a task handed over from the LayerFlow web chat. Implement it in this project, in Build mode.\n\nTask: %s\n", t.Title)
	if strings.TrimSpace(t.Requirements) != "" {
		fmt.Fprintf(&b, "\nRequirements:\n%s\n", strings.TrimSpace(t.Requirements))
	}
	if len(t.ProposedFiles) > 0 {
		b.WriteString("\nProposed files (a plan, not a limit):\n")
		for _, f := range t.ProposedFiles {
			if f.Reason != "" {
				fmt.Fprintf(&b, "- %s — %s\n", f.Path, f.Reason)
			} else {
				fmt.Fprintf(&b, "- %s\n", f.Path)
			}
		}
	}
	if len(t.AcceptanceTests) > 0 {
		b.WriteString("\nAcceptance tests (the work is done when these pass):\n")
		for _, a := range t.AcceptanceTests {
			fmt.Fprintf(&b, "- %s\n", a)
		}
	}
	b.WriteString("\nRead the relevant code first, make the changes, and finish with a short summary of what changed and what is left, if anything.")
	return b.String()
}

var testRunners = map[string]bool{
	"go": true, "npm": true, "pnpm": true, "yarn": true, "bun": true, "npx": true, "pytest": true,
	"cargo": true, "make": true, "mvn": true, "gradle": true, "dotnet": true, "python": true,
	"python3": true, "bundle": true, "rspec": true, "mix": true, "deno": true, "vitest": true, "jest": true,
}

// acceptanceCommands extracts the runnable commands from a task's acceptance
// tests: entries in backticks, or entries that start with a known test runner.
func acceptanceCommands(tests []string) []string {
	var out []string
	for _, raw := range tests {
		s := strings.TrimSpace(raw)
		if i := strings.IndexByte(s, '`'); i >= 0 {
			if j := strings.IndexByte(s[i+1:], '`'); j > 0 {
				s = strings.TrimSpace(s[i+1 : i+1+j])
			}
		}
		s = strings.TrimSpace(strings.TrimPrefix(s, "$"))
		fields := strings.Fields(s)
		if len(fields) == 0 || !(testRunners[fields[0]] || strings.HasPrefix(fields[0], "./")) {
			continue
		}
		out = append(out, s)
	}
	return out
}

// taskVerifyCommand picks the verify command: test_command from config wins,
// then the task's own commands, then whatever was detected from the project.
func taskVerifyCommand(configured string, t *cloud.Task, detected string) string {
	if strings.TrimSpace(configured) != "" {
		return strings.TrimSpace(configured)
	}
	if cmds := acceptanceCommands(t.AcceptanceTests); len(cmds) > 0 {
		return strings.Join(cmds, " && ")
	}
	return detected
}

func confirm(in io.Reader, out io.Writer, question string) bool {
	fmt.Fprint(out, question+" [y/N] ")
	line, _ := bufio.NewReader(in).ReadString('\n')
	switch strings.ToLower(strings.TrimSpace(line)) {
	case "y", "yes":
		return true
	}
	return false
}

// resumable reports whether this device already holds the task.
func (e *taskEnv) resumable(t *cloud.Task) bool {
	if t.DeviceID == nil || *t.DeviceID != e.deviceID {
		return false
	}
	for _, s := range activeTaskStatuses {
		if t.Status == s {
			return true
		}
	}
	return false
}

// acceptTask confirms (unless yes), enrolls the device and accepts the task.
// It returns the accepted task; an already accepted task of this device is
// resumed without another accept call.
func acceptTask(ctx context.Context, e *taskEnv, id string, yes bool, in io.Reader, out io.Writer) (*cloud.Task, error) {
	t, _, err := e.client.GetTask(ctx, id)
	if err != nil {
		return nil, err
	}
	resume := e.resumable(t)
	if t.Status != cloud.TaskOffered && !resume {
		return nil, fmt.Errorf("task %s is %s, not offered", t.ID, t.Status)
	}
	if e.projectID() != "" && t.ProjectID != e.projectID() {
		return nil, fmt.Errorf("task %s belongs to another project than the one linked here", t.ID)
	}
	printTask(out, t, nil, time.Now())
	if !yes {
		q := "\nAccept this task and start working on it on this device?"
		if resume {
			q = "\nThis device already holds the task. Continue working on it?"
		}
		if !confirm(in, out, q) {
			return nil, errors.New("not accepted")
		}
	}
	if resume {
		return t, nil
	}
	if err := e.ensureEnrolled(ctx); err != nil {
		return nil, err
	}
	accepted, err := e.client.AcceptTask(ctx, t.ID, e.deviceID, t.Version)
	if err != nil {
		return nil, err
	}
	fmt.Fprintf(out, "Accepted task %s.\n", accepted.ID)
	return accepted, nil
}

func runTaskAccept(o taskAcceptOptions, out, info io.Writer) error {
	e, err := openTaskEnv()
	if err != nil {
		return err
	}
	defer storage.Close()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	actx, cancelAccept := context.WithTimeout(ctx, 60*time.Second)
	t, err := acceptTask(actx, e, o.id, o.yes, os.Stdin, out)
	cancelAccept()
	if err != nil {
		return err
	}
	return runAcceptedTask(ctx, e, t, o, out, info)
}

// runAcceptedTask runs the agent on an accepted task and reports to the API.
func runAcceptedTask(ctx context.Context, e *taskEnv, t *cloud.Task, o taskAcceptOptions, out, info io.Writer) error {
	sender := e.sender()
	sender.SetVersion(t.ID, t.Version)
	// Events left over from an earlier run first, so they arrive in order.
	if res := sender.Flush(ctx); res.Err != nil {
		fmt.Fprintf(info, "  (could not send earlier task events yet: %v)\n", res.Err)
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	rep := taskrun.NewReporter(sender, t.ID, uuid.New().String(), "")
	rep.OnClosed = func() {
		fmt.Fprintln(info, "  (the task was closed on the server; stopping)")
		cancel()
	}

	env, err := openAgentEnv(runCtx, o.model, "", info)
	if err != nil {
		return err
	}
	defer env.close()
	if env.client == nil {
		return errors.New("no credentials: run `lf login` or set LF_API_KEY")
	}
	verifyCmd := taskVerifyCommand(env.cfg.TestCommand, t, env.testCommand)
	prompt := taskPrompt(t)

	if !o.headless {
		st := env.backendState()
		st.Mode = tools.ModeBuild
		st.TestCommand = verifyCmd
		st.InitialPrompt = prompt
		st.Observer = rep.Handlers()
		st.OnRunStart = func(sessionID, _ string) {
			rep.SetSession(sessionID)
			rep.Start("started on this device")
		}
		st.OnRunEnd = func(_, _ string, o agent.Outcome, err error) { rep.Finish(o, err) }
		return ui.Run(buildVersion, st)
	}

	approver := &tools.Approver{Policy: tools.PolicyFromConfig(env.cfg.Permissions)}
	if isTerminal(os.Stdin) {
		approver.Prompt = terminalApproval(os.Stdin, info)
	}
	runErr := runTaskHeadless(runCtx, env, rep, t, verifyCmd, nil, approver, out, info)
	if n, _ := sender.Spool.Count(context.Background()); n > 0 {
		fmt.Fprintf(info, "  (%d task event(s) could not be delivered; `lf task sync` sends them)\n", n)
	}
	return runErr
}

// runTaskHeadless runs the agent on the task without the TUI, reporting
// through rep. verifyRun replaces the approved test command run (tests only).
func runTaskHeadless(ctx context.Context, env *agentEnv, rep *taskrun.Reporter, t *cloud.Task, verifyCmd string,
	verifyRun func(context.Context, string) agent.TestRun, approver *tools.Approver, out, info io.Writer) error {
	run := headlessRun{query: taskPrompt(t), title: t.Title, mode: tools.ModeBuild, observer: rep.Handlers()}
	if verifyCmd != "" {
		run.verify = &agent.Verifier{Command: verifyCmd, MaxAttempts: env.cfg.TestMaxAttempts, Run: verifyRun}
	}
	run.begin = func(sessionID, _ string) {
		rep.SetSession(sessionID)
		rep.Start("started on this device")
	}
	run.end = func(o agent.Outcome, err error) { rep.Finish(o, err) }
	return runHeadless(ctx, env, approver, run, out, info)
}
