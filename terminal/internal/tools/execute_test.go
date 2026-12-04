package tools

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// promptRecorder is a fake interactive user: it records every approval
// request and answers with a fixed decision.
type promptRecorder struct {
	answer Decision
	seen   []ApprovalRequest
}

func (p *promptRecorder) prompt(_ context.Context, req ApprovalRequest) Decision {
	p.seen = append(p.seen, req)
	return p.answer
}

// TestExecuteWriteFileShowsDiffAndAsks exercises the agent entrypoint with the
// default policy: a write prompts once, the prompt carries the diff, and the
// file is created after approval.
func TestExecuteWriteFileShowsDiffAndAsks(t *testing.T) {
	dir := t.TempDir()
	user := &promptRecorder{answer: AllowOnce}
	ap := &Approver{Prompt: user.prompt}

	res := Execute(context.Background(), "write_file",
		`{"path":"README.md","content":"hello world from lf agent\n"}`, dir, ap)
	if res.IsError {
		t.Fatalf("write_file: %+v", res)
	}
	data, err := os.ReadFile(filepath.Join(dir, "README.md"))
	if err != nil || string(data) != "hello world from lf agent\n" {
		t.Fatalf("README.md = %q, %v", data, err)
	}
	if len(user.seen) != 1 {
		t.Fatalf("prompts = %d, want 1 (writes need approval)", len(user.seen))
	}
	req := user.seen[0]
	if req.Tool != "write_file" || req.Path != "README.md" {
		t.Errorf("request = %+v", req)
	}
	if !strings.Contains(req.Diff, "+hello world from lf agent") {
		t.Errorf("approval diff = %q, want the added line", req.Diff)
	}
}

func TestExecuteDeniedWriteDoesNotRun(t *testing.T) {
	dir := t.TempDir()
	user := &promptRecorder{answer: Deny}
	res := Execute(context.Background(), "write_file",
		`{"path":"nope.txt","content":"x"}`, dir, &Approver{Prompt: user.prompt})
	if !res.Denied || !strings.Contains(res.Content, "denied") {
		t.Errorf("result = %+v, want a denial", res)
	}
	if _, err := os.Stat(filepath.Join(dir, "nope.txt")); !os.IsNotExist(err) {
		t.Errorf("denied write still created the file (err=%v)", err)
	}
}

func TestExecuteDenyPolicyRefusesWithoutPrompt(t *testing.T) {
	dir := t.TempDir()
	user := &promptRecorder{answer: AllowOnce}
	ap := &Approver{Policy: PolicyMap{"write_file": PolicyDeny}, Prompt: user.prompt, AutoYes: true}
	res := Execute(context.Background(), "write_file", `{"path":"x.txt","content":"x"}`, dir, ap)
	if !res.Denied {
		t.Errorf("deny policy did not refuse: %+v", res)
	}
	if len(user.seen) != 0 {
		t.Errorf("deny policy still prompted %d time(s)", len(user.seen))
	}
}

// Non-interactive runs (no Prompt) must never auto-approve writes or
// commands — not even when the config says "allow" — unless AutoYes (--yes).
func TestNonInteractiveNeverAutoApproves(t *testing.T) {
	dir := t.TempDir()
	mustWrite(t, filepath.Join(dir, "a.txt"), "one\n")
	calls := []struct{ tool, args, created string }{
		{"write_file", `{"path":"w.txt","content":"x"}`, "w.txt"},
		{"edit_file", `{"path":"a.txt","edits":[{"old":"one","new":"two"}]}`, ""},
		{"run_command", `{"command":"echo ran > ran.txt"}`, "ran.txt"},
	}
	policies := []PolicyMap{nil, {"all": PolicyAllow}, {"write_file": PolicyAllow, "edit_file": PolicyAllow, "run_command": PolicyAllow}}
	for _, pol := range policies {
		ap := &Approver{Policy: pol} // no Prompt, no AutoYes
		for _, c := range calls {
			res := Execute(context.Background(), c.tool, c.args, dir, ap)
			if !res.Denied {
				t.Errorf("policy %v: %s ran non-interactively: %+v", pol, c.tool, res)
			}
			if c.created != "" {
				if _, err := os.Stat(filepath.Join(dir, c.created)); !os.IsNotExist(err) {
					t.Errorf("policy %v: %s had side effects", pol, c.tool)
				}
			}
		}
	}
	if data, _ := os.ReadFile(filepath.Join(dir, "a.txt")); string(data) != "one\n" {
		t.Errorf("edit ran non-interactively: %q", data)
	}

	// Reads still work non-interactively.
	if res := Execute(context.Background(), "read_file", `{"path":"a.txt"}`, dir, &Approver{}); res.IsError {
		t.Errorf("read_file denied non-interactively: %+v", res)
	}
	// A nil approver behaves like a non-interactive one.
	if res := Execute(context.Background(), "write_file", `{"path":"nil.txt","content":"x"}`, dir, nil); !res.Denied {
		t.Errorf("nil approver allowed a write: %+v", res)
	}
}

