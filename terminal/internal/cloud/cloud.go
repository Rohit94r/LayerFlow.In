// Package cloud is the LayerFlow cloud API client used by lf for gateway
// chat completions, model listing, and API-key validation.
package cloud

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/layerflow/terminal/internal/auth"
	"github.com/layerflow/terminal/internal/config"
)

const (
	// DefaultBaseURL is the production host. The shared Hono app serves both
	// /api/* and /v1/* on this host (see docs/DEPLOYMENT.md).
	DefaultBaseURL = "https://layerflow.dev"
	// DefaultModel is the cheapest widely-available gateway model.
	DefaultModel = "deepseek-chat"
)

// ErrInvalidKey is returned when the API key is rejected (HTTP 401).
var ErrInvalidKey = errors.New("invalid LayerFlow API key")

// PickAvailableModel returns the preferred model when the workspace can use
// it, otherwise the first available model advertised by the gateway. It falls
// back to the preferred model when models cannot be listed (offline, or no API
// key configured) so chat still attempts the configured default.
func PickAvailableModel(ctx context.Context, c *Client, preferred string) string {
	if strings.TrimSpace(preferred) == "" {
		preferred = DefaultModel
	}
	models, err := c.ListModels(ctx)
	if err != nil {
		return preferred
	}
	var first string
	for _, m := range models {
		if !m.Available {
			continue
		}
		if first == "" {
			first = m.ID
		}
		if m.ID == preferred {
			return preferred
		}
	}
	if first != "" {
		return first
	}
	return preferred
}

// Message is a single chat message in gateway format.
type Message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
}

// ToolCall is an OpenAI-shaped function invocation.
type ToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

// Tool is an OpenAI-shaped function definition advertised to the model.
type Tool struct {
	Type     string `json:"type"`
	Function struct {
		Name        string         `json:"name"`
		Description string         `json:"description"`
		Parameters  map[string]any `json:"parameters"`
	} `json:"function"`
}

// NewFunctionTool builds a Tool from a function name/description/schema.
func NewFunctionTool(name, description string, parameters map[string]any) Tool {
	t := Tool{Type: "function"}
	t.Function.Name = name
	t.Function.Description = description
	t.Function.Parameters = parameters
	return t
}

// ChatOptions configures a chat completions call.
type ChatOptions struct {
	Model     string
	Messages  []Message
	MaxTokens *int
	Stream    bool
	Tools     []Tool
	// JobID attributes this call to a unified job (Phase 2) via the
	// `x-lf-job` header. Set it to continue work started in the browser and
	// have the cost land on that job's budget instead of only the workspace
	// cap. Empty means "workspace only".
	JobID string
}

// Job mirrors the server's /api/jobs job record.
type Job struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Objective string `json:"objective"`
	State     string `json:"state"`
	Origin    string `json:"origin"`
	BudgetMi  int64  `json:"budgetMicro"`
	SpentMi   int64  `json:"spentMicro"`
}

// JobContext is what the terminal needs to continue a job without
// re-explaining anything: the shared blackboard plus the budget position.
type JobContext struct {
	Job        Job               `json:"job"`
	Blackboard []BlackboardEntry `json:"blackboard"`
	Budget     JobBudget         `json:"budget"`
}

// BlackboardEntry is one versioned shared-state record.
type BlackboardEntry struct {
	Key       string         `json:"key"`
	Type      string         `json:"type"`
	Version   int            `json:"version"`
	WrittenBy string         `json:"writtenBy"`
	Payload   map[string]any `json:"payload"`
}

// JobBudget is the shared pool position for a job.
type JobBudget struct {
	BudgetMicro    int64  `json:"budgetMicro"`
	ReservedMicro  int64  `json:"reservedMicro"`
	SpentMicro     int64  `json:"spentMicro"`
	RemainingMicro *int64 `json:"remainingMicro"`
}

