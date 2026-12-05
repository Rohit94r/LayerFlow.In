package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/tools"
)

// Status is the truthful end state of a run (also stored on the session).
type Status string

const (
	StatusRunning          Status = "running"
	StatusAwaitingApproval Status = "awaiting_approval"
	StatusCompleted        Status = "completed"
	StatusFailed           Status = "failed"
	StatusBlocked          Status = "blocked"
	StatusCancelled        Status = "cancelled"
)

// DefaultMaxAttempts bounds the repair attempts after a failing test run.
const DefaultMaxAttempts = 3

// maxFailureOutput bounds the test output fed back to the model (the end of
// the output, where failures usually are).
const maxFailureOutput = 8000

// TestRun is the outcome of running the test command once.
type TestRun struct {
	Passed  bool
	Blocked bool   // could not run: denied, or refused non-interactively
	Output  string // combined output (or the refusal)
}

// Verifier runs the project's tests after a Build-mode run changed files and
// feeds failures back to the model for a bounded number of repair attempts.
type Verifier struct {
	Command     string
	MaxAttempts int // repair attempts after the first failure (0: DefaultMaxAttempts)
	// Run executes the test command. nil: run_command through the agent's
	// approver, like any command the model proposes.
	Run func(ctx context.Context, command string) TestRun
}

// VerifyEvent reports one test run.
type VerifyEvent struct {
	Attempt     int // 1-based test run number
	MaxAttempts int
	Command     string
	Run         TestRun
	// Repair is the message sent to the model to fix the failure ("" when
	// the loop stops here).
	Repair string
}

// Outcome is how a task ended.
type Outcome struct {
	Status       Status
	Verified     bool // the test command ran and passed
	TestCommand  string
	TestRuns     int
	Repairs      int
	FilesChanged []string
	Detail       string
}

func (o Outcome) String() string {
	if o.Detail == "" {
		return string(o.Status)
	}
	return string(o.Status) + " — " + o.Detail
}

// RunTask runs the agent like Run and then, in Build mode with a Verifier and
// changed files, runs the tests and lets the model repair failures, within
// Verify.MaxAttempts and the agent's total step budget. err is the agent's
// own error (provider failure, cancel); the outcome is always set.
func (a *Agent) RunTask(ctx context.Context, msgs []cloud.Message, h Handlers) ([]cloud.Message, Outcome, error) {
	if h.OnStatus == nil {
		return a.runTask(ctx, msgs, h)
	}
	h.OnStatus(StatusRunning)
	ctx = tools.WithApprovalObserver(ctx, func(waiting bool) {
		if waiting {
			h.OnStatus(StatusAwaitingApproval)
		} else {
			h.OnStatus(StatusRunning)
		}
	})
	added, out, err := a.runTask(ctx, msgs, h)
	h.OnStatus(out.Status)
	return added, out, err
}

func (a *Agent) runTask(ctx context.Context, msgs []cloud.Message, h Handlers) ([]cloud.Message, Outcome, error) {
	changed := map[string]bool{}
	writes := 0
	inner := h
	inner.OnToolResult = func(call cloud.ToolCall, res tools.CallResult) {
		if res.Change != nil {
			changed[res.Change.Path] = true
			writes++
		}
		if h.OnToolResult != nil {
			h.OnToolResult(call, res)
		}
	}
	files := func() []string {
		out := make([]string, 0, len(changed))
		for p := range changed {
			out = append(out, p)
		}
		sort.Strings(out)
		return out
	}

	budget := a.maxSteps()
	added, used, err := a.run(ctx, msgs, inner, budget)
	budget -= used
	if err != nil {
		return added, endOnError(ctx, err, files()), err
	}
	out := Outcome{Status: StatusCompleted, FilesChanged: files()}
	switch {
	case a.Mode == tools.ModePlan:
		return added, out, nil
	case len(changed) == 0:
		out.Detail = "no files changed"
		return added, out, nil
	case a.Verify == nil || strings.TrimSpace(a.Verify.Command) == "":
		out.Detail = "not verified: no test command (set test_command in .layerflow/config.yaml)"
		return added, out, nil
	}

	v := a.Verify
	out.TestCommand = v.Command
	maxRepairs := v.MaxAttempts
	if maxRepairs <= 0 {
		maxRepairs = DefaultMaxAttempts
	}
	runTests := v.Run
	if runTests == nil {
		runTests = a.runTestsWithApproval
	}
	convo := append(append([]cloud.Message{}, msgs...), added...)

	for attempt := 1; ; attempt++ {
		tr := runTests(ctx, v.Command)
		out.TestRuns = attempt
		ev := VerifyEvent{Attempt: attempt, MaxAttempts: maxRepairs + 1, Command: v.Command, Run: tr}
		switch {
		case ctx.Err() != nil:
			out.Status, out.Detail = StatusCancelled, "cancelled while running the tests"
		case tr.Blocked:
			out.Status, out.Detail = StatusBlocked, "the test command could not run: "+firstLine(tr.Output)
		case tr.Passed:
			out.Verified = true
			out.Detail = fmt.Sprintf("tests pass (%s)", v.Command)
		case out.Repairs >= maxRepairs:
			out.Status, out.Detail = StatusFailed, fmt.Sprintf("tests still failing after %d repair attempt(s) (%s)", out.Repairs, v.Command)
		case budget <= 0:
			out.Status, out.Detail = StatusFailed, fmt.Sprintf("tests still failing; the step budget is used up (%s)", v.Command)
		default:
			ev.Repair = repairPrompt(v.Command, tr.Output, out.Repairs+1, maxRepairs)
		}
		if h.OnVerify != nil {
			h.OnVerify(ev)
		}
		if ev.Repair == "" {
			out.FilesChanged = files()
			if out.Status == StatusCancelled {
				return added, out, ctx.Err()
			}
			return added, out, nil
		}

		out.Repairs++
		repair := cloud.Message{Role: "user", Content: ev.Repair}
		added = append(added, repair)
		convo = append(convo, repair)
		before := writes
		more, used, err := a.run(ctx, convo, inner, budget)
		budget -= used
		added = append(added, more...)
		convo = append(convo, more...)
		if err != nil {
			return added, endOnError(ctx, err, files()), err
		}
		if writes == before {
			out.Status, out.Detail = StatusFailed, fmt.Sprintf("tests still failing and the agent made no further changes (%s)", v.Command)
			out.FilesChanged = files()
			return added, out, nil
		}
	}
}

