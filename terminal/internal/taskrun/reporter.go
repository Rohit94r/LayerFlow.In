package taskrun

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/tools"
)

// maxTestOutput is the tail of test output sent to the server (its cap is 8000).
const maxTestOutput = 6000

// Reporter turns one agent run into task events.
type Reporter struct {
	Sender    *Sender
	TaskID    string
	RunID     string
	SessionID string
	// OnClosed is called (once) when the server reports the task finished
	// (for example cancelled from the web), so the run can stop.
	OnClosed func()

	mu      sync.Mutex
	seq     int
	status  string // last status reported
	files   map[string]*fileState
	tokens  cloud.TokenUsage
	cost    int64
	closed  bool
	started bool
}

type fileState struct {
	existed bool
	before  string
	after   string
}

// NewReporter creates a Reporter for a run of an accepted task.
func NewReporter(s *Sender, taskID, runID, sessionID string) *Reporter {
	return &Reporter{Sender: s, TaskID: taskID, RunID: runID, SessionID: sessionID, files: map[string]*fileState{}, status: cloud.TaskAccepted}
}

func (r *Reporter) key() string {
	r.seq++
	return fmt.Sprintf("%s:%s:%d", r.TaskID, r.RunID, r.seq)
}

// emit queues one event. Callers hold r.mu.
func (r *Reporter) emit(typ, summary string, data *cloud.TaskEventData, status string) {
	if status != "" && status == r.status {
		status = ""
		if typ == "status" && data == nil {
			return
		}
	}
	if status != "" {
		r.status = status
	}
	req := cloud.TaskEventRequest{IdempotencyKey: r.key(), Type: typ, Summary: summary, Data: data, Status: status}
	if err := r.Sender.Enqueue(context.Background(), r.TaskID, req); err != nil {
		slog.Warn("task event not spooled", "task", r.TaskID, "type", typ, "err", err)
	}
	if !r.closed && r.Sender.Closed(r.TaskID) {
		r.closed = true
		if r.OnClosed != nil {
			go r.OnClosed()
		}
	}
}

// SetSession records the lf session the work happens in.
func (r *Reporter) SetSession(id string) {
	r.mu.Lock()
	r.SessionID = id
	r.mu.Unlock()
}

// Start reports status in_progress (a no-op when it already is).
func (r *Reporter) Start(summary string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.started = true
	r.emit("status", summary, &cloud.TaskEventData{SessionID: r.SessionID}, cloud.TaskInProgress)
}

// OnStatus follows the agent's approval waits: awaiting_approval while a
// prompt is open, in_progress again once it is answered. Final statuses are
// reported by Finish.
func (r *Reporter) OnStatus(s agent.Status) {
	r.mu.Lock()
	defer r.mu.Unlock()
	switch s {
	case agent.StatusAwaitingApproval:
		r.emit("status", "waiting for approval on the device", nil, cloud.TaskAwaitingApproval)
	case agent.StatusRunning:
		if r.started && r.status == cloud.TaskAwaitingApproval {
			r.emit("status", "approval answered, working", nil, cloud.TaskInProgress)
		}
	}
}

// OnToolResult records an applied file write and reports the changed files.
func (r *Reporter) OnToolResult(_ cloud.ToolCall, res tools.CallResult) {
	if res.Change == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	c := res.Change
	if st, ok := r.files[c.Path]; ok {
		st.after = c.After
	} else {
		r.files[c.Path] = &fileState{existed: c.Existed, before: c.Before, after: c.After}
	}
	files, stats := r.snapshot()
	r.emit("file_changed", "changed "+c.Path, &cloud.TaskEventData{FilesChanged: files, DiffStats: &stats, SessionID: r.SessionID}, "")
}

// OnVerify reports one test run.
func (r *Reporter) OnVerify(ev agent.VerifyEvent) {
	r.mu.Lock()
	defer r.mu.Unlock()
	exit := 1
	summary := "tests failed: " + ev.Command
	switch {
	case ev.Run.Passed:
		exit, summary = 0, "tests pass: "+ev.Command
	case ev.Run.Blocked:
		summary = "tests not run (not approved): " + ev.Command
	}
	tr := &cloud.TestResult{Command: ev.Command, ExitCode: &exit, Output: tail(ev.Run.Output, maxTestOutput)}
	r.emit("test_result", summary, &cloud.TaskEventData{Tests: tr, Command: ev.Command, ExitCode: &exit}, "")
}