// ChatResponse is the OpenAI-shaped non-streamed completion response.
type ChatResponse struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Model   string `json:"model"`
	Created int64  `json:"created"`
	Choices []struct {
		Index        int     `json:"index"`
		Message      Message `json:"message"`
		FinishReason string  `json:"finish_reason"`
	} `json:"choices"`
	Usage struct {
		PromptTokens     int `json:"prompt_tokens"`
		CompletionTokens int `json:"completion_tokens"`
		TotalTokens      int `json:"total_tokens"`
	} `json:"usage"`
}

// Model is an entry from GET /v1/models.
type Model struct {
	ID        string `json:"id"`
	Object    string `json:"object"`
	OwnedBy   string `json:"owned_by"`
	Available bool   `json:"available"`
}

// job attaches the job attribution header to a request when set. This is the
// single place the terminal opts a call into unified job accounting — every
// request that passes through it gets consistent attribution.
func (c *Client) job(jobID string) func(*http.Request) {
	return func(req *http.Request) {
		if jobID != "" {
			req.Header.Set("x-lf-job", jobID)
		}
	}
}

// GetActiveJob returns the workspace's most recent open job, so `lf` can pick
// up the thread the user was already reading in the browser. Returns nil when
// there is nothing open — not an error, that is the normal first-run case.
func (c *Client) GetActiveJob(ctx context.Context) (*Job, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/jobs/active", nil)
	if err != nil {
		return nil, err
	}
	c.auth(req)

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("get active job: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrInvalidKey
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("get active job failed (%d)", resp.StatusCode)
	}

	var out struct {
		Job *Job `json:"job"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode active job: %w", err)
	}
	return out.Job, nil
}

// Approval is one human gate on a job. Mirrors the server's ApprovalDto —
// title is what the human is being asked to look at, body is the output under
// review so they never have to go looking for it.
type Approval struct {
	ID           string         `json:"id"`
	JobID        string         `json:"jobId"`
	JobAgentID   string         `json:"jobAgentId"`
	Title        string         `json:"title"`
	Body         string         `json:"body"`
	Detail       map[string]any `json:"detail"`
	Status       string         `json:"status"`
	DecisionNote string         `json:"decisionNote"`
	DecidedAt    string         `json:"decidedAt"`
}

// ListApprovals returns a job's human gates, newest last. Passing "pending"
// filters to what is actually blocking the run right now.
func (c *Client) ListApprovals(ctx context.Context, jobID, status string) ([]Approval, *Approval, error) {
	u := c.baseURL + "/api/jobs/" + jobID + "/approvals"
	if status != "" {
		u += "?status=" + url.QueryEscape(status)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, nil, err
	}
	c.auth(req)

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("list approvals: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, nil, ErrInvalidKey
	}
	if resp.StatusCode == http.StatusNotFound {
		return nil, nil, fmt.Errorf("no such job: %s", jobID)
	}
	if resp.StatusCode >= 400 {
		return nil, nil, fmt.Errorf("list approvals failed (%d)", resp.StatusCode)
	}

	var out struct {
		Approvals []Approval `json:"approvals"`
		Pending   *Approval  `json:"pending"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, nil, fmt.Errorf("decode approvals: %w", err)
	}
	// The endpoint's `pending` is the one gate actually blocking the run. Fall
	// back to the first pending row so a caller never gets a nil pending while
	// the list plainly contains one.
	if out.Pending == nil {
		for i := range out.Approvals {
			if out.Approvals[i].Status == "pending" {
				out.Pending = &out.Approvals[i]
				break
			}
		}
	}
	return out.Approvals, out.Pending, nil
}

