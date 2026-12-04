package tools

import (
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/aymanbagabas/go-udiff"
	"github.com/bmatcuk/doublestar/v4"
)

func init() {
	_ = Register(&ReadFileTool{})
	_ = Register(&ListDirTool{})
	_ = Register(&SearchFilesTool{})
	_ = Register(&GrepTool{})
	_ = Register(&WriteFileTool{})
	_ = Register(&EditFileTool{})
	_ = Register(&RunCommandTool{})
	_ = Register(&GitStatusTool{})
	_ = Register(&GitDiffTool{})
	_ = Register(&GitLogTool{})
	_ = Register(&GitPullTool{})
	_ = Register(&GitPushTool{})
}

// Output caps keep a single tool result from flooding the model context.
const (
	maxReadBytes    = 200 * 1024
	maxOutputBytes  = 64 * 1024
	maxGrepMatches  = 500
	maxGlobMatches  = 1000
	maxGrepFileSize = 4 * 1024 * 1024

	defaultCommandTimeout = 120 * time.Second
	maxCommandTimeout     = 10 * time.Minute
)

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

type ReadFileTool struct{}

func (t *ReadFileTool) Spec() Spec {
	return Spec{
		Name:        "read_file",
		Description: "Read a text file inside the project. Paths are relative to the project root.",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "File path relative to the project root",
				},
			},
			"required": []string{"path"},
		},
		Risk:       RiskRead,
		Permission: "fs.read",
		Audit:      []string{"path"},
	}
}

func (t *ReadFileTool) Plan(req Request) (*Plan, error) {
	path, err := confinedArg(req, "path")
	if err != nil {
		return nil, err
	}
	return &Plan{
		Description: "Read " + relToRoot(req.Root, path),
		Risk:        RiskRead,
		Args:        req.Args,
		Path:        relToRoot(req.Root, path),
	}, nil
}

func (t *ReadFileTool) Execute(_ context.Context, req Request) (*Result, error) {
	path, err := confinedArg(req, "path")
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read_file: %w", err)
	}
	text := string(data)
	if len(data) > maxReadBytes {
		text = string(data[:maxReadBytes]) + fmt.Sprintf("\n[truncated: file is %d bytes, showing the first %d]", len(data), maxReadBytes)
	}
	return &Result{OK: true, Stdout: text}, nil
}

// ---------------------------------------------------------------------------
// list_dir
// ---------------------------------------------------------------------------

type ListDirTool struct{}

func (t *ListDirTool) Spec() Spec {
	return Spec{
		Name:        "list_dir",
		Description: "List the entries in a project directory (default: the project root).",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "Directory relative to the project root (default \".\")",
				},
			},
		},
		Risk:       RiskRead,
		Permission: "fs.read",
		Audit:      []string{"path"},
	}
}

func (t *ListDirTool) Plan(req Request) (*Plan, error) {
	path, err := optionalDir(req, "path")
	if err != nil {
		return nil, err
	}
	return &Plan{Description: "List " + relToRoot(req.Root, path), Risk: RiskRead, Args: req.Args, Path: relToRoot(req.Root, path)}, nil
}

func (t *ListDirTool) Execute(_ context.Context, req Request) (*Result, error) {
	path, err := optionalDir(req, "path")
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, fmt.Errorf("list_dir: %w", err)
	}
	var b strings.Builder
	for _, e := range entries {
		b.WriteString(e.Name())
		if e.IsDir() {
			b.WriteByte('/')
		}
		b.WriteByte('\n')
	}
	return &Result{OK: true, Stdout: b.String()}, nil
}

// ---------------------------------------------------------------------------
// search_files
// ---------------------------------------------------------------------------

type SearchFilesTool struct{}

func (t *SearchFilesTool) Spec() Spec {
	return Spec{
		Name:        "search_files",
		Description: "Find project files whose path matches a glob pattern (supports **, e.g. **/*.go).",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"pattern": map[string]any{
					"type":        "string",
					"description": "Glob pattern relative to path, e.g. **/*.go or src/**/*.ts",
				},
				"path": map[string]any{
					"type":        "string",
					"description": "Directory to search from, relative to the project root (default \".\")",
				},
			},
			"required": []string{"pattern"},
		},
		Risk:       RiskRead,
		Permission: "fs.read",
		Audit:      []string{"pattern", "path"},
	}
}