func TestAutoYesApprovesWritesAndCommands(t *testing.T) {
	dir := t.TempDir()
	ap := &Approver{AutoYes: true}
	if res := Execute(context.Background(), "write_file", `{"path":"y.txt","content":"yes"}`, dir, ap); res.IsError {
		t.Fatalf("write with --yes: %+v", res)
	}
	if res := Execute(context.Background(), "run_command", `{"command":"echo approved"}`, dir, ap); res.IsError || !strings.Contains(res.Content, "approved") {
		t.Fatalf("command with --yes: %+v", res)
	}
}

func TestReadsInsideRootDoNotPrompt(t *testing.T) {
	dir := t.TempDir()
	mustWrite(t, filepath.Join(dir, "a.txt"), "data\n")
	user := &promptRecorder{answer: Deny}
	ap := &Approver{Prompt: user.prompt}
	for _, c := range []struct{ tool, args string }{
		{"read_file", `{"path":"a.txt"}`},
		{"list_dir", `{}`},
		{"search_files", `{"pattern":"*.txt"}`},
		{"grep", `{"pattern":"data"}`},
	} {
		if res := Execute(context.Background(), c.tool, c.args, dir, ap); res.IsError {
			t.Errorf("%s: %+v", c.tool, res)
		}
	}
	if len(user.seen) != 0 {
		t.Errorf("reads prompted %d time(s), want 0", len(user.seen))
	}
}

// "Allow for session" on a command covers that exact command only; on a
// write it covers later writes.
func TestAllowForSessionScopes(t *testing.T) {
	dir := t.TempDir()
	user := &promptRecorder{answer: AllowSession}
	ap := &Approver{Prompt: user.prompt}
	ctx := context.Background()

	Execute(ctx, "run_command", `{"command":"echo one"}`, dir, ap)
	Execute(ctx, "run_command", `{"command":"echo one"}`, dir, ap)
	if len(user.seen) != 1 {
		t.Fatalf("same command prompted %d times, want 1", len(user.seen))
	}
	if user.seen[0].Command != "echo one" {
		t.Errorf("command request = %+v", user.seen[0])
	}
	Execute(ctx, "run_command", `{"command":"echo two"}`, dir, ap)
	if len(user.seen) != 2 {
		t.Fatalf("a different command must prompt again (prompts=%d)", len(user.seen))
	}

	Execute(ctx, "write_file", `{"path":"a.txt","content":"a"}`, dir, ap)
	Execute(ctx, "write_file", `{"path":"b.txt","content":"b"}`, dir, ap)
	if len(user.seen) != 3 {
		t.Fatalf("writes after allow-for-session prompted again (prompts=%d)", len(user.seen))
	}

	// Allow once never sticks.
	once := &promptRecorder{answer: AllowOnce}
	ap2 := &Approver{Prompt: once.prompt}
	Execute(ctx, "run_command", `{"command":"echo x"}`, dir, ap2)
	Execute(ctx, "run_command", `{"command":"echo x"}`, dir, ap2)
	if len(once.seen) != 2 {
		t.Errorf("allow-once prompts = %d, want 2", len(once.seen))
	}
}

func TestExecuteReportsBadInput(t *testing.T) {
	dir := t.TempDir()
	for _, c := range []struct{ tool, args string }{
		{"no_such_tool", `{}`},
		{"read_file", `{not json`},
		{"read_file", `{}`},
		{"run_command", `{"command":""}`},
	} {
		if res := Execute(context.Background(), c.tool, c.args, dir, &Approver{AutoYes: true}); !res.IsError {
			t.Errorf("%s %s: want error, got %+v", c.tool, c.args, res)
		}
	}
}

// fakeCheckpoints records the changes Execute checkpoints.
type fakeCheckpoints struct {
	changes []FileChange
	err     error
}

