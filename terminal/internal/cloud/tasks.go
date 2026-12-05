package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Task statuses (packages/contracts/src/task.ts).
const (
	TaskDraft            = "draft"
	TaskOffered          = "offered"
	TaskAccepted         = "accepted"
	TaskInProgress       = "in_progress"
	TaskAwaitingApproval = "awaiting_approval"
	TaskBlocked          = "blocked"
	TaskCompleted        = "completed"
	TaskFailed           = "failed"
	TaskCancelled        = "cancelled"
)

// TaskClosed reports whether a status is terminal.
func TaskClosed(status string) bool {
	return status == TaskCompleted || status == TaskFailed || status == TaskCancelled
}

// TaskFile is a file the plan expects to touch.
type TaskFile struct {
	Path   string `json:"path"`
	Reason string `json:"reason,omitempty"`
}

// FileChange is a file the run changed.
type FileChange struct {
	Path      string `json:"path"`
	Status    string `json:"status,omitempty"` // added, modified, deleted, renamed
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
}

// TestResult is one test run.
type TestResult struct {
	Command  string `json:"command,omitempty"`
	Passed   *int   `json:"passed,omitempty"`
	Failed   *int   `json:"failed,omitempty"`
	Skipped  *int   `json:"skipped,omitempty"`
	Total    *int   `json:"total,omitempty"`
	ExitCode *int   `json:"exitCode,omitempty"`
	Output   string `json:"output,omitempty"`
}

// Task mirrors packages/contracts taskSchema (the fields lf uses).
type Task struct {
	ID              string       `json:"id"`
	WorkspaceID     string       `json:"workspaceId"`
	ProjectID       string       `json:"projectId"`
	Title           string       `json:"title"`
	Requirements    string       `json:"requirements"`
	ProposedFiles   []TaskFile   `json:"proposedFiles"`
	AcceptanceTests []string     `json:"acceptanceTests"`
	BaseBranch      *string      `json:"baseBranch"`
	BudgetMicro     *int64       `json:"budgetMicro"`
	Status          string       `json:"status"`
	Version         int          `json:"version"`
	DeviceID        *string      `json:"deviceId"`
	FilesChanged    []FileChange `json:"filesChanged"`
	Tests           *TestResult  `json:"tests"`
	CostMicro       int64        `json:"costMicro"`
	LastCursor      int64        `json:"lastCursor"`
	CreatedAt       string       `json:"createdAt"`
	UpdatedAt       string       `json:"updatedAt"`
}

// TaskEvent mirrors taskEventSchema.
type TaskEvent struct {
	ID             string         `json:"id"`
	TaskID         string         `json:"taskId"`
	Cursor         int64          `json:"cursor"`
	IdempotencyKey string         `json:"idempotencyKey"`
	Actor          string         `json:"actor"`
	Type           string         `json:"type"`
	Summary        *string        `json:"summary"`
	Data           map[string]any `json:"data"`
	Status         *string        `json:"status"`
	CreatedAt      string         `json:"createdAt"`
}

// TokenUsage is the tokens a run used.
type TokenUsage struct {
	Input  int `json:"input"`
	Output int `json:"output"`
}

// DiffStats rolls up the changed files.
type DiffStats struct {
	Files     int `json:"files"`
	Additions int `json:"additions"`
	Deletions int `json:"deletions"`
}

// TaskEventData is the structured payload of an event.
type TaskEventData struct {
	FilesChanged []FileChange `json:"filesChanged,omitempty"`
	DiffStats    *DiffStats   `json:"diffStats,omitempty"`
	Tests        *TestResult  `json:"tests,omitempty"`
	Command      string       `json:"command,omitempty"`
	ExitCode     *int         `json:"exitCode,omitempty"`
	Tokens       *TokenUsage  `json:"tokens,omitempty"`
	CostMicro    *int64       `json:"costMicro,omitempty"`
	SessionID    string       `json:"sessionId,omitempty"`
	Checkpoint   string       `json:"checkpoint,omitempty"`
	Remaining    []string     `json:"remaining,omitempty"`
}

