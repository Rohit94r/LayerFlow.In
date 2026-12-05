package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/checkpoints"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/session"
	lfsync "github.com/layerflow/terminal/internal/sync"
	"github.com/layerflow/terminal/internal/tools"
	ui "github.com/layerflow/terminal/internal/ui"
	"github.com/layerflow/terminal/internal/ui/backend"
)

type chatOptions struct {
	query          string
	model          string
	provider       string
	sessionID      string
	nonInteractive bool
	yes            bool       // --yes: approve every write and command without asking
	mode           tools.Mode // --plan: read-only Plan mode
	noVerify       bool       // --no-verify: do not run the tests after changes
	forceVerify    bool       // --verify given explicitly
	continueLatest bool       // --continue / lf resume: the latest session of this project
}

// planMode is tools.ModePlan, for flag parsing.
const planMode = tools.ModePlan

// resolveContinue fills opts.sessionID with the project's latest session for
// --continue / lf resume.
func resolveContinue(ctx context.Context, env *agentEnv, opts *chatOptions) error {
	if !opts.continueLatest || opts.sessionID != "" {
		return nil
	}
	latest, err := env.store.Latest(ctx, env.root)
	if err != nil {
		return err
	}
	if latest == nil {
		return fmt.Errorf("no session to continue in %s yet", env.root)
	}
	opts.sessionID = latest.ID
	return nil
}

// runTUI opens the coding agent TUI in the current project.
func runTUI(opts chatOptions) error {
	env, err := openAgentEnv(context.Background(), opts.model, opts.provider, os.Stderr)
	if err != nil {
		return err
	}
	defer env.close()
	if err := resolveContinue(context.Background(), env, &opts); err != nil {
		return err
	}
	st := env.backendState()
	st.Mode = opts.mode
	st.InitialSession = opts.sessionID
	if opts.noVerify {
		st.TestCommand = ""
	}
	err = ui.Run(buildVersion, st)
	env.autoIndex(context.Background())
	return err
}