func (f *fakeCheckpoints) Checkpoint(_ context.Context, ch FileChange) error {
	if f.err != nil {
		return f.err
	}
	f.changes = append(f.changes, ch)
	return nil
}

// If the file changes while the approval prompt is open, the approved diff is
// stale: nothing is written, no checkpoint is saved, and the model is told to
// re-read the file.
func TestExecuteRefusesWriteWhenFileChangedDuringApproval(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.txt")
	mustWrite(t, path, "one\n")
	cps := &fakeCheckpoints{}
	ap := &Approver{Prompt: func(context.Context, ApprovalRequest) Decision {
		mustWrite(t, path, "one\nuser edit\n") // the user saves while the dialog is open
		return AllowOnce
	}}
	res := ExecuteWith(context.Background(), "edit_file", `{"path":"a.txt","edits":[{"old":"one","new":"two"}]}`, dir, ap, Options{Checkpoint: cps})
	if !res.IsError || !strings.Contains(res.Content, "changed on disk") || !strings.Contains(res.Content, "Read the file again") {
		t.Fatalf("result = %+v, want a changed-on-disk refusal", res)
	}
	if data, _ := os.ReadFile(path); string(data) != "one\nuser edit\n" {
		t.Errorf("the user's edit was overwritten: %q", data)
	}
	if len(cps.changes) != 0 || res.Change != nil {
		t.Errorf("a checkpoint was saved for a refused write: %+v", cps.changes)
	}

	// A new file that appears during approval is not clobbered either.
	ap.Prompt = func(context.Context, ApprovalRequest) Decision {
		mustWrite(t, filepath.Join(dir, "new.txt"), "theirs\n")
		return AllowOnce
	}
	res = ExecuteWith(context.Background(), "write_file", `{"path":"new.txt","content":"mine\n"}`, dir, ap, Options{Checkpoint: cps})
	if !res.IsError || !strings.Contains(res.Content, "changed on disk") {
		t.Fatalf("write over a file created meanwhile: %+v", res)
	}
	if data, _ := os.ReadFile(filepath.Join(dir, "new.txt")); string(data) != "theirs\n" {
		t.Errorf("new.txt = %q", data)
	}
}

// An approved write is checkpointed (previous content, or "did not exist")
// before it happens; if the checkpoint cannot be saved, nothing is written.
func TestExecuteCheckpointsBeforeWriting(t *testing.T) {
	dir := t.TempDir()
	mustWrite(t, filepath.Join(dir, "a.txt"), "one\n")
	cps := &fakeCheckpoints{}
	ap := &Approver{AutoYes: true}
	ctx := context.Background()

	res := ExecuteWith(ctx, "edit_file", `{"path":"a.txt","edits":[{"old":"one","new":"two"}]}`, dir, ap, Options{Checkpoint: cps})
	if res.IsError {
		t.Fatal(res.Content)
	}
	res2 := ExecuteWith(ctx, "write_file", `{"path":"sub/b.txt","content":"b\n"}`, dir, ap, Options{Checkpoint: cps})
	if res2.IsError {
		t.Fatal(res2.Content)
	}
	want := []FileChange{
		{Path: "a.txt", Existed: true, Before: "one\n", After: "two\n"},
		{Path: "sub/b.txt", Existed: false, Before: "", After: "b\n"},
	}
	if len(cps.changes) != 2 || cps.changes[0] != want[0] || cps.changes[1] != want[1] {
		t.Errorf("checkpoints = %+v, want %+v", cps.changes, want)
	}
	if res.Change == nil || *res.Change != want[0] {
		t.Errorf("result change = %+v", res.Change)
	}

	failing := &fakeCheckpoints{err: os.ErrPermission}
	res = ExecuteWith(ctx, "write_file", `{"path":"c.txt","content":"c"}`, dir, ap, Options{Checkpoint: failing})
	if !res.IsError || !strings.Contains(res.Content, "checkpoint") {
		t.Errorf("result = %+v, want a checkpoint failure", res)
	}
	if _, err := os.Stat(filepath.Join(dir, "c.txt")); !os.IsNotExist(err) {
		t.Error("wrote a file whose checkpoint failed")
	}
}

// destructiveSpec/destructivePlan are what git_push with force plans.
var (
	destructiveSpec = Spec{Name: "git_push", Risk: RiskDestructive}
	destructivePlan = &Plan{Description: "git push (force)", Risk: RiskDestructive, GrantKey: "git_push:force"}
)