// TaskEventRequest is the body of POST /api/tasks/:id/events.
type TaskEventRequest struct {
	IdempotencyKey  string         `json:"idempotencyKey"`
	DeviceID        string         `json:"deviceId,omitempty"`
	Actor           string         `json:"actor,omitempty"`
	Type            string         `json:"type"`
	Summary         string         `json:"summary,omitempty"`
	Data            *TaskEventData `json:"data,omitempty"`
	Status          string         `json:"status,omitempty"`
	ExpectedVersion int            `json:"expectedVersion,omitempty"`
}

// TaskEventResult is the response of an event append.
type TaskEventResult struct {
	Event     TaskEvent `json:"event"`
	Task      Task      `json:"task"`
	Duplicate bool      `json:"duplicate"`
}

// TaskEventsPage is GET /api/tasks/:id/events.
type TaskEventsPage struct {
	Events  []TaskEvent `json:"events"`
	Cursor  int64       `json:"cursor"`
	HasMore bool        `json:"hasMore"`
	Task    Task        `json:"task"`
}

// TaskError is an error response of the task API.
type TaskError struct {
	Status  int
	Code    string
	Message string
}

func (e *TaskError) Error() string {
	switch e.Code {
	case "already_accepted":
		return "this task was already accepted (on this or another device)"
	case "invalid_transition":
		return "the task cannot move to that status from where it is"
	case "version_conflict":
		return "the task changed since it was read; try again"
	case "device_not_enrolled":
		return "this device is not enrolled: run `lf sync` once, then retry"
	case "wrong_device":
		return "only the device that accepted this task can report on or cancel it"
	case "not_accepted":
		return "the task has not been accepted yet"
	case "task_closed":
		return "the task is already finished"
	case "not_found":
		return "task not found (is the key's project the task's project?)"
	}
	if e.Message != "" {
		return fmt.Sprintf("%s (%d %s)", e.Message, e.Status, e.Code)
	}
	return fmt.Sprintf("task API error %d %s", e.Status, e.Code)
}

// Permanent reports whether retrying the same request can never succeed.
func (e *TaskError) Permanent() bool {
	return e.Status >= 400 && e.Status < 500 && e.Status != 401 && e.Status != 408 && e.Status != 429
}

// TaskErrorCode returns the API error code in err's chain ("" if none).
func TaskErrorCode(err error) string {
	var te *TaskError
	if errors.As(err, &te) {
		return te.Code
	}
	return ""
}

// taskDo sends a task API request with the device header and decodes the
// JSON response or maps the error body to a *TaskError.
func (c *Client) taskDo(ctx context.Context, method, path, deviceID string, body, out any) error {
	var rdr io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rdr = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, rdr)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "lf-cli")
	if deviceID != "" {
		req.Header.Set("x-lf-device", deviceID)
	}
	c.auth(req)
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized {
		return ErrInvalidKey
	}
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		te := &TaskError{Status: resp.StatusCode}
		var env struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(raw, &env) == nil {
			te.Code, te.Message = env.Error.Code, env.Error.Message
		}
		if te.Code == "" && resp.StatusCode == http.StatusNotFound {
			te.Code = "not_found"
		}
		if te.Code == "" {
			te.Message = strings.TrimSpace(string(raw))
		}
		return te
	}
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			return fmt.Errorf("decode %s: %w", path, err)
		}
	}
	return nil
}

// ListTaskOffers returns the tasks offered to the terminal
// (GET /api/tasks/offers?projectId=).
func (c *Client) ListTaskOffers(ctx context.Context, projectID string) ([]Task, error) {
	p := "/api/tasks/offers"
	if projectID != "" {
		p += "?projectId=" + url.QueryEscape(projectID)
	}
	var out struct {
		Tasks []Task `json:"tasks"`
	}
	if err := c.taskDo(ctx, http.MethodGet, p, "", nil, &out); err != nil {
		return nil, fmt.Errorf("list task offers: %w", err)
	}
	return out.Tasks, nil
}

