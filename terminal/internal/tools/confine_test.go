package tools

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// sandbox returns (root, outside): a project root and a sibling directory
// holding a secret that no tool may read or write.
func sandbox(t *testing.T) (string, string) {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "project")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{root, outside, filepath.Join(root, "src")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite(t, filepath.Join(outside, "secret.txt"), "TOP SECRET\n")
	mustWrite(t, filepath.Join(root, "src", "main.go"), "package main\n")
	return root, outside
}

func mustWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func symlinkOrSkip(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
}

func TestConfineAcceptsPathsInsideRoot(t *testing.T) {
	root, _ := sandbox(t)
	realRoot, _ := ResolveRoot(root)
	cases := []string{
		"src/main.go",
		"./src/main.go",
		"src/../src/main.go",
		"new/dir/file.txt", // does not exist yet: fine for writes
		filepath.Join(root, "src", "main.go"),
		".",
	}
	for _, p := range cases {
		got, err := Confine(root, p)
		if err != nil {
			t.Errorf("Confine(%q) = %v, want ok", p, err)
			continue
		}
		if !within(realRoot, got) {
			t.Errorf("Confine(%q) = %q, not inside %q", p, got, realRoot)
		}
	}
}

func TestConfineRejectsEscapes(t *testing.T) {
	root, outside := sandbox(t)
	cases := []string{
		"../outside/secret.txt",
		"src/../../outside/secret.txt",
		"..",
		filepath.Join(outside, "secret.txt"),
		"/etc/passwd",
		"",
		"src/\x00evil",
	}
	for _, p := range cases {
		if got, err := Confine(root, p); err == nil {
			t.Errorf("Confine(%q) = %q, want rejection", p, got)
		}
	}
}

func TestConfineRejectsSymlinkEscapes(t *testing.T) {
	root, outside := sandbox(t)
	symlinkOrSkip(t, filepath.Join(outside, "secret.txt"), filepath.Join(root, "link-file"))
	symlinkOrSkip(t, outside, filepath.Join(root, "link-dir"))
	symlinkOrSkip(t, filepath.Join(outside, "not-yet-created.txt"), filepath.Join(root, "dangling"))

	for _, p := range []string{"link-file", "link-dir/secret.txt", "link-dir/new.txt", "dangling"} {
		if got, err := Confine(root, p); err == nil {
			t.Errorf("Confine(%q) = %q, want rejection (symlink leaves the root)", p, got)
		}
	}

	// A symlink that stays inside the root is fine.
	symlinkOrSkip(t, filepath.Join(root, "src"), filepath.Join(root, "src-link"))
	if _, err := Confine(root, "src-link/main.go"); err != nil {
		t.Errorf("in-root symlink rejected: %v", err)
	}
}

func TestRejectSpecialPathWindowsTricks(t *testing.T) {
	cases := []struct {
		path, goos string
		reject     bool
	}{
		{`\\server\share\file`, "windows", true},
		{`//server/share/file`, "windows", true},
		{`\\?\C:\Windows\system.ini`, "windows", true},
		{`\\.\PhysicalDrive0`, "windows", true},
		{`C:secret.txt`, "windows", true},
		{`C:`, "windows", true},
		{`NUL`, "windows", true},
		{`logs\con.txt`, "windows", true},
		{`sub/COM1`, "windows", true},
		{`C:\project\file.txt`, "windows", false}, // absolute: still checked against the root later
		{`src\main.go`, "windows", false},
		{`console.log`, "windows", false},
		{`C:\Windows\win.ini`, "linux", true},
		{`c:/x`, "linux", true},
		{`\\server\share`, "linux", true},
		{`src/main.go`, "linux", false},
	}
	for _, c := range cases {
		err := rejectSpecialPath(c.path, c.goos)
		if (err != nil) != c.reject {
			t.Errorf("rejectSpecialPath(%q, %s) err=%v, want reject=%v", c.path, c.goos, err, c.reject)
		}
	}
}

