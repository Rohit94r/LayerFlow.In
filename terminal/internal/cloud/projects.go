package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// ErrNotFound is returned for HTTP 404 responses.
var ErrNotFound = errors.New("not found")

// ErrRevokeUnsupported means the server has no endpoint that lets a key
// revoke itself; the caller still removes the key locally.
var ErrRevokeUnsupported = errors.New("server does not support key self-revocation")

// Project mirrors packages/contracts projectSchema (the fields lf uses).
type Project struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Status      string `json:"status"`
}

// ProjectContext mirrors GET /api/projects/:id/context
// (packages/contracts/src/project-context.ts).
type ProjectContext struct {
	Project struct {
		Project
		Brief *string `json:"brief"`
	} `json:"project"`
	Usage struct {
		MonthSpendMicro int64 `json:"monthSpendMicro"`
	} `json:"usage"`
	// ContextText is the ready-to-inject block (brief, memories, latest
	// results) every surface puts into its system prompt.
	ContextText string `json:"contextText"`
}

// ListProjects returns the workspace's projects (GET /api/projects).
func (c *Client) ListProjects(ctx context.Context) ([]Project, error) {
	var out struct {
		Projects []Project `json:"projects"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/api/projects", nil, &out); err != nil {
		return nil, fmt.Errorf("list projects: %w", err)
	}
	return out.Projects, nil
}

// QuickCreateProject creates a project without choosing a domain
// (POST /api/projects/quick).
func (c *Client) QuickCreateProject(ctx context.Context, name, description, brief string) (*Project, error) {
	body := map[string]any{"name": name}
	if description != "" {
		body["description"] = description
	}
	if brief != "" {
		body["brief"] = brief
	}
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/projects/quick", body, &raw); err != nil {
		return nil, fmt.Errorf("create project: %w", err)
	}
	// Accept both {project: {...}} (projectResponseSchema) and a bare project.
	var wrapped struct {
		Project *Project `json:"project"`
	}
	if err := json.Unmarshal(raw, &wrapped); err == nil && wrapped.Project != nil && wrapped.Project.ID != "" {
		return wrapped.Project, nil
	}
	var bare Project
	if err := json.Unmarshal(raw, &bare); err != nil || bare.ID == "" {
		return nil, errors.New("create project: response has no project id")
	}
	return &bare, nil
}

// GetProjectContext returns the shared project context
// (GET /api/projects/:id/context).
func (c *Client) GetProjectContext(ctx context.Context, projectID string) (*ProjectContext, error) {
	var out ProjectContext
	if err := c.doJSON(ctx, http.MethodGet, "/api/projects/"+url.PathEscape(projectID)+"/context", nil, &out); err != nil {
		return nil, fmt.Errorf("project context: %w", err)
	}
	return &out, nil
}

// RevokeKey asks the server to revoke the API key this client authenticates
// with (POST /api/v1/auth/revoke). It returns ErrRevokeUnsupported when the
// server has no such endpoint (404/405).
func (c *Client) RevokeKey(ctx context.Context) error {
	err := c.doJSON(ctx, http.MethodPost, "/api/v1/auth/revoke", map[string]any{}, nil)
	switch {
	case err == nil, errors.Is(err, ErrInvalidKey):
		return nil // already revoked or unknown: nothing left to revoke
	case errors.Is(err, ErrNotFound), errors.Is(err, errMethodNotAllowed):
		return ErrRevokeUnsupported
	default:
		return err
	}
}

var errMethodNotAllowed = errors.New("method not allowed")

// ErrTooLarge is returned for HTTP 413: the request body exceeded a server
// limit. Callers that batch (the repository indexer) split and retry.
var ErrTooLarge = errors.New("request too large")

// doJSON sends an authenticated JSON request and decodes a JSON response
// into out (when non-nil).
func (c *Client) doJSON(ctx context.Context, method, path string, body, out any) error {
	var rdr io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rdr = strings.NewReader(string(payload))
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
	c.auth(req)

	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		return ErrInvalidKey
	case resp.StatusCode == http.StatusNotFound:
		return ErrNotFound
	case resp.StatusCode == http.StatusMethodNotAllowed:
		return errMethodNotAllowed
	case resp.StatusCode == http.StatusRequestEntityTooLarge:
		return ErrTooLarge
	case resp.StatusCode >= 400:
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("%s %s failed (%d): %s", method, path, resp.StatusCode, strings.TrimSpace(string(detail)))
	}
	if out == nil {
		return nil
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("decode %s: %w", path, err)
	}
	return nil
}