func (t *SearchFilesTool) Plan(req Request) (*Plan, error) {
	pattern, err := globPattern(req)
	if err != nil {
		return nil, err
	}
	return &Plan{Description: fmt.Sprintf("Find files matching %q", pattern), Risk: RiskRead, Args: req.Args}, nil
}

func (t *SearchFilesTool) Execute(_ context.Context, req Request) (*Result, error) {
	pattern, err := globPattern(req)
	if err != nil {
		return nil, err
	}
	dir, err := optionalDir(req, "path")
	if err != nil {
		return nil, err
	}
	// fs.FS paths cannot contain ".." or start with "/", so the walk cannot
	// leave dir no matter what the pattern says.
	matches, err := doublestar.Glob(os.DirFS(dir), pattern)
	if err != nil {
		return nil, fmt.Errorf("search_files: %w", err)
	}
	sort.Strings(matches)
	out := strings.Join(capList(matches, maxGlobMatches), "\n")
	if len(matches) == 0 {
		out = "no matches"
	}
	return &Result{OK: true, Stdout: out}, nil
}

func globPattern(req Request) (string, error) {
	pattern, _ := req.Args["pattern"].(string)
	pattern = filepath.ToSlash(strings.TrimSpace(pattern))
	if pattern == "" {
		return "", fmt.Errorf("pattern is required")
	}
	if !fs.ValidPath(strings.TrimPrefix(pattern, "./")) || strings.Contains(pattern, ":") {
		return "", fmt.Errorf("%w: pattern %q must be relative and must not contain \"..\"", ErrOutsideRoot, pattern)
	}
	if !doublestar.ValidatePattern(pattern) {
		return "", fmt.Errorf("invalid glob pattern %q", pattern)
	}
	return strings.TrimPrefix(pattern, "./"), nil
}

// ---------------------------------------------------------------------------
// grep
// ---------------------------------------------------------------------------

type GrepTool struct{}

func (t *GrepTool) Spec() Spec {
	return Spec{
		Name:        "grep",
		Description: "Search project file contents for lines matching a regular expression (Go RE2 syntax).",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"pattern": map[string]any{
					"type":        "string",
					"description": "Regular expression to match",
				},
				"path": map[string]any{
					"type":        "string",
					"description": "File or directory relative to the project root (default \".\")",
				},
				"include": map[string]any{
					"type":        "string",
					"description": "Only search files whose name matches this glob, e.g. *.go",
				},
			},
			"required": []string{"pattern"},
		},
		Risk:       RiskRead,
		Permission: "fs.read",
		Audit:      []string{"pattern", "path"},
	}
}

func (t *GrepTool) Plan(req Request) (*Plan, error) {
	pattern, _ := req.Args["pattern"].(string)
	if _, err := regexp.Compile(pattern); err != nil || pattern == "" {
		return nil, fmt.Errorf("grep: invalid pattern %q", pattern)
	}
	return &Plan{Description: fmt.Sprintf("Search for %q", pattern), Risk: RiskRead, Args: req.Args}, nil
}

