package tools

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// ---------------------------------------------------------------------------
// git_status
// ---------------------------------------------------------------------------

type GitStatusTool struct{}

func (t *GitStatusTool) Spec() Spec {
	return Spec{
		Name:        "git_status",
		Description: "Show the current git branch and working tree status (changed files, staged/unstaged).",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "Repository directory relative to the project root (default \".\")",
				},
			},
		},
		Risk:       RiskRead,
		Permission: "fs.read",
		Audit:      []string{"path"},
	}
}

func (t *GitStatusTool) Plan(req Request) (*Plan, error) {
	path, err := gitPath(req)
	if err != nil {
		return nil, err
	}
	return &Plan{
		Description: "git status in " + relToRoot(req.Root, path),
		Risk:        RiskRead,
		Args:        req.Args,
	}, nil
}

func (t *GitStatusTool) Execute(ctx context.Context, req Request) (*Result, error) {
	path, err := gitPath(req)
	if err != nil {
		return nil, err
	}
	branch := gitOutput(ctx, path, "branch", "--show-current")
	status := gitOutput(ctx, path, "status", "--short", "--branch")
	if branch == "" && status == "" {
		return &Result{OK: false, Stderr: "not a git repository: " + path}, nil
	}
	out := "branch: " + branch
	if status != "" {
		out += "\n" + status
	}
	return &Result{OK: true, Stdout: out}, nil
}

// ---------------------------------------------------------------------------
// git_diff
// ---------------------------------------------------------------------------

type GitDiffTool struct{}

func (t *GitDiffTool) Spec() Spec {
	return Spec{
		Name:        "git_diff",
		Description: "Show uncommitted changes as a unified diff (working tree by default, or staged changes), optionally for one file.",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "Repository directory relative to the project root (default \".\")",
				},
				"file": map[string]any{
					"type":        "string",
					"description": "Only this file, relative to the project root",
				},
				"staged": map[string]any{
					"type":        "boolean",
					"description": "Show staged changes (git diff --cached)",
				},
			},
		},
		Risk:       RiskRead,
		Permission: "fs.read",
		Audit:      []string{"path", "file"},
	}
}

func (t *GitDiffTool) Plan(req Request) (*Plan, error) {
	path, file, err := gitDiffArgs(req)
	if err != nil {
		return nil, err
	}
	desc := "git diff in " + relToRoot(req.Root, path)
	if file != "" {
		desc += " for " + relToRoot(req.Root, file)
	}
	return &Plan{Description: desc, Risk: RiskRead, Args: req.Args}, nil
}

func (t *GitDiffTool) Execute(ctx context.Context, req Request) (*Result, error) {
	path, file, err := gitDiffArgs(req)
	if err != nil {
		return nil, err
	}
	args := []string{"diff", "--no-color", "--no-ext-diff", "--no-textconv"}
	if staged, _ := req.Args["staged"].(bool); staged {
		args = append(args, "--cached")
	}
	if file != "" {
		args = append(args, "--", file)
	}
	out, err := gitOutputErr(ctx, path, args...)
	if err == nil && strings.TrimSpace(out) == "" {
		out = "no changes"
	}
	return &Result{OK: err == nil, Stdout: headCap(out), Stderr: stderrOf(err)}, nil
}

func gitDiffArgs(req Request) (path, file string, err error) {
	if path, err = gitPath(req); err != nil {
		return "", "", err
	}
	if f, _ := req.Args["file"].(string); strings.TrimSpace(f) != "" {
		if file, err = Confine(req.Root, f); err != nil {
			return "", "", err
		}
	}
	return path, file, nil
}

// ---------------------------------------------------------------------------
// git_log
// ---------------------------------------------------------------------------

type GitLogTool struct{}

const maxGitLogEntries = 100

func (t *GitLogTool) Spec() Spec {
	return Spec{
		Name:        "git_log",
		Description: "Show recent commits (hash, date, author, subject), newest first.",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "Repository directory relative to the project root (default \".\")",
				},
				"limit": map[string]any{
					"type":        "integer",
					"description": "Number of commits (default 20, max 100)",
				},
			},
		},
		Risk:       RiskRead,
		Permission: "fs.read",
		Audit:      []string{"path"},
	}
}

func (t *GitLogTool) Plan(req Request) (*Plan, error) {
	path, err := gitPath(req)
	if err != nil {
		return nil, err
	}
	return &Plan{Description: "git log in " + relToRoot(req.Root, path), Risk: RiskRead, Args: req.Args}, nil
}

func (t *GitLogTool) Execute(ctx context.Context, req Request) (*Result, error) {
	path, err := gitPath(req)
	if err != nil {
		return nil, err
	}
	n := 20
	if v, ok := req.Args["limit"].(float64); ok && v > 0 {
		n = min(int(v), maxGitLogEntries)
	}
	out, err := gitOutputErr(ctx, path, "log", "--no-color", fmt.Sprintf("-n%d", n), "--date=short", "--pretty=format:%h %ad %an %s")
	return &Result{OK: err == nil, Stdout: headCap(out), Stderr: stderrOf(err)}, nil
}

// ---------------------------------------------------------------------------
// git_pull
// ---------------------------------------------------------------------------

type GitPullTool struct{}

func (t *GitPullTool) Spec() Spec {
	return Spec{
		Name:        "git_pull",
		Description: "Pull the latest changes from the git remote into the current branch.",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "Repository directory relative to the project root (default \".\")",
				},
				"rebase": map[string]any{
					"type":        "boolean",
					"description": "Use --rebase when pulling (default false)",
				},
			},
		},
		Risk:       RiskWrite,
		Permission: "git.pull",
		Audit:      []string{"path"},
	}
}

