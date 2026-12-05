package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
)

// ToolSpec is a JSON-serializable description of a registered tool, suitable
// for forwarding to the gateway as an OpenAI-shaped function definition.
type ToolSpec struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

// DescribeAll returns OpenAI-style tool specs for every registered tool,
// sorted by name so the request (and the provider's prompt cache) is stable.
func DescribeAll() []ToolSpec {
	list := List()
	specs := make([]ToolSpec, 0, len(list))
	for _, t := range list {
		s := t.Spec()
		specs = append(specs, ToolSpec{
			Name:        s.Name,
			Description: s.Description,
			Parameters:  asParams(s.Args),
		})
	}
	sort.Slice(specs, func(i, j int) bool { return specs[i].Name < specs[j].Name })
	return specs
}

// asParams normalizes an Args declaration into a JSON-schema parameters object.
func asParams(args any) map[string]any {
	switch v := args.(type) {
	case map[string]any:
		if v["type"] == "object" {
			return v
		}
		p := map[string]any{"type": "object"}
		for k, val := range v {
			p[k] = val
		}
		return p
	default:
		return map[string]any{"type": "object"}
	}
}

// Decision is the user's answer to an approval prompt.
type Decision int

const (
	// Deny refuses the call; the model is told it was denied.
	Deny Decision = iota
	// AllowOnce runs this call only.
	AllowOnce
	// AllowSession runs this call and every later call with the same grant
	// key (all file writes, or the same exact command) until the process exits.
	AllowSession
)

// ApprovalRequest is what the user is shown before a write or command runs.
type ApprovalRequest struct {
	Tool        string
	Risk        Risk
	Description string
	Path        string // file tools: target relative to the project root
	Command     string // run_command: the exact command line
	Diff        string // write tools: unified diff of the change
	// Warning is shown prominently, e.g. "weakens tests: removes 2 test
	// function(s) in a_test.go". Such calls are never auto-approved.
	Warning string
}

// Approver decides whether a planned tool call may run.
//
// Reads inside the project root run without asking (confinement already
// rejected anything outside it). Writes, commands and git mutations need an
// explicit yes: from Prompt, from an earlier "allow for session" answer, or
// from AutoYes (the --yes flag). Without a Prompt (non-interactive) and
// without AutoYes they are always denied — a config "allow" policy does not
// change that. A "deny" policy refuses the tool outright.
//
// Destructive actions (RiskDestructive, e.g. a forced git push) are never
// approved by a config "allow" policy or by an earlier "allow for session"
// answer: interactively they are asked every time, and without a Prompt
// they run only under an explicit AutoYes (--yes).
type Approver struct {
	Policy PolicyMap
	// Prompt asks the user. nil means non-interactive.
	Prompt func(ctx context.Context, req ApprovalRequest) Decision
	// AutoYes approves every non-denied call. Only set from an explicit --yes.
	// In an interactive session destructive actions still ask.
	AutoYes bool

	mu      sync.Mutex
	granted map[string]bool
}

// Allow reports whether the call described by spec/plan may run.
func (a *Approver) Allow(ctx context.Context, spec Spec, plan *Plan) bool {
	if a == nil {
		a = &Approver{}
	}
	policy := a.Policy.PolicyFor(spec.Name, spec)
	if policy == PolicyDeny {
		return false
	}
	if plan.Risk == RiskRead && policy != PolicyAsk {
		return true
	}
	if plan.Risk == RiskDestructive || plan.WeakensTests != "" {
		return a.allowDestructive(ctx, spec, plan)
	}

	key := plan.GrantKey
	if key == "" {
		key = spec.Name
	}
	a.mu.Lock()
	granted := a.granted[key]
	a.mu.Unlock()
	switch {
	case granted, a.AutoYes:
		return true
	case a.Prompt == nil:
		return false
	case policy == PolicyAllow:
		return true // explicit user-level allow, interactive sessions only
	}

	switch a.ask(ctx, spec, plan) {
	case AllowSession:
		a.mu.Lock()
		if a.granted == nil {
			a.granted = map[string]bool{}
		}
		a.granted[key] = true
		a.mu.Unlock()
		return true
	case AllowOnce:
		return true
	default:
		return false
	}
}

// allowDestructive approves a destructive action or one that weakens the
// tests: interactively only by an answer to this very prompt ("allow for
// session" counts once and is not remembered); non-interactively a
// destructive action only under an explicit --yes, and a test-weakening one
// never.
func (a *Approver) allowDestructive(ctx context.Context, spec Spec, plan *Plan) bool {
	if a.Prompt == nil {
		return a.AutoYes && plan.WeakensTests == ""
	}
	d := a.ask(ctx, spec, plan)
	return d == AllowOnce || d == AllowSession
}

// approvalObserverKey carries a func(waiting bool) in a context.
type approvalObserverKey struct{}

// WithApprovalObserver returns a context whose approval prompts call
// observe(true) before asking the user and observe(false) after the answer
// (e.g. to show a run as awaiting_approval).
func WithApprovalObserver(ctx context.Context, observe func(waiting bool)) context.Context {
	return context.WithValue(ctx, approvalObserverKey{}, observe)
}