// runChat runs `lf chat`. Without a message it opens the TUI. With one it
// runs the agent headless: writes and commands are confirmed on the terminal,
// or — with -n — refused unless --yes was passed.
func runChat(opts chatOptions) error {
	query := strings.TrimSpace(opts.query)
	if query == "" {
		if opts.nonInteractive {
			return errors.New("non-interactive chat needs a message: lf chat -n \"your message\"")
		}
		return runTUI(opts)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	env, err := openAgentEnv(ctx, opts.model, opts.provider, os.Stderr)
	if err != nil {
		return err
	}
	defer env.close()
	if env.client == nil {
		return errors.New("no credentials: run `lf login` or set LF_API_KEY")
	}
	if err := resolveContinue(ctx, env, &opts); err != nil {
		return err
	}

	approver := &tools.Approver{Policy: tools.PolicyFromConfig(env.cfg.Permissions), AutoYes: opts.yes}
	if !opts.nonInteractive && isTerminal(os.Stdin) {
		approver.Prompt = terminalApproval(os.Stdin, os.Stderr)
	}
	run := headlessRun{sessionID: opts.sessionID, query: query, mode: opts.mode}
	if !opts.noVerify && opts.mode == tools.ModeBuild {
		if env.testCommand != "" {
			run.verify = &agent.Verifier{Command: env.testCommand, MaxAttempts: env.cfg.TestMaxAttempts}
		} else if opts.forceVerify {
			fmt.Fprintln(os.Stderr, "  (--verify: no test command found — set test_command in .layerflow/config.yaml)")
		}
	}
	err = runHeadless(ctx, env, approver, run, os.Stdout, os.Stderr)
	env.autoIndex(ctx)
	return err
}

// headlessRun is one `lf chat "message"` request.
type headlessRun struct {
	sessionID string // continue this session ("" = new)
	query     string
	mode      tools.Mode
	verify    *agent.Verifier // nil: do not run the tests
	title     string          // session title ("" = the start of the query)

	// Task runs report to the task API: observer's callbacks run alongside
	// the printing ones, begin/end bracket the run.
	observer agent.Handlers
	begin    func(sessionID, runID string)
	end      func(outcome agent.Outcome, runErr error)
}

// runHeadless runs one agent request, streams the answer to out and
// persists (and syncs) the exchange.
func runHeadless(ctx context.Context, env *agentEnv, approver *tools.Approver, run headlessRun, out, info io.Writer) error {
	sessionID, query := run.sessionID, run.query
	store := env.store
	var sess *session.Session
	var err error
	if sessionID != "" {
		if sess, err = store.Get(ctx, sessionID); err != nil {
			return fmt.Errorf("open session: %w", err)
		}
	} else {
		title := run.title
		if title == "" {
			title = query
		}
		sess = &session.Session{Title: shorten(title, 60), ProjectPath: env.root, Model: env.model}
		if err := store.Create(ctx, sess); err != nil {
			return fmt.Errorf("create session: %w", err)
		}
	}
	history, err := backend.History(ctx, store, sess.ID)
	if err != nil {
		return fmt.Errorf("load session: %w", err)
	}
	userAt := time.Now().UnixMilli()
	probe := append([]cloud.Message{{Role: "system", Content: env.systemPrompt()}}, history...)
	probe = append(probe, cloud.Message{Role: "user", Content: query})
	if agent.NeedsCompaction(probe, env.contextWindow) {
		fmt.Fprintln(info, "  (the session is long — compacting it into a summary first)")
		sum, err := backend.CompactHistory(ctx, store, env.compactor(), sess.ID, history, 0)
		if err != nil {
			fmt.Fprintf(info, "  (compaction failed, continuing with the full history: %v)\n", err)
		} else {
			history = []cloud.Message{backend.SummaryMessage(sum)}
			userAt = max(time.Now().UnixMilli(), sum.CreatedAt+1) // the new message sorts after the summary
		}
	}

	rec := env.recorder()
	userMsg := &session.Message{SessionID: sess.ID, Role: "user", Content: query, Model: env.model, CreatedAt: userAt}
	if err := store.AddMessage(ctx, userMsg); err != nil {
		return fmt.Errorf("save message: %w", err)
	}
	journal(rec, func(r *lfsync.Recorder) error {
		return r.Message(ctx, userMsg.ID, sess.ID, "user", query, "", userMsg.CreatedAt)
	})

	msgs := append([]cloud.Message{{Role: "system", Content: env.systemPrompt()}}, history...)
	msgs = append(msgs, cloud.Message{Role: "user", Content: query})

	runID := uuid.New().String()
	ag := &agent.Agent{
		Client:    env.client,
		Model:     env.model,
		Root:      env.root,
		Approver:  approver,
		ProjectID: env.projectID(),
		JobID:     env.jobID,
		Mode:      run.mode,
		Verify:    run.verify,
		// One run per lf chat invocation: lf undo reverts exactly this.
		Checkpoints: checkpoints.New(env.db).Recorder(env.root, sess.ID, runID),
		Audit:       env.auditLog(),
		SessionID:   sess.ID,
	}
	if run.mode == tools.ModePlan {
		fmt.Fprintln(info, "  (plan mode: read-only — the agent proposes a plan and changes nothing)")
	}
	var usage cloud.Usage
	obs := run.observer
	if run.begin != nil {
		run.begin(sess.ID, runID)
	}
	added, outcome, runErr := ag.RunTask(ctx, msgs, agent.Handlers{
		OnStatus: func(s agent.Status) {
			if err := store.SetStatus(context.Background(), sess.ID, string(s)); err != nil {
				slog.Warn("set session status", "err", err)
			}
			if obs.OnStatus != nil {
				obs.OnStatus(s)
			}
		},
		OnVerify: func(ev agent.VerifyEvent) {
			if obs.OnVerify != nil {
				obs.OnVerify(ev)
			}
			switch {
			case ev.Run.Passed:
				fmt.Fprintf(info, "  ✓ tests pass: %s\n", ev.Command)
			case ev.Run.Blocked:
				fmt.Fprintf(info, "  ⊘ tests not run: %s (not approved)\n", ev.Command)
			case ev.Repair != "":
				fmt.Fprintf(info, "  ✗ tests failed: %s — asking the agent to repair (run %d of at most %d)\n", ev.Command, ev.Attempt, ev.MaxAttempts)
			default:
				fmt.Fprintf(info, "  ✗ tests failed: %s\n", ev.Command)
			}
		},
		OnDelta: func(d string) { fmt.Fprint(out, d) },
		OnTurn: func(m cloud.Message, u cloud.Usage) {
			if obs.OnTurn != nil {
				obs.OnTurn(m, u)
			}
			if m.Content != "" && !strings.HasSuffix(m.Content, "\n") {
				fmt.Fprintln(out)
			}
			usage.PromptTokens += u.PromptTokens
			usage.CompletionTokens += u.CompletionTokens
			usage.CostMicro += u.CostMicro
		},
		OnToolResult: func(call cloud.ToolCall, res tools.CallResult) {
			if obs.OnToolResult != nil {
				obs.OnToolResult(call, res)
			}
			fmt.Fprintf(info, "  %s %s %s\n", resultMark(res), call.Function.Name, argSummary(call.Function.Arguments))
		},
	})

	if run.end != nil {
		run.end(outcome, runErr)
	}

	// Persist what happened, even after an error or a cancel: the transcript
	// is valid (every tool call has a result). The session's own context may
	// be cancelled by now.
	bg := context.Background()
	ts := max(time.Now().UnixMilli(), userMsg.CreatedAt+1)
	for i, m := range added {
		row := &session.Message{
			SessionID:  sess.ID,
			Role:       m.Role,
			Content:    m.Content,
			Model:      env.model,
			ToolCalls:  m.ToolCalls,
			ToolCallID: m.ToolCallID,
			CreatedAt:  ts + int64(i), // keeps the order on reload
		}
		if err := store.AddMessage(bg, row); err != nil {
			return fmt.Errorf("save message: %w", err)
		}
		if m.Role == "assistant" && m.Content != "" {
			journal(rec, func(r *lfsync.Recorder) error {
				return r.Message(bg, row.ID, sess.ID, "assistant", m.Content, env.model, row.CreatedAt)
			})
		}
	}
	sess.InputTokens += usage.PromptTokens
	sess.OutputTokens += usage.CompletionTokens
	sess.CostMicro += usage.CostMicro
	if err := store.Update(bg, sess); err != nil {
		return fmt.Errorf("update session: %w", err)
	}
	journal(rec, func(r *lfsync.Recorder) error {
		return r.Session(bg, sess.ID, sess.Title, env.model, sess.CreatedAt, sess.UpdatedAt)
	})
	env.push(bg)

	if runErr != nil {
		return runErr
	}
	fmt.Fprintf(info, "\n  [%s · %d in / %d out tokens · session %s]\n", env.model, usage.PromptTokens, usage.CompletionTokens, sess.ID)
	fmt.Fprintf(info, "  [status: %s]\n", outcome)
	if outcome.Status == agent.StatusFailed || outcome.Status == agent.StatusBlocked {
		return fmt.Errorf("run %s", outcome)
	}
	return nil
}

func journal(rec *lfsync.Recorder, f func(*lfsync.Recorder) error) {
	if rec == nil {
		return
	}
	if err := f(rec); err != nil {
		slog.Warn("sync journal", "err", err)
	}
}

func resultMark(res tools.CallResult) string {
	switch {
	case res.Denied:
		return "⊘ denied"
	case res.IsError:
		return "✗"
	}
	return "✓"
}

// argSummary shows the main argument of a tool call (path, command, pattern).
func argSummary(raw string) string {
	var args map[string]any
	_ = json.Unmarshal([]byte(raw), &args)
	for _, k := range []string{"command", "path", "pattern"} {
		if s, ok := args[k].(string); ok && s != "" {
			return shorten(s, 80)
		}
	}
	return ""
}

// terminalApproval asks on the terminal before a write or command runs.
func terminalApproval(in io.Reader, out io.Writer) func(context.Context, tools.ApprovalRequest) tools.Decision {
	r := bufio.NewReader(in)
	return func(_ context.Context, req tools.ApprovalRequest) tools.Decision {
		fmt.Fprintf(out, "\n  %s: %s\n", req.Tool, req.Description)
		if req.Warning != "" {
			fmt.Fprintf(out, "  ⚠ WARNING: %s\n", req.Warning)
		}
		if req.Risk == tools.RiskDestructive {
			fmt.Fprintln(out, "  ⚠ DESTRUCTIVE: this cannot be undone with lf undo")
		}
		if req.Command != "" {
			fmt.Fprintf(out, "    $ %s\n", req.Command)
		}
		if req.Diff != "" {
			lines := strings.Split(strings.TrimRight(req.Diff, "\n"), "\n")
			if len(lines) > 200 {
				lines = append(lines[:200], fmt.Sprintf("… %d more lines", len(lines)-200))
			}
			for _, l := range lines {
				fmt.Fprintf(out, "    %s\n", l)
			}
		}
		fmt.Fprint(out, "  Allow? [y] once · [a] for this session · [N]o: ")
		line, _ := r.ReadString('\n')
		switch strings.ToLower(strings.TrimSpace(line)) {
		case "y", "yes":
			return tools.AllowOnce
		case "a", "always":
			return tools.AllowSession
		}
		return tools.Deny
	}
}

func isTerminal(f *os.File) bool {
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

// resolveChatModel picks the effective model from a --model flag, config, or default.
func resolveChatModel(cfg *config.Config, flag string) string {
	if m := strings.TrimSpace(flag); m != "" {
		return m
	}
	if cfg != nil {
		if m := strings.TrimSpace(cfg.Model); m != "" {
			return m
		}
	}
	return cloud.DefaultModel
}

// attachJob resolves which unified job this session belongs to: only an
// explicit job id (job_id in config). It used to claim the workspace's newest
// open job on its own; work reaches the terminal only when the user accepts a
// task (`lf tasks`, `lf task accept`), never silently.
func attachJob(explicit string) string {
	return strings.TrimSpace(explicit)
}

// offerHint tells the user, in one line, that tasks wait for this project.
// It claims nothing and is silent when there are none or the server is
// unreachable.
func offerHint(ctx context.Context, c *cloud.Client, projectID string, w io.Writer) {
	if c == nil || projectID == "" {
		return
	}
	tasks, err := c.ListTaskOffers(ctx, projectID)
	if err != nil || len(tasks) == 0 {
		return
	}
	fmt.Fprintf(w, "  (%d task(s) offered for this project, run `lf tasks`)\n", len(tasks))
}

func shorten(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if n < 1 {
		return "…"
	}
	// Rune-safe truncation so multi-byte UTF-8 (CJK, emoji) never gets split.
	runes := []rune(s)
	if len(runes) <= n {
		return s
	}
	if n <= 3 {
		return string(runes[:n])
	}
	return strings.TrimSpace(string(runes[:n-1])) + "…"
}
