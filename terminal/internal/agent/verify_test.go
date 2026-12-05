package agent

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/tools"
)

// fakeRunner answers test runs from a script and records the commands.
type fakeRunner struct {
	results []TestRun
	ran     []string
}

func (f *fakeRunner) run(_ context.Context, command string) TestRun {
	f.ran = append(f.ran, command)
	r := f.results[min(len(f.ran)-1, len(f.results)-1)]
	return r
}

func writeTurn(id, path, content string) func(http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		sse(w, toolCallChunk(0, id, "write_file", `{"path":"`+path+`","content":"`+content+`"}`))
	}
}

func textTurn(s string) func(http.ResponseWriter) {
	return func(w http.ResponseWriter) { sse(w, textChunk(s)) }
}

func taskAgent(t *testing.T, gw *fakeGateway, v *Verifier) *Agent {
	t.Helper()
	srv := httptest.NewServer(gw)
	t.Cleanup(srv.Close)
	return &Agent{Client: cloud.NewClient(srv.URL, "k"), Model: "m", Root: t.TempDir(),
		Approver: &tools.Approver{AutoYes: true}, Verify: v}
}

func lastUserMessage(req map[string]any) string {
	msgs := req["messages"].([]any)
	for i := len(msgs) - 1; i >= 0; i-- {
		if m := msgs[i].(map[string]any); m["role"] == "user" {
			return m["content"].(string)
		}
	}
	return ""
}