func (t *GrepTool) Execute(_ context.Context, req Request) (*Result, error) {
	pattern, _ := req.Args["pattern"].(string)
	re, err := regexp.Compile(pattern)
	if err != nil || pattern == "" {
		return nil, fmt.Errorf("grep: invalid pattern %q", pattern)
	}
	start, err := optionalDir(req, "path")
	if err != nil {
		return nil, err
	}
	include, _ := req.Args["include"].(string)

	var out []string
	truncated := false
	walkErr := filepath.WalkDir(start, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // skip unreadable entries
		}
		if d.IsDir() {
			name := d.Name()
			if path != start && (name == ".git" || name == "node_modules" || name == "vendor" || strings.HasPrefix(name, ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		// WalkDir does not follow symlinks; skip symlinked files too so a link
		// to /etc/passwd inside the project cannot be read through grep.
		if d.Type()&fs.ModeSymlink != 0 || !d.Type().IsRegular() {
			return nil
		}
		if include != "" {
			if ok, _ := filepath.Match(include, d.Name()); !ok {
				return nil
			}
		}
		if info, err := d.Info(); err != nil || info.Size() > maxGrepFileSize {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil || bytes.IndexByte(data, 0) >= 0 { // unreadable or binary
			return nil
		}
		rel := relToRoot(req.Root, path)
		for i, line := range strings.Split(string(data), "\n") {
			if re.MatchString(line) {
				if len(out) >= maxGrepMatches {
					truncated = true
					return filepath.SkipAll
				}
				out = append(out, fmt.Sprintf("%s:%d: %s", rel, i+1, strings.TrimSpace(line)))
			}
		}
		return nil
	})
	if walkErr != nil {
		return nil, fmt.Errorf("grep: %w", walkErr)
	}
	text := strings.Join(out, "\n")
	if len(out) == 0 {
		text = "no matches"
	}
	if truncated {
		text += fmt.Sprintf("\n[truncated at %d matches]", maxGrepMatches)
	}
	return &Result{OK: true, Stdout: text}, nil
}

// ---------------------------------------------------------------------------
// write_file
// ---------------------------------------------------------------------------

type WriteFileTool struct{}

func (t *WriteFileTool) Spec() Spec {
	return Spec{
		Name:        "write_file",
		Description: "Create or overwrite a project file with the given content. The user sees a diff and must approve.",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "File path relative to the project root",
				},
				"content": map[string]any{
					"type":        "string",
					"description": "Full file content to write",
				},
			},
			"required": []string{"path", "content"},
		},
		Risk:       RiskWrite,
		Permission: "fs.write",
		Audit:      []string{"path"},
	}
}

func (t *WriteFileTool) Plan(req Request) (*Plan, error) {
	path, err := confinedArg(req, "path")
	if err != nil {
		return nil, err
	}
	content, ok := req.Args["content"].(string)
	if !ok {
		return nil, fmt.Errorf("missing required argument %q", "content")
	}
	return writePlan(req.Root, path, readIfExists(path), content), nil
}

func (t *WriteFileTool) Execute(_ context.Context, req Request) (*Result, error) {
	path, err := confinedArg(req, "path")
	if err != nil {
		return nil, err
	}
	content, _ := req.Args["content"].(string)
	snapshot := snapshotPre(path)
	if err := writeFile(path, content); err != nil {
		return nil, fmt.Errorf("write_file: %w", err)
	}
	return &Result{OK: true, Stdout: fmt.Sprintf("wrote %s (%d bytes)", relToRoot(req.Root, path), len(content)), Snapshot: snapshot}, nil
}

// ---------------------------------------------------------------------------
// edit_file
// ---------------------------------------------------------------------------

// Edit describes a single text replacement to apply to a file.
type Edit struct {
	Old string `json:"old"` // Exact text to find (must occur exactly once)
	New string `json:"new"` // Replacement text
}

type EditFileTool struct{}

func (t *EditFileTool) Spec() Spec {
	return Spec{
		Name:        "edit_file",
		Description: "Replace exact text in a project file. Each edit's \"old\" must match exactly once; include enough surrounding lines to make it unique. The user sees a diff and must approve.",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "File path relative to the project root",
				},
				"edits": map[string]any{
					"type":        "array",
					"description": "Replacements applied in order",
					"items": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"old": map[string]any{"type": "string", "description": "Exact existing text"},
							"new": map[string]any{"type": "string", "description": "Replacement text"},
						},
						"required": []string{"old", "new"},
					},
				},
			},
			"required": []string{"path", "edits"},
		},
		Risk:       RiskWrite,
		Permission: "fs.write",
		Audit:      []string{"path"},
	}
}

func (t *EditFileTool) Plan(req Request) (*Plan, error) {
	path, before, after, err := t.apply(req)
	if err != nil {
		return nil, err
	}
	return writePlan(req.Root, path, before, after), nil
}

func (t *EditFileTool) Execute(_ context.Context, req Request) (*Result, error) {
	path, before, after, err := t.apply(req)
	if err != nil {
		return nil, err
	}
	if err := writeFile(path, after); err != nil {
		return nil, fmt.Errorf("edit_file: %w", err)
	}
	return &Result{
		OK:       true,
		Stdout:   fmt.Sprintf("edited %s", relToRoot(req.Root, path)),
		Snapshot: &Snapshot{Path: path, Content: before, Kind: "pre"},
	}, nil
}

