package tools

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Plan mode refuses every mutation without prompting — even with --yes or an
// allow-all policy — and leaves the files untouched. Reads still run.
func TestPlanModeRefusesMutationsWithoutPrompting(t *testing.T) {
	dir := t.TempDir()
	mustWrite(t, filepath.Join(dir, "a.txt"), "one\n")
	user := &promptRecorder{answer: AllowSession}
	approvers := []*Approver{
		{Prompt: user.prompt},
		{Prompt: user.prompt, AutoYes: true, Policy: PolicyMap{"all": PolicyAllow}},
		{AutoYes: true},
	}
	plan := Options{Mode: ModePlan}
	for _, ap := range approvers {
		for _, c := range []struct{ tool, args string }{
			{"write_file", `{"path":"new.txt","content":"x"}`},
			{"edit_file", `{"path":"a.txt","edits":[{"old":"one","new":"two"}]}`},
			{"run_command", `{"command":"echo ran > ran.txt"}`},
			{"git_pull", `{}`},
			{"git_push", `{}`},
		} {
			res := ExecuteWith(context.Background(), c.tool, c.args, dir, ap, plan)
			if !res.Denied || !res.IsError || !strings.Contains(res.Content, "Plan mode") {
				t.Errorf("%s in plan mode: %+v, want a plan-mode refusal", c.tool, res)
			}
		}
	}
	if len(user.seen) != 0 {
		t.Errorf("plan mode prompted %d time(s), want 0", len(user.seen))
	}
	for _, f := range []string{"new.txt", "ran.txt"} {
		if _, err := os.Stat(filepath.Join(dir, f)); !os.IsNotExist(err) {
			t.Errorf("%s was created in plan mode", f)
		}
	}
	if data, _ := os.ReadFile(filepath.Join(dir, "a.txt")); string(data) != "one\n" {
		t.Errorf("a.txt edited in plan mode: %q", data)
	}

	for _, c := range []struct{ tool, args string }{
		{"read_file", `{"path":"a.txt"}`},
		{"list_dir", `{}`},
		{"search_files", `{"pattern":"*.txt"}`},
		{"grep", `{"pattern":"one"}`},
	} {
		if res := ExecuteWith(context.Background(), c.tool, c.args, dir, &Approver{}, plan); res.IsError {
			t.Errorf("%s refused in plan mode: %+v", c.tool, res)
		}
	}
}

// The model is only offered read tools in Plan mode; Build offers everything.
func TestDescribeForFiltersToolsInPlanMode(t *testing.T) {
	names := func(specs []ToolSpec) map[string]bool {
		m := map[string]bool{}
		for _, s := range specs {
			m[s.Name] = true
		}
		return m
	}
	plan := names(DescribeFor(ModePlan))
	for _, want := range []string{"read_file", "list_dir", "search_files", "grep", "git_status", "git_diff", "git_log"} {
		if !plan[want] {
			t.Errorf("plan mode does not offer %s (got %v)", want, plan)
		}
	}
	for _, banned := range []string{"write_file", "edit_file", "run_command", "git_pull", "git_push"} {
		if plan[banned] {
			t.Errorf("plan mode offers %s", banned)
		}
	}
	build := names(DescribeFor(ModeBuild))
	if len(build) != len(DescribeAll()) || !build["write_file"] || !build["run_command"] {
		t.Errorf("build mode tools = %v", build)
	}
}

func TestParseMode(t *testing.T) {
	for in, want := range map[string]Mode{"": ModeBuild, "build": ModeBuild, "PLAN": ModePlan, " plan ": ModePlan} {
		if got, err := ParseMode(in); err != nil || got != want {
			t.Errorf("ParseMode(%q) = %v, %v", in, got, err)
		}
	}
	if _, err := ParseMode("yolo"); err == nil {
		t.Error("ParseMode accepted an unknown mode")
	}
	if ModePlan.String() != "plan" || ModeBuild.String() != "build" {
		t.Error("mode names changed")
	}
}