// OnTurn accumulates token and cost usage.
func (r *Reporter) OnTurn(_ cloud.Message, u cloud.Usage) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.tokens.Input += u.PromptTokens
	r.tokens.Output += u.CompletionTokens
	r.cost += u.CostMicro
}

// Handlers returns the reporter's agent callbacks.
func (r *Reporter) Handlers() agent.Handlers {
	return agent.Handlers{OnStatus: r.OnStatus, OnToolResult: r.OnToolResult, OnVerify: r.OnVerify, OnTurn: r.OnTurn}
}

// Finish reports the final status with the run's totals and flushes whatever
// is still spooled once more.
func (r *Reporter) Finish(o agent.Outcome, runErr error) {
	r.mu.Lock()
	status := FinalStatus(o.Status)
	summary := o.String()
	if runErr != nil && o.Detail == "" {
		summary = string(o.Status) + " — " + runErr.Error()
	}
	files, stats := r.snapshot()
	data := &cloud.TaskEventData{FilesChanged: files, DiffStats: &stats, SessionID: r.SessionID}
	if r.tokens.Input+r.tokens.Output > 0 {
		t := r.tokens
		data.Tokens = &t
	}
	if r.cost > 0 {
		c := r.cost
		data.CostMicro = &c
	}
	if o.TestCommand != "" {
		data.Command = o.TestCommand
	}
	if o.Status != agent.StatusCompleted {
		data.Remaining = []string{summary}
	}
	r.emit("status", truncate(summary, 4000), data, status)
	r.mu.Unlock()
	r.Sender.Retry(context.Background())
}

// FinalStatus maps a run outcome to a task status.
func FinalStatus(s agent.Status) string {
	switch s {
	case agent.StatusCompleted:
		return cloud.TaskCompleted
	case agent.StatusBlocked:
		return cloud.TaskBlocked
	case agent.StatusCancelled:
		return cloud.TaskCancelled
	}
	return cloud.TaskFailed
}

// snapshot is the cumulative changed-file list with net diff stats
// (first before-state against latest after-state). Callers hold r.mu.
func (r *Reporter) snapshot() ([]cloud.FileChange, cloud.DiffStats) {
	paths := make([]string, 0, len(r.files))
	for p := range r.files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var out []cloud.FileChange
	var stats cloud.DiffStats
	for _, p := range paths {
		st := r.files[p]
		add, del := LineDiff(st.before, st.after)
		status := "modified"
		if !st.existed {
			status = "added"
		}
		if len(out) < 500 {
			out = append(out, cloud.FileChange{Path: p, Status: status, Additions: add, Deletions: del})
		}
		stats.Files++
		stats.Additions += add
		stats.Deletions += del
	}
	return out, stats
}

// LineDiff counts added and removed lines between two texts (longest common
// subsequence on lines; very large inputs fall back to a multiset count).
func LineDiff(before, after string) (added, removed int) {
	a, b := splitLines(before), splitLines(after)
	// Trim the common prefix and suffix first: most edits are local.
	for len(a) > 0 && len(b) > 0 && a[0] == b[0] {
		a, b = a[1:], b[1:]
	}
	for len(a) > 0 && len(b) > 0 && a[len(a)-1] == b[len(b)-1] {
		a, b = a[:len(a)-1], b[:len(b)-1]
	}
	if len(a) == 0 || len(b) == 0 {
		return len(b), len(a)
	}
	if len(a)*len(b) > 4_000_000 {
		counts := map[string]int{}
		for _, l := range a {
			counts[l]++
		}
		common := 0
		for _, l := range b {
			if counts[l] > 0 {
				counts[l]--
				common++
			}
		}
		return len(b) - common, len(a) - common
	}
	prev := make([]int, len(b)+1)
	cur := make([]int, len(b)+1)
	for i := 1; i <= len(a); i++ {
		for j := 1; j <= len(b); j++ {
			switch {
			case a[i-1] == b[j-1]:
				cur[j] = prev[j-1] + 1
			case prev[j] >= cur[j-1]:
				cur[j] = prev[j]
			default:
				cur[j] = cur[j-1]
			}
		}
		prev, cur = cur, prev
	}
	lcs := prev[len(b)]
	return len(b) - lcs, len(a) - lcs
}

func splitLines(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(s, "\n"), "\n")
}

func tail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "[… cut …]\n" + s[len(s)-n:]
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