func endOnError(ctx context.Context, err error, files []string) Outcome {
	if ctx.Err() != nil || errors.Is(err, context.Canceled) {
		return Outcome{Status: StatusCancelled, FilesChanged: files, Detail: "cancelled by the user"}
	}
	if errors.Is(err, ErrMaxSteps) {
		return Outcome{Status: StatusFailed, FilesChanged: files, Detail: "stopped: the step budget is used up"}
	}
	return Outcome{Status: StatusFailed, FilesChanged: files, Detail: firstLine(err.Error())}
}

// runTestsWithApproval runs the test command as a run_command call: the user
// approves it like any other command (or --yes does).
func (a *Agent) runTestsWithApproval(ctx context.Context, command string) TestRun {
	args, _ := json.Marshal(map[string]any{"command": command, "timeout": 600})
	res := tools.ExecuteWith(ctx, "run_command", string(args), a.Root, a.Approver, tools.Options{Mode: a.Mode})
	a.audit("run_command", string(args), res)
	return TestRun{Passed: !res.IsError, Blocked: res.Denied, Output: res.Content}
}

func repairPrompt(command, output string, attempt, max int) string {
	if len(output) > maxFailureOutput {
		output = fmt.Sprintf("[… %d earlier bytes cut …]\n", len(output)-maxFailureOutput) + output[len(output)-maxFailureOutput:]
	}
	return fmt.Sprintf("The tests failed after your changes (repair attempt %d of %d).\n\nCommand: %s\nOutput:\n```\n%s\n```\n\n"+
		"Find the cause and fix the code so these tests pass. Do not delete, skip or weaken tests to make them pass; "+
		"if a test itself is wrong, explain why instead of changing it. When you are done, reply with a short summary.",
		attempt, max, command, strings.TrimRight(output, "\n"))
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if len(s) > 200 {
		s = s[:200] + "…"
	}
	return s
}

// ResolveTestCommand returns the configured test command, or one detected
// from the project's manifests, or "".
func ResolveTestCommand(configured, root string) string {
	if c := strings.TrimSpace(configured); c != "" {
		return c
	}
	return DetectTestCommand(root)
}

// DetectTestCommand guesses the test command from manifests in root:
// package.json "test" script (npm, pnpm, yarn or bun by lockfile), go.mod,
// Cargo.toml, then pytest configuration.
func DetectTestCommand(root string) string {
	exists := func(name string) bool {
		_, err := os.Stat(filepath.Join(root, name))
		return err == nil
	}
	if data, err := os.ReadFile(filepath.Join(root, "package.json")); err == nil {
		var pkg struct {
			Scripts map[string]string `json:"scripts"`
		}
		if json.Unmarshal(data, &pkg) == nil {
			if t := strings.TrimSpace(pkg.Scripts["test"]); t != "" && !strings.Contains(t, "no test specified") {
				switch {
				case exists("pnpm-lock.yaml"):
					return "pnpm test"
				case exists("yarn.lock"):
					return "yarn test"
				case exists("bun.lockb"), exists("bun.lock"):
					return "bun run test"
				}
				return "npm test"
			}
		}
	}
	if exists("go.mod") {
		return "go test ./..."
	}
	if exists("Cargo.toml") {
		return "cargo test"
	}
	if exists("pytest.ini") || exists("conftest.py") {
		return "pytest"
	}
	for _, f := range []string{"pyproject.toml", "setup.cfg", "tox.ini"} {
		if data, err := os.ReadFile(filepath.Join(root, f)); err == nil && strings.Contains(string(data), "pytest") {
			return "pytest"
		}
	}
	return ""
}