// Changed files → tests run; a failure goes back to the model with the
// (truncated) output; the repair is re-tested; passing tests → completed.
func TestRunTaskRepairsUntilTestsPass(t *testing.T) {
	gw := &fakeGateway{t: t, turns: []func(http.ResponseWriter){
		writeTurn("c1", "calc.go", "v1"), textTurn("Done."),
		writeTurn("c2", "calc.go", "v2"), textTurn("Fixed."),
	}}
	runner := &fakeRunner{results: []TestRun{
		{Output: strings.Repeat("noise\n", 3000) + "--- FAIL: TestAdd: want 3, got 4"},
		{Passed: true, Output: "ok"},
	}}
	a := taskAgent(t, gw, &Verifier{Command: "go test ./...", Run: runner.run})
	var events []VerifyEvent
	added, out, err := a.RunTask(context.Background(), []cloud.Message{{Role: "user", Content: "add Add"}}, Handlers{
		OnVerify: func(ev VerifyEvent) { events = append(events, ev) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if out.Status != StatusCompleted || !out.Verified || out.TestRuns != 2 || out.Repairs != 1 {
		t.Fatalf("outcome = %+v", out)
	}
	if strings.Join(out.FilesChanged, ",") != "calc.go" || !strings.Contains(out.String(), "tests pass") {
		t.Errorf("outcome = %+v / %s", out, out)
	}
	repair := lastUserMessage(gw.requests[2])
	if !strings.Contains(repair, "--- FAIL: TestAdd") || !strings.Contains(repair, "go test ./...") || !strings.Contains(repair, "Do not delete, skip or weaken tests") {
		t.Errorf("repair prompt = %q", repair[max(0, len(repair)-400):])
	}
	if len(repair) > maxFailureOutput+1500 {
		t.Errorf("repair prompt not truncated: %d bytes", len(repair))
	}
	if len(events) != 2 || events[0].Repair == "" || !events[1].Run.Passed {
		t.Errorf("events = %+v", events)
	}
	// The transcript includes the repair request in order.
	var roles []string
	for _, m := range added {
		roles = append(roles, m.Role)
	}
	if strings.Join(roles, ",") != "assistant,tool,assistant,user,assistant,tool,assistant" {
		t.Errorf("transcript roles = %v", roles)
	}
}

// Tests that keep failing stop after MaxAttempts repairs: failed, truthfully.
func TestRunTaskStopsAfterMaxAttempts(t *testing.T) {
	gw := &fakeGateway{t: t, turns: []func(http.ResponseWriter){
		writeTurn("c1", "a.go", "1"), textTurn("Done."),
		writeTurn("c2", "a.go", "2"), textTurn("Try 1."),
		writeTurn("c3", "a.go", "3"), textTurn("Try 2."),
	}}
	runner := &fakeRunner{results: []TestRun{{Output: "FAIL"}}}
	a := taskAgent(t, gw, &Verifier{Command: "npm test", MaxAttempts: 2, Run: runner.run})
	_, out, err := a.RunTask(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{})
	if err != nil {
		t.Fatal(err)
	}
	if out.Status != StatusFailed || out.Verified || out.Repairs != 2 || out.TestRuns != 3 {
		t.Fatalf("outcome = %+v", out)
	}
	if !strings.Contains(out.Detail, "still failing after 2 repair attempt(s)") {
		t.Errorf("detail = %q", out.Detail)
	}
}

// A repair turn that changes nothing ends the loop as failed.
func TestRunTaskStopsWhenRepairChangesNothing(t *testing.T) {
	gw := &fakeGateway{t: t, turns: []func(http.ResponseWriter){
		writeTurn("c1", "a.go", "1"), textTurn("Done."), textTurn("I cannot fix this."),
	}}
	runner := &fakeRunner{results: []TestRun{{Output: "FAIL"}}}
	a := taskAgent(t, gw, &Verifier{Command: "go test ./...", Run: runner.run})
	_, out, _ := a.RunTask(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{})
	if out.Status != StatusFailed || !strings.Contains(out.Detail, "no further changes") || len(runner.ran) != 1 {
		t.Fatalf("outcome = %+v, test runs = %d", out, len(runner.ran))
	}
}

// The test command goes through the normal approval path: refused → blocked
// (the write was allowed, the command was not).
func TestRunTaskBlockedWhenTestCommandIsRefused(t *testing.T) {
	gw := &fakeGateway{t: t, turns: []func(http.ResponseWriter){writeTurn("c1", "a.txt", "x"), textTurn("Done.")}}
	srv := httptest.NewServer(gw)
	defer srv.Close()
	var asked []tools.ApprovalRequest
	root := t.TempDir()
	a := &Agent{Client: cloud.NewClient(srv.URL, "k"), Model: "m", Root: root, Verify: &Verifier{Command: "echo ran > ran.txt"},
		Approver: &tools.Approver{Prompt: func(_ context.Context, r tools.ApprovalRequest) tools.Decision {
			asked = append(asked, r)
			if r.Tool == "run_command" {
				return tools.Deny
			}
			return tools.AllowOnce
		}}}
	_, out, err := a.RunTask(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{})
	if err != nil {
		t.Fatal(err)
	}
	if out.Status != StatusBlocked || out.Verified {
		t.Fatalf("outcome = %+v", out)
	}
	if len(asked) != 2 || asked[1].Command != "echo ran > ran.txt" {
		t.Errorf("approvals = %+v", asked)
	}
	if _, err := os.Stat(filepath.Join(root, "ran.txt")); !os.IsNotExist(err) {
		t.Error("the refused test command ran")
	}
}

// No changed files, Plan mode or no test command: no test run; completed
// with an honest note.
func TestRunTaskSkipsVerificationWhenNothingChanged(t *testing.T) {
	runner := &fakeRunner{results: []TestRun{{Passed: true}}}
	gw := &fakeGateway{t: t, turns: []func(http.ResponseWriter){textTurn("Just an answer.")}}
	a := taskAgent(t, gw, &Verifier{Command: "go test ./...", Run: runner.run})
	_, out, _ := a.RunTask(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{})
	if out.Status != StatusCompleted || out.TestRuns != 0 || len(runner.ran) != 0 {
		t.Errorf("outcome = %+v", out)
	}

	gw = &fakeGateway{t: t, turns: []func(http.ResponseWriter){writeTurn("c1", "a.go", "1"), textTurn("Done.")}}
	a = taskAgent(t, gw, nil)
	_, out, _ = a.RunTask(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{})
	if out.Status != StatusCompleted || out.Verified || !strings.Contains(out.Detail, "not verified") {
		t.Errorf("outcome without a test command = %+v", out)
	}
}

// Cancelling while tests run reports cancelled; a provider error, failed.
func TestRunTaskCancelledAndFailed(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	gw := &fakeGateway{t: t, turns: []func(http.ResponseWriter){writeTurn("c1", "a.go", "1"), textTurn("Done.")}}
	a := taskAgent(t, gw, &Verifier{Command: "go test ./...", Run: func(context.Context, string) TestRun {
		cancel()
		return TestRun{Output: "signal: killed"}
	}})
	_, out, err := a.RunTask(ctx, []cloud.Message{{Role: "user", Content: "x"}}, Handlers{})
	if out.Status != StatusCancelled || err == nil {
		t.Errorf("outcome = %+v, err = %v", out, err)
	}

	loop := func(w http.ResponseWriter) { sse(w, toolCallChunk(0, "c", "list_dir", `{}`)) }
	gw = &fakeGateway{t: t, turns: []func(http.ResponseWriter){loop, loop}}
	a = taskAgent(t, gw, nil)
	a.MaxSteps = 2
	_, out, err = a.RunTask(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{})
	if out.Status != StatusFailed || err == nil || !strings.Contains(out.Detail, "step budget") {
		t.Errorf("outcome = %+v, err = %v", out, err)
	}
}

// RunTask reports running → awaiting_approval → running → final status.
func TestRunTaskReportsStatus(t *testing.T) {
	gw := &fakeGateway{t: t, turns: []func(http.ResponseWriter){writeTurn("c1", "a.txt", "x"), textTurn("Done.")}}
	a := taskAgent(t, gw, nil)
	a.Approver = &tools.Approver{Prompt: func(context.Context, tools.ApprovalRequest) tools.Decision { return tools.AllowOnce }}
	var seen []string
	_, out, err := a.RunTask(context.Background(), []cloud.Message{{Role: "user", Content: "x"}}, Handlers{
		OnStatus: func(s Status) { seen = append(seen, string(s)) },
	})
	if err != nil || out.Status != StatusCompleted {
		t.Fatalf("outcome = %+v, %v", out, err)
	}
	if got := strings.Join(seen, ","); got != "running,awaiting_approval,running,completed" {
		t.Errorf("statuses = %s", got)
	}
}

func TestDetectTestCommand(t *testing.T) {
	cases := []struct {
		files map[string]string
		want  string
	}{
		{map[string]string{"package.json": `{"scripts":{"test":"vitest run"}}`, "pnpm-lock.yaml": ""}, "pnpm test"},
		{map[string]string{"package.json": `{"scripts":{"test":"jest"}}`}, "npm test"},
		{map[string]string{"package.json": `{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}`, "go.mod": "module x"}, "go test ./..."},
		{map[string]string{"go.mod": "module x"}, "go test ./..."},
		{map[string]string{"Cargo.toml": "[package]"}, "cargo test"},
		{map[string]string{"pyproject.toml": "[tool.pytest.ini_options]"}, "pytest"},
		{map[string]string{"README.md": "hi"}, ""},
	}
	for _, c := range cases {
		root := t.TempDir()
		for name, body := range c.files {
			if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if got := DetectTestCommand(root); got != c.want {
			t.Errorf("%v: got %q, want %q", c.files, got, c.want)
		}
	}
	if got := ResolveTestCommand(" make check ", t.TempDir()); got != "make check" {
		t.Errorf("configured command = %q", got)
	}
}
