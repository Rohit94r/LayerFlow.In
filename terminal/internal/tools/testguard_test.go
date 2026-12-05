package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const goTests = "package calc\n\nfunc TestAdd(t *testing.T) {}\n\nfunc TestSub(t *testing.T) {}\n"

func TestWeakensTestsDetection(t *testing.T) {
	cases := []struct {
		name, path, before, after string
		existed                   bool
		weakens                   bool
	}{
		{"go test removed", "calc_test.go", goTests, "package calc\n\nfunc TestAdd(t *testing.T) {}\n", true, true},
		{"go skip added", "calc_test.go", goTests, strings.Replace(goTests, "{}\n\nfunc TestSub", "{ t.Skip(\"later\") }\n\nfunc TestSub", 1), true, true},
		{"go test added", "calc_test.go", goTests, goTests + "\nfunc TestMul(t *testing.T) {}\n", true, false},
		{"emptied", "calc_test.go", goTests, "", true, true},
		{"jest it.skip", "src/a.test.ts", "it('a', () => {})\nit('b', () => {})\n", "it('a', () => {})\nit.skip('b', () => {})\n", true, true},
		{"spec removed", "a.spec.js", "describe('x', () => { it('a', f) })", "describe('x', () => {})", true, true},
		{"pytest removed", "tests/test_calc.py", "def test_add():\n    pass\n\ndef test_sub():\n    pass\n", "def test_add():\n    pass\n", true, true},
		{"new test file", "new_test.go", "", "package x\n", false, false},
		{"not a test file", "calc.go", goTests, "", true, false},
	}
	for _, c := range cases {
		got := WeakensTests(c.path, c.existed, c.before, c.after)
		if (got != "") != c.weakens {
			t.Errorf("%s: WeakensTests = %q, want weakens=%v", c.name, got, c.weakens)
		}
	}
	if got := commandDeletesTests("rm calc_test.go"); got == "" {
		t.Error("rm of a test file not flagged")
	}
	if got := commandDeletesTests("go test ./..."); got != "" {
		t.Errorf("go test flagged: %q", got)
	}
}

// An edit that weakens tests is flagged in the approval prompt and is never
// auto-approved: not by --yes non-interactively, not by an allow policy or an
// earlier "allow for session".
func TestWeakeningTestsIsNeverAutoApproved(t *testing.T) {
	dir := t.TempDir()
	mustWrite(t, filepath.Join(dir, "calc_test.go"), goTests)
	args, _ := json.Marshal(map[string]any{"path": "calc_test.go", "edits": []any{
		map[string]any{"old": "\nfunc TestSub(t *testing.T) {}\n", "new": ""},
	}})
	ctx := context.Background()

	res := Execute(ctx, "edit_file", string(args), dir, &Approver{AutoYes: true, Policy: PolicyMap{"all": PolicyAllow}})
	if !res.Denied || !strings.Contains(res.Content, "weakens tests") {
		t.Fatalf("--yes approved a test-weakening edit: %+v", res)
	}
	if data, _ := os.ReadFile(filepath.Join(dir, "calc_test.go")); string(data) != goTests {
		t.Fatal("the test file changed")
	}

	user := &promptRecorder{answer: AllowSession}
	ap := &Approver{Prompt: user.prompt, Policy: PolicyMap{"all": PolicyAllow}, AutoYes: true}
	// Grant ordinary writes for the session first.
	if r := Execute(ctx, "write_file", `{"path":"other.go","content":"x"}`, dir, ap); r.IsError {
		t.Fatal(r.Content)
	}
	user.seen = nil
	if r := Execute(ctx, "edit_file", string(args), dir, ap); r.IsError {
		t.Fatalf("the user allowed it: %+v", r)
	}
	if len(user.seen) != 1 || !strings.Contains(user.seen[0].Warning, "weakens tests") {
		t.Errorf("prompts = %+v, want one prompt with a weakens-tests warning", user.seen)
	}
}