// apply computes the edited content in memory without touching the disk, so
// Plan can show the exact diff and refuse ambiguous edits before asking.
func (t *EditFileTool) apply(req Request) (path, before, after string, err error) {
	path, err = confinedArg(req, "path")
	if err != nil {
		return "", "", "", err
	}
	editsRaw, ok := req.Args["edits"].([]any)
	if !ok || len(editsRaw) == 0 {
		return "", "", "", fmt.Errorf("edit_file: edits must be a non-empty array")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", "", "", fmt.Errorf("edit_file: %w", err)
	}
	before = string(data)
	after = before
	for i, raw := range editsRaw {
		obj, ok := raw.(map[string]any)
		if !ok {
			return "", "", "", fmt.Errorf("edit_file: edits[%d] must be an object with \"old\" and \"new\"", i)
		}
		oldStr, _ := obj["old"].(string)
		newStr, _ := obj["new"].(string)
		if oldStr == "" {
			return "", "", "", fmt.Errorf("edit_file: edits[%d].old must not be empty", i)
		}
		switch n := strings.Count(after, oldStr); n {
		case 0:
			return "", "", "", fmt.Errorf("edit_file: edits[%d].old not found in %s", i, relToRoot(req.Root, path))
		case 1:
			after = strings.Replace(after, oldStr, newStr, 1)
		default:
			return "", "", "", fmt.Errorf("edit_file: edits[%d].old matches %d times in %s; include more surrounding text", i, n, relToRoot(req.Root, path))
		}
	}
	return path, before, after, nil
}

// ---------------------------------------------------------------------------
// run_command
// ---------------------------------------------------------------------------

type RunCommandTool struct{}

func (t *RunCommandTool) Spec() Spec {
	return Spec{
		Name:        "run_command",
		Description: "Run a shell command in the project and return its output and exit code. The user must approve every command.",
		Args: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"command": map[string]any{
					"type":        "string",
					"description": "Shell command to execute",
				},
				"cwd": map[string]any{
					"type":        "string",
					"description": "Working directory relative to the project root (default \".\")",
				},
				"timeout": map[string]any{
					"type":        "integer",
					"description": "Timeout in seconds (default 120, max 600)",
				},
			},
			"required": []string{"command"},
		},
		Risk:       RiskExec,
		Permission: "shell.run",
		Audit:      []string{"command"},
	}
}

func (t *RunCommandTool) Plan(req Request) (*Plan, error) {
	command, _ := req.Args["command"].(string)
	if strings.TrimSpace(command) == "" {
		return nil, fmt.Errorf("run_command: command is required")
	}
	if _, err := optionalDir(req, "cwd"); err != nil {
		return nil, err
	}
	desc, risk := "Run: "+command, RiskExec
	if why := destructiveCommand(command); why != "" {
		desc, risk = "Run (destructive: "+why+"): "+command, RiskDestructive
	}
	return &Plan{
		Description:  desc,
		Risk:         risk,
		Args:         req.Args,
		Command:      command,
		GrantKey:     "run_command:" + command,
		WeakensTests: commandDeletesTests(command),
	}, nil
}