// Every file tool goes through Confine: none of them can touch the secret.
func TestFileToolsAreConfined(t *testing.T) {
	root, outside := sandbox(t)
	symlinkOrSkip(t, filepath.Join(outside, "secret.txt"), filepath.Join(root, "src", "leak.txt"))
	allowAll := &Approver{AutoYes: true}
	ctx := context.Background()

	escapes := []struct{ tool, args string }{
		{"read_file", `{"path":"../outside/secret.txt"}`},
		{"read_file", `{"path":"` + filepath.ToSlash(filepath.Join(outside, "secret.txt")) + `"}`},
		{"read_file", `{"path":"src/leak.txt"}`},
		{"list_dir", `{"path":"../outside"}`},
		{"search_files", `{"pattern":"../outside/*"}`},
		{"search_files", `{"pattern":"*","path":"../outside"}`},
		{"grep", `{"pattern":"SECRET","path":"../outside"}`},
		{"write_file", `{"path":"../outside/pwned.txt","content":"x"}`},
		{"write_file", `{"path":"src/leak.txt","content":"overwritten"}`},
		{"edit_file", `{"path":"../outside/secret.txt","edits":[{"old":"TOP","new":"NOT"}]}`},
		{"run_command", `{"command":"echo hi","cwd":"../outside"}`},
		{"git_status", `{"path":"../outside"}`},
	}
	for _, e := range escapes {
		res := Execute(ctx, e.tool, e.args, root, allowAll)
		if !res.IsError {
			t.Errorf("%s %s: want an error, got %q", e.tool, e.args, res.Content)
		}
		if strings.Contains(res.Content, "TOP SECRET") {
			t.Errorf("%s %s leaked the secret: %q", e.tool, e.args, res.Content)
		}
	}
	if data, _ := os.ReadFile(filepath.Join(outside, "secret.txt")); string(data) != "TOP SECRET\n" {
		t.Errorf("secret modified: %q", data)
	}
	if _, err := os.Stat(filepath.Join(outside, "pwned.txt")); !os.IsNotExist(err) {
		t.Errorf("write_file escaped the root (stat err=%v)", err)
	}

	// grep walks the tree but must not read through the symlink.
	res := Execute(ctx, "grep", `{"pattern":"SECRET"}`, root, allowAll)
	if strings.Contains(res.Content, "TOP SECRET") {
		t.Errorf("grep followed a symlink out of the root: %q", res.Content)
	}
}

func TestFileToolsWorkInsideRoot(t *testing.T) {
	root, _ := sandbox(t)
	ctx := context.Background()
	ap := &Approver{AutoYes: true}

	if res := Execute(ctx, "read_file", `{"path":"src/main.go"}`, root, ap); res.IsError || !strings.Contains(res.Content, "package main") {
		t.Fatalf("read_file: %+v", res)
	}
	if res := Execute(ctx, "search_files", `{"pattern":"**/*.go"}`, root, ap); res.IsError || !strings.Contains(res.Content, "src/main.go") {
		t.Fatalf("search_files: %+v", res)
	}
	if res := Execute(ctx, "grep", `{"pattern":"^package \\w+$"}`, root, ap); res.IsError || !strings.Contains(res.Content, "src/main.go:1") {
		t.Fatalf("grep: %+v", res)
	}
	res := Execute(ctx, "edit_file", `{"path":"src/main.go","edits":[{"old":"package main","new":"package app"}]}`, root, ap)
	if res.IsError {
		t.Fatalf("edit_file: %+v", res)
	}
	if !strings.Contains(res.Diff, "-package main") || !strings.Contains(res.Diff, "+package app") {
		t.Errorf("edit_file diff = %q", res.Diff)
	}
	if data, _ := os.ReadFile(filepath.Join(root, "src", "main.go")); string(data) != "package app\n" {
		t.Errorf("edit not applied: %q", data)
	}
}

func TestEditFileRefusesAmbiguousOrMissingText(t *testing.T) {
	root, _ := sandbox(t)
	mustWrite(t, filepath.Join(root, "dup.txt"), "x\ny\nx\n")
	ap := &Approver{AutoYes: true}
	for _, args := range []string{
		`{"path":"dup.txt","edits":[{"old":"x","new":"z"}]}`,
		`{"path":"dup.txt","edits":[{"old":"nope","new":"z"}]}`,
	} {
		if res := Execute(context.Background(), "edit_file", args, root, ap); !res.IsError {
			t.Errorf("edit_file %s: want error, got %q", args, res.Content)
		}
	}
	if data, _ := os.ReadFile(filepath.Join(root, "dup.txt")); string(data) != "x\ny\nx\n" {
		t.Errorf("file changed: %q", data)
	}
}

func TestGitPushRejectsOptionInjection(t *testing.T) {
	root, _ := sandbox(t)
	for _, args := range []string{
		`{"remote":"--receive-pack=touch /tmp/pwned"}`,
		`{"branch":"-f"}`,
	} {
		res := Execute(context.Background(), "git_push", args, root, &Approver{AutoYes: true})
		if !res.IsError || !strings.Contains(res.Content, "invalid") {
			t.Errorf("git_push %s: want invalid-ref error, got %q", args, res.Content)
		}
	}
}

func TestConfineErrorIsTyped(t *testing.T) {
	root, _ := sandbox(t)
	_, err := Confine(root, "../outside/secret.txt")
	if !errors.Is(err, ErrOutsideRoot) {
		t.Errorf("err = %v, want ErrOutsideRoot", err)
	}
	if runtime.GOOS != "windows" {
		if _, err := Confine(root, `C:\Windows`); err == nil {
			t.Error("drive path accepted off Windows")
		}
	}
}