// ListTasks returns recent workspace tasks, optionally filtered by status
// (GET /api/tasks?status=a,b).
func (c *Client) ListTasks(ctx context.Context, statuses []string, limit int) ([]Task, error) {
	q := url.Values{}
	if len(statuses) > 0 {
		q.Set("status", strings.Join(statuses, ","))
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	p := "/api/tasks"
	if len(q) > 0 {
		p += "?" + q.Encode()
	}
	var out struct {
		Tasks []Task `json:"tasks"`
	}
	if err := c.taskDo(ctx, http.MethodGet, p, "", nil, &out); err != nil {
		return nil, fmt.Errorf("list tasks: %w", err)
	}
	return out.Tasks, nil
}

// GetTask returns a task and its events (GET /api/tasks/:id).
func (c *Client) GetTask(ctx context.Context, id string) (*Task, []TaskEvent, error) {
	var out struct {
		Task   Task        `json:"task"`
		Events []TaskEvent `json:"events"`
	}
	if err := c.taskDo(ctx, http.MethodGet, "/api/tasks/"+url.PathEscape(id), "", nil, &out); err != nil {
		return nil, nil, fmt.Errorf("get task: %w", err)
	}
	return &out.Task, out.Events, nil
}

// AcceptTask accepts an offered task on this device
// (POST /api/tasks/:id/accept).
func (c *Client) AcceptTask(ctx context.Context, id, deviceID string, expectedVersion int) (*Task, error) {
	body := map[string]any{"deviceId": deviceID, "expectedVersion": expectedVersion}
	var out struct {
		Task Task `json:"task"`
	}
	if err := c.taskDo(ctx, http.MethodPost, "/api/tasks/"+url.PathEscape(id)+"/accept", deviceID, body, &out); err != nil {
		return nil, fmt.Errorf("accept task: %w", err)
	}
	return &out.Task, nil
}

// AppendTaskEvent reports progress (POST /api/tasks/:id/events). It is
// idempotent on req.IdempotencyKey: a replay returns Duplicate.
func (c *Client) AppendTaskEvent(ctx context.Context, id string, req TaskEventRequest) (*TaskEventResult, error) {
	if req.DeviceID == "" {
		return nil, errors.New("append task event: device id required")
	}
	var out TaskEventResult
	if err := c.taskDo(ctx, http.MethodPost, "/api/tasks/"+url.PathEscape(id)+"/events", req.DeviceID, req, &out); err != nil {
		return nil, fmt.Errorf("append task event: %w", err)
	}
	return &out, nil
}

// ListTaskEvents returns events after a cursor (GET /api/tasks/:id/events).
func (c *Client) ListTaskEvents(ctx context.Context, id string, after int64, limit int) (*TaskEventsPage, error) {
	q := url.Values{"after": {strconv.FormatInt(after, 10)}}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out TaskEventsPage
	if err := c.taskDo(ctx, http.MethodGet, "/api/tasks/"+url.PathEscape(id)+"/events?"+q.Encode(), "", nil, &out); err != nil {
		return nil, fmt.Errorf("list task events: %w", err)
	}
	return &out, nil
}

// CancelTask cancels a task (POST /api/tasks/:id/cancel). expectedVersion 0
// skips the version check.
func (c *Client) CancelTask(ctx context.Context, id, deviceID, reason string, expectedVersion int) (*Task, error) {
	body := map[string]any{}
	if deviceID != "" {
		body["deviceId"] = deviceID
	}
	if reason != "" {
		body["reason"] = reason
	}
	if expectedVersion > 0 {
		body["expectedVersion"] = expectedVersion
	}
	var out struct {
		Task Task `json:"task"`
	}
	if err := c.taskDo(ctx, http.MethodPost, "/api/tasks/"+url.PathEscape(id)+"/cancel", deviceID, body, &out); err != nil {
		return nil, fmt.Errorf("cancel task: %w", err)
	}
	return &out.Task, nil
}