func (t *RunCommandTool) Execute(ctx context.Context, req Request) (*Result, error) {
	command, _ := req.Args["command"].(string)
	if strings.TrimSpace(command) == "" {
		return nil, fmt.Errorf("run_command: command is required")
	}
	dir, err := optionalDir(req, "cwd")
	if err != nil {
		return nil, err
	}

	timeout := defaultCommandTimeout
	if v, ok := req.Args["timeout"].(float64); ok && v > 0 {
		timeout = min(time.Duration(v)*time.Second, maxCommandTimeout)
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := ShellCommand(ctx, command)
	cmd.Dir = dir
	cmd.Env = filterEnv(os.Environ())
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err = cmd.Run()
	res := &Result{OK: err == nil, Stdout: tailCap(stdout.String()), Stderr: tailCap(stderr.String())}
	if err != nil {
		data := map[string]any{"exit_code": exitCode(err), "error": err.Error()}
		if ctx.Err() == context.DeadlineExceeded {
			data["error"] = fmt.Sprintf("timed out after %s", timeout)
		}
		res.Data = data
	}
	return res, nil
}

// commandDeletesTests flags a command line that removes or empties a test
// file (rm, git rm, mv away, truncate, > redirect). A heuristic: it only
// sees test files named on the command line.
func commandDeletesTests(command string) string {
	fields := strings.Fields(command)
	deleting := false
	for i, f := range fields {
		switch f {
		case "rm", "unlink", "del", "rmdir", "truncate", "mv":
			deleting = true
		case ">":
			if i+1 < len(fields) && IsTestFile(fields[i+1]) {
				return "weakens tests: the command overwrites test file " + fields[i+1]
			}
		}
	}
	if !deleting {
		return ""
	}
	for _, f := range fields {
		if IsTestFile(strings.Trim(f, `"'`)) {
			return "weakens tests: the command deletes or moves test file " + strings.Trim(f, `"'`)
		}
	}
	return ""
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

// confinedArg reads a required path argument and confines it to the root.
func confinedArg(req Request, key string) (string, error) {
	p, err := argString(req, key)
	if err != nil {
		return "", err
	}
	return Confine(req.Root, p)
}

// optionalDir reads an optional directory argument (default: the root) and
// confines it to the root.
func optionalDir(req Request, key string) (string, error) {
	p, _ := req.Args[key].(string)
	if strings.TrimSpace(p) == "" {
		p = "."
	}
	return Confine(req.Root, p)
}

// argString returns a required string argument from a tool request.
func argString(req Request, key string) (string, error) {
	v, ok := req.Args[key]
	if !ok {
		return "", fmt.Errorf("missing required argument %q", key)
	}
	s, ok := v.(string)
	if !ok {
		return "", fmt.Errorf("argument %q must be a string", key)
	}
	return s, nil
}

func readIfExists(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return string(data)
}

func writeFile(path, content string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(content), 0o644)
}

// snapshotPre creates a pre-mutation snapshot of a file if it exists.
func snapshotPre(path string) *Snapshot {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return &Snapshot{Path: path, Content: string(data), Kind: "pre"}
}

// writePlan describes a file mutation.
func writePlan(root, path, before, after string) *Plan {
	rel := relToRoot(root, path)
	verb := "Edit "
	_, statErr := os.Stat(path)
	if statErr != nil {
		verb = "Create "
	}
	return &Plan{
		Description: verb + rel,
		Risk:        RiskWrite,
		Path:        rel,
		Diff:        udiff.Unified("a/"+rel, "b/"+rel, before, after),
		Snapshots:   []*Snapshot{snapshotPre(path)},
		GrantKey:    "fs.write",
		WritesFile:  true,
		Existed:     statErr == nil,
		Before:      before,
		After:       after,
		absPath:     path,

		WeakensTests: WeakensTests(rel, statErr == nil, before, after),
	}
}

func capList(items []string, n int) []string {
	if len(items) <= n {
		return items
	}
	out := append([]string{}, items[:n]...)
	return append(out, fmt.Sprintf("[truncated: %d more]", len(items)-n))
}

// headCap keeps the start of long output (diffs, logs).
func headCap(s string) string {
	if len(s) <= maxOutputBytes {
		return s
	}
	return s[:maxOutputBytes] + fmt.Sprintf("\n[truncated: showing the first %d of %d bytes]", maxOutputBytes, len(s))
}

// tailCap keeps the end of long command output, where errors usually are.
func tailCap(s string) string {
	if len(s) <= maxOutputBytes {
		return s
	}
	return fmt.Sprintf("[truncated: showing the last %d of %d bytes]\n", maxOutputBytes, len(s)) + s[len(s)-maxOutputBytes:]
}

// filterEnv removes provider secrets from the environment.
func filterEnv(env []string) []string {
	prefixes := []string{
		"OPENAI_",
		"ANTHROPIC_",
		"AZURE_",
		"GEMINI_",
		"GOOGLE_API_",
		"COHERE_",
		"HUGGINGFACE_",
		"MISTRAL_",
		"GROQ_",
		"DEEPSEEK_",
		"XAI_",
		"OPENROUTER_",
		"LF_API_KEY",
		"LF_SECRET",
		"LF_TOKEN",
	}
	filtered := make([]string, 0, len(env))
	for _, e := range env {
		skip := false
		for _, p := range prefixes {
			if strings.HasPrefix(strings.ToUpper(e), p) {
				skip = true
				break
			}
		}
		if !skip {
			filtered = append(filtered, e)
		}
	}
	return filtered
}

// exitCode extracts the exit code from an exec.ExitError.
func exitCode(err error) int {
	if err == nil {
		return 0
	}
	if exitErr, ok := err.(*exec.ExitError); ok {
		return exitErr.ExitCode()
	}
	return -1
}
