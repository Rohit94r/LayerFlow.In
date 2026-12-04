// Package agent is the coding-agent loop shared by the `lf` TUI and
// `lf chat -n`: stream a completion with the tool definitions, run the tool
// calls the model asks for (through the approval policy), feed the results
// back, and repeat until the model answers without calling a tool.
package agent

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/tools"
)

// DefaultMaxSteps bounds how many model turns one user message may take.
const DefaultMaxSteps = 25

// ErrMaxSteps is returned when the model keeps calling tools past MaxSteps.
var ErrMaxSteps = errors.New("agent stopped: too many tool steps")

// Chatter is the streaming model client (*cloud.Client satisfies it).
type Chatter interface {
	ChatStreamFull(ctx context.Context, opts cloud.ChatOptions, h cloud.StreamHandlers) (*cloud.ChatResponse, error)
}

// Handlers observe a run. All are optional and are called from Run's
// goroutine, in order.
type Handlers struct {
	// OnDelta receives streamed assistant text.
	OnDelta func(text string)
	// OnToolCall fires when the model has requested a tool, before approval.
	OnToolCall func(call cloud.ToolCall)
	// OnTurn fires after each model turn with the complete assistant message
	// (text and/or tool calls) and its usage.
	OnTurn func(msg cloud.Message, usage cloud.Usage)
	// OnToolResult fires after each tool call finished (or was refused).
	OnToolResult func(call cloud.ToolCall, res tools.CallResult)
	// OnVerify fires after each test run of RunTask's verification.
	OnVerify func(ev VerifyEvent)
	// OnStatus fires when RunTask's status changes: running, then
	// awaiting_approval/running around each approval prompt, then the final
	// status.
	OnStatus func(Status)
}

// Agent runs the model <-> tools loop for one project.
type Agent struct {
	Client    Chatter
	Model     string
	Root      string // project root; every tool is confined to it
	Approver  *tools.Approver
	MaxSteps  int
	ProjectID string // attributes spend to the linked project
	JobID     string
	// Mode is Build (default: approved writes and commands) or Plan
	// (read-only: only read tools are offered, mutations are refused and the
	// model is asked for a plan instead of edits).
	Mode tools.Mode
	// Checkpoints, when set, saves each file's previous state before an
	// approved write so the run can be undone (internal/checkpoints).
	Checkpoints tools.Checkpointer
	// Verify, when set, makes RunTask run the tests after a Build-mode run
	// that changed files and let the model repair failures (bounded).
	Verify *Verifier
	// Audit, when set, records every executed tool call (kind tool_run, or
	// tool_deny when refused) in the hash-chained audit log under SessionID.
	Audit     Auditor
	SessionID string
}

// Auditor records tool calls; internal/audit.Log satisfies it.
type Auditor interface {
	Append(session, kind, summary, detail string, metadata any) error
}

// maxAuditDetail caps the arguments stored per audit row (write_file
// arguments carry whole files).
const maxAuditDetail = 4 << 10

// audit writes one executed tool call to the audit log. A failure is logged,
// never fatal: the call already happened.
func (a *Agent) audit(name, args string, res tools.CallResult) {
	if a.Audit == nil {
		return
	}
	kind := "tool_run"
	if res.Denied {
		kind = "tool_deny"
	}
	summary := name
	if res.Path != "" {
		summary += " " + res.Path
	}
	if len(args) > maxAuditDetail {
		args = args[:maxAuditDetail] + fmt.Sprintf("… [%d bytes cut]", len(args)-maxAuditDetail)
	}
	meta := map[string]any{"is_error": res.IsError, "denied": res.Denied, "mode": a.Mode.String()}
	if res.Path != "" {
		meta["path"] = res.Path
	}
	if a.JobID != "" {
		meta["job_id"] = a.JobID
	}
	if err := a.Audit.Append(a.SessionID, kind, summary, args, meta); err != nil {
		slog.Warn("audit: record tool call", "tool", name, "err", err)
	}
}

// Tools returns the function definitions sent to the model in Build mode.
func Tools() []cloud.Tool { return ToolsFor(tools.ModeBuild) }

// ToolsFor returns the function definitions offered to the model in mode.
func ToolsFor(mode tools.Mode) []cloud.Tool {
	specs := tools.DescribeFor(mode)
	out := make([]cloud.Tool, 0, len(specs))
	for _, s := range specs {
		out = append(out, cloud.NewFunctionTool(s.Name, s.Description, s.Parameters))
	}
	return out
}

// Run continues the conversation in msgs (system prompt, history and the new
// user message) until the model replies without tool calls. It returns the
// messages it appended — assistant turns and tool results — so the caller can
// persist them; on error the returned slice is still a valid transcript
// (every tool call has a result).
func (a *Agent) Run(ctx context.Context, msgs []cloud.Message, h Handlers) ([]cloud.Message, error) {
	added, _, err := a.run(ctx, msgs, h, a.maxSteps())
	return added, err
}

func (a *Agent) maxSteps() int {
	if a.MaxSteps <= 0 {
		return DefaultMaxSteps
	}
	return a.MaxSteps
}

// run is Run with an explicit step budget; it also returns the steps used.
func (a *Agent) run(ctx context.Context, msgs []cloud.Message, h Handlers, maxSteps int) ([]cloud.Message, int, error) {
	toolDefs := ToolsFor(a.Mode)
	prompt := WithModePrompt(msgs, a.Mode)
	var added []cloud.Message

	for step := 0; step < maxSteps; step++ {
		resp, err := a.Client.ChatStreamFull(ctx, cloud.ChatOptions{
			Model:     a.Model,
			Messages:  prompt,
			Tools:     toolDefs,
			ProjectID: a.ProjectID,
			JobID:     a.JobID,
		}, cloud.StreamHandlers{OnDelta: h.OnDelta, OnToolCall: h.OnToolCall})
		if err != nil {
			return added, step, err
		}

		reply := cloud.Message{Role: "assistant"}
		if len(resp.Choices) > 0 {
			reply.Content = resp.Choices[0].Message.Content
			reply.ToolCalls = resp.Choices[0].Message.ToolCalls
		}
		if h.OnTurn != nil {
			h.OnTurn(reply, resp.Usage)
		}
		prompt = append(prompt, reply)
		added = append(added, reply)
		if len(reply.ToolCalls) == 0 {
			return added, step + 1, nil
		}

		for _, call := range reply.ToolCalls {
			// After a cancel, remaining calls still get a result so the
			// transcript stays valid for the next turn.
			res := tools.CallResult{Content: "error: cancelled by the user", IsError: true}
			if ctx.Err() == nil {
				res = tools.ExecuteWith(ctx, call.Function.Name, call.Function.Arguments, a.Root, a.Approver, tools.Options{Mode: a.Mode, Checkpoint: a.Checkpoints})
				a.audit(call.Function.Name, call.Function.Arguments, res)
			}
			if h.OnToolResult != nil {
				h.OnToolResult(call, res)
			}
			result := cloud.Message{Role: "tool", Content: res.Content, ToolCallID: call.ID}
			prompt = append(prompt, result)
			added = append(added, result)
		}
		if ctx.Err() != nil {
			return added, step + 1, ctx.Err()
		}
	}
	return added, maxSteps, fmt.Errorf("%w (%d)", ErrMaxSteps, maxSteps)
}