// A config "allow" (for the tool or for everything) never auto-approves a
// destructive action: interactively it asks every time, even after "allow
// for session"; non-interactively it is refused unless --yes.
func TestDestructiveIsNeverAutoApprovedByPolicy(t *testing.T) {
	ctx := context.Background()
	policies := []PolicyMap{
		{"all": PolicyAllow},
		{"git_push": PolicyAllow},
		{"run_command": PolicyAllow, "all": PolicyAllow},
	}
	for _, pol := range policies {
		user := &promptRecorder{answer: AllowSession}
		ap := &Approver{Policy: pol, Prompt: user.prompt}
		for i := 0; i < 3; i++ {
			if !ap.Allow(ctx, destructiveSpec, destructivePlan) {
				t.Fatalf("policy %v: the user allowed it, but it was refused", pol)
			}
		}
		if len(user.seen) != 3 {
			t.Errorf("policy %v: destructive action prompted %d times, want 3 (every time)", pol, len(user.seen))
		}
		if len(user.seen) > 0 && user.seen[0].Risk != RiskDestructive {
			t.Errorf("prompt risk = %v, want destructive", user.seen[0].Risk)
		}

		// Interactive + --yes still asks for destructive actions.
		asker := &promptRecorder{answer: Deny}
		ap = &Approver{Policy: pol, Prompt: asker.prompt, AutoYes: true}
		if ap.Allow(ctx, destructiveSpec, destructivePlan) || len(asker.seen) != 1 {
			t.Errorf("policy %v: interactive --yes approved a destructive action without asking (prompts=%d)", pol, len(asker.seen))
		}

		// Non-interactive: refused without --yes, whatever the policy says.
		if (&Approver{Policy: pol}).Allow(ctx, destructiveSpec, destructivePlan) {
			t.Errorf("policy %v: non-interactive destructive action approved without --yes", pol)
		}
		if !(&Approver{Policy: pol, AutoYes: true}).Allow(ctx, destructiveSpec, destructivePlan) {
			t.Errorf("policy %v: explicit --yes did not approve a destructive action under -n", pol)
		}
	}
	// A deny policy still wins over --yes.
	if (&Approver{Policy: PolicyMap{"git_push": PolicyDeny}, AutoYes: true}).Allow(ctx, destructiveSpec, destructivePlan) {
		t.Error("deny policy did not refuse a destructive action")
	}
}

// Ordinary writes keep the documented behaviour: an interactive "allow"
// policy approves them without asking.
func TestAllowPolicyStillCoversOrdinaryWrites(t *testing.T) {
	user := &promptRecorder{answer: Deny}
	ap := &Approver{Policy: PolicyMap{"all": PolicyAllow}, Prompt: user.prompt}
	if !ap.Allow(context.Background(), Spec{Name: "write_file", Risk: RiskWrite}, &Plan{Risk: RiskWrite}) || len(user.seen) != 0 {
		t.Errorf("allow policy on a write: prompts=%d", len(user.seen))
	}
}

// git_push with force plans as destructive (with --force-with-lease) and
// goes through the destructive path end to end; without force it is a write.
func TestGitPushForceIsGatedAsDestructive(t *testing.T) {
	dir := t.TempDir()
	tool := &GitPushTool{}
	forced, err := tool.Plan(Request{Args: map[string]any{"force": true}, Root: dir})
	if err != nil {
		t.Fatal(err)
	}
	if forced.Risk != RiskDestructive || forced.GrantKey != "git_push:force" {
		t.Errorf("forced push plan = %+v", forced)
	}
	plain, err := tool.Plan(Request{Args: map[string]any{}, Root: dir})
	if err != nil {
		t.Fatal(err)
	}
	if plain.Risk != RiskWrite {
		t.Errorf("plain push risk = %v, want write", plain.Risk)
	}

	user := &promptRecorder{answer: Deny}
	ap := &Approver{Policy: PolicyMap{"all": PolicyAllow}, Prompt: user.prompt}
	res := Execute(context.Background(), "git_push", `{"force":true}`, dir, ap)
	if !res.Denied || len(user.seen) != 1 {
		t.Errorf("forced push under allow-all: result=%+v prompts=%d, want one prompt and a denial", res, len(user.seen))
	}
	if res := Execute(context.Background(), "git_push", `{"force":true}`, dir, &Approver{Policy: PolicyMap{"all": PolicyAllow}}); !res.Denied {
		t.Errorf("forced push ran non-interactively without --yes: %+v", res)
	}
}