func (a *Approver) ask(ctx context.Context, spec Spec, plan *Plan) Decision {
	if observe, ok := ctx.Value(approvalObserverKey{}).(func(bool)); ok && observe != nil {
		observe(true)
		defer observe(false)
	}
	return a.Prompt(ctx, ApprovalRequest{
		Tool:        spec.Name,
		Risk:        plan.Risk,
		Description: plan.Description,
		Path:        plan.Path,
		Command:     plan.Command,
		Diff:        plan.Diff,
		Warning:     plan.WeakensTests,
	})
}

// CallResult is the outcome of one model tool call.
type CallResult struct {
	Content string // tool-role message content returned to the model
	IsError bool   // the call failed or was refused
	Denied  bool   // the user (or policy) refused it
	Diff    string // write tools: the diff that was applied
	Path    string // file tools: target relative to the project root
	// Change is the file write that was applied (nil for anything else).
	Change *FileChange
}

// Options tune one Execute call.
type Options struct {
	// Mode ModePlan refuses everything but reads, without asking.
	Mode Mode
	// Checkpoint, when set, saves each file's previous state before an
	// approved write (for undo). If it fails, the write is refused.
	Checkpoint Checkpointer
}

// Execute plans, approves and runs one tool call from the model. Failures are
// reported in the result (the model needs to see them), never as a Go error.
// root is the project root every path is confined to.
func Execute(ctx context.Context, name, rawArgs, root string, approver *Approver) CallResult {
	return ExecuteWith(ctx, name, rawArgs, root, approver, Options{})
}

// ExecuteWith is Execute with options (mode, checkpoints).
func ExecuteWith(ctx context.Context, name, rawArgs, root string, approver *Approver, opts Options) CallResult {
	tool, err := Get(name)
	if err != nil {
		return CallResult{Content: "error: unknown tool " + name, IsError: true}
	}
	var args map[string]any
	if strings.TrimSpace(rawArgs) == "" {
		rawArgs = "{}"
	}
	if err := json.Unmarshal([]byte(rawArgs), &args); err != nil {
		return CallResult{Content: fmt.Sprintf("error: invalid arguments JSON for %s: %v", name, err), IsError: true}
	}

	req := Request{Args: args, Root: root}
	plan, err := tool.Plan(req)
	if err != nil {
		return CallResult{Content: "error: " + err.Error(), IsError: true}
	}
	if opts.Mode == ModePlan && (!AllowedIn(opts.Mode, tool.Spec()) || plan.Risk != RiskRead) {
		res := planModeRefusal(plan.Description)
		res.Path = plan.Path
		return res
	}
	if !approver.Allow(ctx, tool.Spec(), plan) {
		if plan.WeakensTests != "" {
			return CallResult{
				Content: fmt.Sprintf("Refused (%s): %s. Changes that delete tests, remove test cases or skip tests are never approved automatically. "+
					"Fix the code so the existing tests pass; if a test is genuinely wrong, explain why and ask the user.", plan.Description, plan.WeakensTests),
				IsError: true,
				Denied:  true,
				Path:    plan.Path,
			}
		}
		return CallResult{
			Content: fmt.Sprintf("The user denied this tool call (%s). Do not retry it; ask the user how to proceed if it is needed.", plan.Description),
			IsError: true,
			Denied:  true,
			Path:    plan.Path,
		}
	}

	var change *FileChange
	if plan.WritesFile {
		if err := verifyUnchanged(plan); err != nil {
			if errors.Is(err, errChangedOnDisk) {
				return changedOnDiskResult(plan)
			}
			return CallResult{Content: "error: " + err.Error(), IsError: true, Path: plan.Path}
		}
		change = &FileChange{Path: plan.Path, Existed: plan.Existed, Before: plan.Before, After: plan.After}
		if opts.Checkpoint != nil {
			if err := opts.Checkpoint.Checkpoint(ctx, *change); err != nil {
				return CallResult{
					Content: fmt.Sprintf("error: could not save a checkpoint for %s, so nothing was written: %v", plan.Path, err),
					IsError: true,
					Path:    plan.Path,
				}
			}
		}
	}

	res, err := tool.Execute(ctx, req)
	if err != nil {
		return CallResult{Content: "error: " + err.Error(), IsError: true, Path: plan.Path}
	}
	out := CallResult{
		Content: formatResult(res),
		IsError: res != nil && !res.OK,
		Diff:    plan.Diff,
		Path:    plan.Path,
	}
	if !out.IsError {
		out.Change = change
	}
	return out
}

// formatResult serializes a tool result into a compact tool-role string.
func formatResult(res *Result) string {
	if res == nil {
		return "OK"
	}
	var parts []string
	if res.Stdout != "" {
		parts = append(parts, res.Stdout)
	}
	if res.Stderr != "" {
		parts = append(parts, "[stderr]\n"+res.Stderr)
	}
	if res.Data != nil {
		b, err := json.Marshal(res.Data)
		if err != nil {
			b = []byte(fmt.Sprintf("%v", res.Data))
		}
		parts = append(parts, string(b))
	}
	if len(parts) == 0 {
		return "OK"
	}
	return strings.Join(parts, "\n")
}