// DecideApproval answers a gate. resume=false clears the gate without kicking
// the orchestrator, so several drafts can be cleared before paying for one run.
func (c *Client) DecideApproval(ctx context.Context, jobID, approvalID, decision, note string, resume bool) (*Approval, error) {
	body := map[string]any{"decision": decision, "resume": resume}
	if note != "" {
		body["note"] = note
	}
	req, err := c.post(ctx, "/api/jobs/"+jobID+"/approvals/"+approvalID+"/decide", body)
	if err != nil {
		return nil, err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("decide approval: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrInvalidKey
	}
	if resp.StatusCode == http.StatusNotFound {
		return nil, fmt.Errorf("no such approval: %s", approvalID)
	}
	if resp.StatusCode >= 400 {
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("decide approval failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(detail)))
	}

	var out struct {
		Approval *Approval `json:"approval"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode decision: %w", err)
	}
	return out.Approval, nil
}

// SendInstruction gives a running job new direction.
//
// Lands on the job's blackboard under the reserved `operator.instruction` key,
// which is the same versioned channel every step already reads — so this is
// indistinguishable from an instruction typed in the browser, and a step
// already running picks up the newest version on its next turn.
func (c *Client) SendInstruction(ctx context.Context, jobID, instruction string) error {
	req, err := c.post(ctx, "/api/jobs/"+jobID+"/instructions", map[string]any{
		"instruction": instruction,
	})
	if err != nil {
		return err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("send instruction: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return ErrInvalidKey
	}
	if resp.StatusCode == http.StatusNotFound {
		return fmt.Errorf("no such job: %s", jobID)
	}
	if resp.StatusCode == http.StatusConflict {
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("job is not running: %s", strings.TrimSpace(string(detail)))
	}
	if resp.StatusCode >= 400 {
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("send instruction failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(detail)))
	}
	return nil
}

// GetJobContext returns a job plus its shared blackboard and budget position.
func (c *Client) GetJobContext(ctx context.Context, jobID string) (*JobContext, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/jobs/"+jobID+"/context", nil)
	if err != nil {
		return nil, err
	}
	c.auth(req)

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("get job context: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrInvalidKey
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("get job context failed (%d)", resp.StatusCode)
	}

	var out JobContext
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode job context: %w", err)
	}
	return &out, nil
}

// ClaimJob marks a job as terminal-driven and moves it to running, so the
// timeline records where the work moved to.
func (c *Client) ClaimJob(ctx context.Context, jobID string) (*Job, error) {
	req, err := c.post(ctx, "/api/jobs/"+jobID+"/claim", map[string]any{})
	if err != nil {
		return nil, err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("claim job: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("claim job failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var out struct {
		Job Job `json:"job"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode claimed job: %w", err)
	}
	return &out.Job, nil
}

// Client is the LayerFlow cloud API client.
type Client struct {
	baseURL string
	apiKey  string
	http    *http.Client
}

// NewClient creates a cloud client. baseURL defaults to DefaultBaseURL.
func NewClient(baseURL, apiKey string) *Client {
	if strings.TrimSpace(baseURL) == "" {
		baseURL = DefaultBaseURL
	}
	return &Client{
		baseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		apiKey:  apiKey,
		http:    &http.Client{Timeout: 10 * time.Minute},
	}
}

// BaseURL returns the configured base URL.
func (c *Client) BaseURL() string { return c.baseURL }

// Validate verifies the API key by listing models.
func (c *Client) Validate(ctx context.Context) error {
	_, err := c.ListModels(ctx)
	return err
}

// ListModels returns the gateway model catalog for the workspace.
func (c *Client) ListModels(ctx context.Context) ([]Model, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/v1/models", nil)
	if err != nil {
		return nil, err
	}
	c.auth(req)

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("list models: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrInvalidKey
	}
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("list models failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var out struct {
		Data []Model `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode models: %w", err)
	}
	return out.Data, nil
}

// Chat performs a non-streamed chat completion.
func (c *Client) Chat(ctx context.Context, opts ChatOptions) (*ChatResponse, error) {
	if len(opts.Messages) == 0 {
		return nil, errors.New("no messages to send")
	}
	if strings.TrimSpace(opts.Model) == "" {
		opts.Model = DefaultModel
	}

	req, err := c.postWith(ctx, "/v1/chat/completions", opts.requestBody(), c.job(opts.JobID))
	if err != nil {
		return nil, err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("chat request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrInvalidKey
	}
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("chat request failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var out ChatResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode chat response: %w", err)
	}
	return &out, nil
}

// ChatStream streams an SSE chat completion, invoking onDelta for each
// content delta and onToolCall for each completed function call. The returned
// ChatResponse carries the streamed content, tool calls, and usage (when the
// gateway includes them).
func (c *Client) ChatStream(ctx context.Context, opts ChatOptions, onDelta func(string)) (*ChatResponse, error) {
	return c.ChatStreamFull(ctx, opts, StreamHandlers{OnDelta: onDelta})
}

// StreamHandlers carries optional callbacks for streamed events.
type StreamHandlers struct {
	OnDelta    func(string)
	OnToolCall func(ToolCall)
}

// ChatStreamFull is the streaming variant with full event callbacks.
func (c *Client) ChatStreamFull(ctx context.Context, opts ChatOptions, h StreamHandlers) (*ChatResponse, error) {
	if len(opts.Messages) == 0 {
		return nil, errors.New("no messages to send")
	}
	if strings.TrimSpace(opts.Model) == "" {
		opts.Model = DefaultModel
	}

	body := opts.requestBody()
	body["stream"] = true

	req, err := c.post(ctx, "/v1/chat/completions", body)
	if err != nil {
		return nil, err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("chat stream: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrInvalidKey
	}
	if resp.StatusCode >= 400 {
		rb, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("chat stream failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(rb)))
	}

	out := &ChatResponse{Object: "chat.completion", Model: opts.Model}
	var content strings.Builder
	// Sparse accumulator keyed by tool-call index → ToolCall, because OpenAI
	// streams id+name in a leading chunk and arguments across subsequent ones.
	var toolIdx map[int]*ToolCall

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 1*1024*1024)
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}

		var chunk struct {
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Type     string `json:"type"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
				FinishReason *string `json:"finish_reason"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens     int `json:"prompt_tokens"`
				CompletionTokens int `json:"completion_tokens"`
				TotalTokens      int `json:"total_tokens"`
			} `json:"usage"`
			Error *struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue
		}

		if chunk.Error != nil {
			msg := chunk.Error.Message
			if msg == "" {
				msg = chunk.Error.Code
			}
			if msg == "" {
				msg = "stream failed"
			}
			return nil, errors.New(msg)
		}
		if len(chunk.Choices) > 0 {
			delta := chunk.Choices[0].Delta.Content
			if delta != "" {
				content.WriteString(delta)
				if h.OnDelta != nil {
					h.OnDelta(delta)
				}
			}
			if len(chunk.Choices[0].Delta.ToolCalls) > 0 {
				if toolIdx == nil {
					toolIdx = make(map[int]*ToolCall)
				}
				for _, raw := range chunk.Choices[0].Delta.ToolCalls {
					tc := toolIdx[raw.Index]
					if tc == nil {
						tc = &ToolCall{Type: "function"}
						toolIdx[raw.Index] = tc
					}
					if raw.ID != "" {
						tc.ID = raw.ID
					}
					if raw.Function.Name != "" {
						tc.Function.Name += raw.Function.Name
					}
					if raw.Function.Arguments != "" {
						tc.Function.Arguments += raw.Function.Arguments
					}
				}
			}
		}
		if chunk.Usage != nil {
			out.Usage.PromptTokens = chunk.Usage.PromptTokens
			out.Usage.CompletionTokens = chunk.Usage.CompletionTokens
			out.Usage.TotalTokens = chunk.Usage.TotalTokens
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("read stream: %w", err)
	}

	var toolCalls []ToolCall
	for i := 0; i < len(toolIdx); i++ {
		if tc := toolIdx[i]; tc != nil && tc.ID != "" && tc.Function.Name != "" {
			toolCalls = append(toolCalls, *tc)
		}
	}
	for _, tc := range toolCalls {
		if h.OnToolCall != nil {
			h.OnToolCall(tc)
		}
	}

	out.Choices = []struct {
		Index        int     `json:"index"`
		Message      Message `json:"message"`
		FinishReason string  `json:"finish_reason"`
	}{
		{Index: 0, Message: Message{Role: "assistant", Content: content.String(), ToolCalls: toolCalls}, FinishReason: "stop"},
	}
	return out, nil
}

func (o ChatOptions) requestBody() map[string]any {
	body := map[string]any{
		"model":    o.Model,
		"messages": o.Messages,
	}
	if o.MaxTokens != nil {
		body["max_tokens"] = *o.MaxTokens
	}
	if len(o.Tools) > 0 {
		body["tools"] = o.Tools
	}
	return body
}

func (c *Client) post(ctx context.Context, path string, body any) (*http.Request, error) {
	return c.postWith(ctx, path, body)
}

// postWith is post plus a hook to add headers after auth is applied. Used by
// the job-attributed calls; ordinary callers keep using post.
func (c *Client) postWith(
	ctx context.Context,
	path string,
	body any,
	decorate ...func(*http.Request),
) (*http.Request, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("marshal request: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, strings.NewReader(string(payload)))
	if err != nil {
		return nil, fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "lf-cli")
	c.auth(req)
	for _, fn := range decorate {
		if fn != nil {
			fn(req)
		}
	}
	return req, nil
}

func (c *Client) auth(req *http.Request) {
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
}

// ResolveBaseURL returns the cloud base URL from, in order of priority:
// LF_API_URL env var, config api_url, config sync.remote_url, then the default.
func ResolveBaseURL(cfg *config.Config) string {
	if v := strings.TrimSpace(os.Getenv("LF_API_URL")); v != "" {
		return v
	}
	if cfg != nil {
		if v := strings.TrimSpace(cfg.APIURL); v != "" {
			return v
		}
		if v := strings.TrimSpace(cfg.Sync.RemoteURL); v != "" {
			return v
		}
	}
	return DefaultBaseURL
}

// ResolveAPIKey returns the workspace API key from, in order of priority:
// LF_API_KEY env var, the OS keyring, then config api_key.
func ResolveAPIKey(cfg *config.Config) (string, error) {
	if v := strings.TrimSpace(os.Getenv("LF_API_KEY")); v != "" {
		return v, nil
	}
	if v, err := auth.GetAPIKey(); err == nil && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v), nil
	}
	if cfg != nil && strings.TrimSpace(cfg.APIKey) != "" {
		return strings.TrimSpace(cfg.APIKey), nil
	}
	return "", errors.New("no API key configured — run `lf login` or set LF_API_KEY")
}

// ImproveResponse is the result of a prompt improvement call.
type ImproveResponse struct {
	ImprovedContent string `json:"improvedContent"`
	Score           int    `json:"score"`
	OriginalScore   int    `json:"originalScore"`
	TokensSaved     int    `json:"tokensSaved"`
	Explanation     string `json:"explanation"`
}

// ImprovePrompt sends a prompt to the API for improvement.
func (c *Client) ImprovePrompt(ctx context.Context, content, targetModel string) (*ImproveResponse, error) {
	body := map[string]any{"content": content}
	if targetModel != "" {
		body["targetModel"] = targetModel
	}

	req, err := c.post(ctx, "/v1/improve", body)
	if err != nil {
		return nil, err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("improve request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrInvalidKey
	}
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("improve failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var out ImproveResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode improve response: %w", err)
	}
	return &out, nil
}

// UsageResponse is the workspace budget + plan info from GET /v1/usage.
type UsageResponse struct {
	Budget struct {
		MonthlyLimitMicro int64   `json:"monthlyLimitMicro"`
		SpentMicro        int64   `json:"spentMicro"`
		RemainingMicro    int64   `json:"remainingMicro"`
		PercentUsed       float64 `json:"percentUsed"`
		Blocked           bool    `json:"blocked"`
		HardBlock         bool    `json:"hardBlock"`
	} `json:"budget"`
	Plan struct {
		Plan             string  `json:"plan"`
		Active           bool    `json:"active"`
		CurrentPeriodEnd *string `json:"currentPeriodEnd"`
	} `json:"plan"`
}

// GetUsage fetches workspace budget and plan info from the API.
func (c *Client) GetUsage(ctx context.Context) (*UsageResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/v1/usage", nil)
	if err != nil {
		return nil, err
	}
	c.auth(req)

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("get usage: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrInvalidKey
	}
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("get usage failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var out UsageResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode usage response: %w", err)
	}
	return &out, nil
}
