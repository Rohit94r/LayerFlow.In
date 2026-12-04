package tools

import (
	"context"
	"testing"
)

func TestDestructiveCommandClassification(t *testing.T) {
	destructive := []string{
		"rm -rf build",
		"rm -r dist",
		"rm --force a.txt",
		"cd x && rm -fr .",
		`bash -c "rm -rf /tmp/x"`,
		"git push --force origin main",
		"git push -f",
		"git push origin +main",
		"git push origin --delete feature",
		"git -C sub push --force-with-lease",
		"git reset --hard HEAD~1",
		"git clean -fdx",
		"git checkout -- .",
		"git restore src/a.go",
		"git branch -D old",
		"git stash clear",
		"find . -name '*.log' -delete",
		"find . -type f -exec rm {} ;",
		"sudo make install",
		"dd if=/dev/zero of=disk.img",
		"chmod -R 777 .",
		`psql -c "DROP TABLE users"`,
	}
	for _, c := range destructive {
		if destructiveCommand(c) == "" {
			t.Errorf("%q: not flagged as destructive", c)
		}
	}
	safe := []string{
		"go test ./...",
		"rm out.txt",
		"git status",
		"git push origin main",
		"git restore --staged a.go",
		"git checkout -b feature",
		"git branch -d merged",
		"find . -name '*.go'",
		"npm run build && npm test",
		"chmod +x run.sh",
	}
	for _, c := range safe {
		if why := destructiveCommand(c); why != "" {
			t.Errorf("%q: flagged as destructive (%s)", c, why)
		}
	}
}

// run_command: allow (or all: allow) never approves a destructive command
// line; an ordinary one is still covered by the policy.
func TestRunCommandAllowPolicySkipsDestructiveCommands(t *testing.T) {
	ctx := context.Background()
	tool := &RunCommandTool{}
	spec := tool.Spec()
	root := t.TempDir()
	plan := func(cmd string) *Plan {
		p, err := tool.Plan(Request{Root: root, Args: map[string]any{"command": cmd}})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	for _, pol := range []PolicyMap{{"run_command": PolicyAllow}, {"all": PolicyAllow}} {
		user := &promptRecorder{answer: Deny}
		ap := &Approver{Policy: pol, Prompt: user.prompt}
		if !ap.Allow(ctx, spec, plan("go test ./...")) || len(user.seen) != 0 {
			t.Errorf("policy %v: ordinary command not allowed silently (prompts=%d)", pol, len(user.seen))
		}
		p := plan("git reset --hard")
		if p.Risk != RiskDestructive {
			t.Fatalf("risk = %v", p.Risk)
		}
		if ap.Allow(ctx, spec, p) || len(user.seen) != 1 || user.seen[0].Risk != RiskDestructive {
			t.Errorf("policy %v: destructive command approved without asking (prompts=%d)", pol, len(user.seen))
		}
		if (&Approver{Policy: pol}).Allow(ctx, spec, p) {
			t.Errorf("policy %v: destructive command approved under -n without --yes", pol)
		}
	}
}