func (t *GitPullTool) Plan(req Request) (*Plan, error) {
	path, err := gitPath(req)
	if err != nil {
		return nil, err
	}
	return &Plan{
		Description: "git pull in " + relToRoot(req.Root, path),
		Risk:        RiskWrite,
		Args:        req.Args,
	}, nil
}

func (t *GitPullTool) Execute(ctx context.Context, req Request) (*Result, error) {
	path, err := gitPath(req)
	if err != nil {
		return nil, err
	}
	args := []string{"pull"}
	if v, _ := req.Args["rebase"].(bool); v {
		args = append(args, "--rebase")
	}
	out, err := gitOutputErr(ctx, path, args...)
	return &Result{OK: err == nil, Stdout: out, Stderr: stderrOf(err)}, nil
}

// ---------------------------------------------------------------------------
// git_push
// ---------------------------------------------------------------------------

type GitPushTool struct{}

func (t *GitPushTool) Spec() Spec {
	return Spec{
		Name:        "git_push",
		Description: "Push the current branch's committed changes to its git remote.",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "Repository directory relative to the project root (default \".\")",
				},
				"remote": map[string]any{
					"type":        "string",
					"description": "Remote name (default: origin)",
				},
				"branch": map[string]any{
					"type":        "string",
					"description": "Branch name to push (default: current branch)",
				},
				"set_upstream": map[string]any{
					"type":        "boolean",
					"description": "Set the upstream tracking ref (-u) when pushing a new branch",
				},
				"force": map[string]any{
					"type":        "boolean",
					"description": "Force push with --force-with-lease. Destructive: the user is asked every time, and it is refused non-interactively unless lf ran with --yes. Do not use it unless the user asked for a force push.",
				},
			},
		},
		Risk:       RiskDestructive,
		Permission: "git.push",
		Audit:      []string{"path", "remote", "branch", "force"},
	}
}

func (t *GitPushTool) Plan(req Request) (*Plan, error) {
	path, err := gitPath(req)
	if err != nil {
		return nil, err
	}
	if _, err := gitRef(req, "remote"); err != nil {
		return nil, err
	}
	if _, err := gitRef(req, "branch"); err != nil {
		return nil, err
	}
	force, _ := req.Args["force"].(bool)
	risk := RiskWrite
	desc := "git push in " + relToRoot(req.Root, path)
	key := "git_push"
	if force {
		// Destructive: never auto-approved by policy or a session grant
		// (see Approver.Allow), so no grant key is shared with plain pushes.
		risk = RiskDestructive
		desc += " (force, with lease: rewrites the remote branch)"
		key = "git_push:force"
	}
	return &Plan{
		Description: desc,
		Risk:        risk,
		Args:        req.Args,
		GrantKey:    key,
	}, nil
}

func (t *GitPushTool) Execute(ctx context.Context, req Request) (*Result, error) {
	path, err := gitPath(req)
	if err != nil {
		return nil, err
	}
	args := []string{"push"}
	if force, _ := req.Args["force"].(bool); force {
		// --force-with-lease refuses to overwrite remote commits this clone
		// has not seen, so a forced push cannot silently drop someone's work.
		args = append(args, "--force-with-lease")
	}
	if setUpstream, _ := req.Args["set_upstream"].(bool); setUpstream {
		args = append(args, "-u")
	}
	remote, err := gitRef(req, "remote")
	if err != nil {
		return nil, err
	}
	branch, err := gitRef(req, "branch")
	if err != nil {
		return nil, err
	}
	if branch != "" && remote == "" {
		remote = "origin"
	}
	if remote != "" {
		args = append(args, "--", remote)
		if branch != "" {
			args = append(args, branch)
		}
	}
	out, err := gitOutputErr(ctx, path, args...)
	return &Result{OK: err == nil, Stdout: out, Stderr: stderrOf(err)}, nil
}

// gitPath resolves the repository directory (default: the project root),
// confined to the project root.
func gitPath(req Request) (string, error) {
	return optionalDir(req, "path")
}

// gitRef validates a remote or branch name supplied by the model. Values
// that start with "-" would be parsed by git as options (e.g.
// --receive-pack=<cmd>), so they are refused.
func gitRef(req Request, key string) (string, error) {
	v, _ := req.Args[key].(string)
	v = strings.TrimSpace(v)
	if strings.HasPrefix(v, "-") || strings.ContainsAny(v, " \t\n\r\x00") {
		return "", fmt.Errorf("git: invalid %s %q", key, v)
	}
	return v, nil
}

// gitOutput runs a git command and returns trimmed stdout (empty on error).
func gitOutput(ctx context.Context, dir string, args ...string) string {
	return gitRun(ctx, dir, args...)
}

// gitOutputErr runs git and returns stdout; the returned error carries stderr.
func gitOutputErr(ctx context.Context, dir string, args ...string) (string, error) {
	return gitRunErr(ctx, dir, args...)
}

func stderrOf(err error) string {
	if err == nil {
		return ""
	}
	if ee, ok := err.(*exec.ExitError); ok {
		return string(ee.Stderr)
	}
	return err.Error()
}

func gitRun(ctx context.Context, dir string, args ...string) string {
	out, _ := gitRunErr(ctx, dir, args...)
	return out
}

func gitRunErr(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = filterEnv(os.Environ())
	out, err := cmd.CombinedOutput()
	return string(out), err
}
