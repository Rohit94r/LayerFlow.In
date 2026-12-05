package cloud

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
)

// IndexManifestEntry is one file the server already holds for a source.
type IndexManifestEntry struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

// IndexChunk is one slice of a file (1-based inclusive line range).
type IndexChunk struct {
	Idx       int    `json:"idx"`
	StartLine int    `json:"startLine"`
	EndLine   int    `json:"endLine"`
	Content   string `json:"content"`
}

// IndexFile is one file in an upload.
type IndexFile struct {
	Path     string       `json:"path"`
	SHA256   string       `json:"sha256"`
	Size     int64        `json:"size"`
	Language string       `json:"language,omitempty"`
	Chunks   []IndexChunk `json:"chunks"`
}

// IndexUploadRequest is the body of POST /api/projects/:id/index/files.
type IndexUploadRequest struct {
	Source      string      `json:"source"`
	Revision    string      `json:"revision,omitempty"`
	Files       []IndexFile `json:"files"`
	DeletePaths []string    `json:"deletePaths,omitempty"`
}

// IndexRejection is a file the server refused.
type IndexRejection struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// IndexUploadResponse is the server's answer to an upload.
type IndexUploadResponse struct {
	Accepted int              `json:"accepted"`
	Skipped  int              `json:"skipped"`
	Deleted  int              `json:"deleted"`
	Rejected []IndexRejection `json:"rejected"`
}

// IndexSourceStatus is the per-source part of the index status.
type IndexSourceStatus struct {
	Files         int     `json:"files"`
	Chunks        int     `json:"chunks"`
	LastIndexedAt *string `json:"lastIndexedAt"`
	Revision      *string `json:"revision"`
}

// IndexStatus is GET /api/projects/:id/index/status.
type IndexStatus struct {
	Local            IndexSourceStatus `json:"local"`
	Github           IndexSourceStatus `json:"github"`
	EmbeddingPending any               `json:"embeddingPending"`
}

func indexPath(projectID, suffix string) string {
	return "/api/projects/" + url.PathEscape(projectID) + "/index" + suffix
}

// IndexManifest returns the files the server holds for the local source.
func (c *Client) IndexManifest(ctx context.Context, projectID string) ([]IndexManifestEntry, error) {
	var out struct {
		Files []IndexManifestEntry `json:"files"`
	}
	if err := c.doJSON(ctx, http.MethodGet, indexPath(projectID, "/manifest?source=local"), nil, &out); err != nil {
		return nil, fmt.Errorf("index manifest: %w", err)
	}
	return out.Files, nil
}

// IndexUpload sends files and deletions. A 413 is returned as ErrTooLarge
// (unwrapped) so the caller can split the batch.
func (c *Client) IndexUpload(ctx context.Context, projectID string, req IndexUploadRequest) (*IndexUploadResponse, error) {
	var out IndexUploadResponse
	if err := c.doJSON(ctx, http.MethodPost, indexPath(projectID, "/files"), req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// IndexStatus returns the project's index status.
func (c *Client) IndexStatus(ctx context.Context, projectID string) (*IndexStatus, error) {
	var out IndexStatus
	if err := c.doJSON(ctx, http.MethodGet, indexPath(projectID, "/status"), nil, &out); err != nil {
		return nil, fmt.Errorf("index status: %w", err)
	}
	return &out, nil
}

// IndexClear deletes everything indexed from the local source.
func (c *Client) IndexClear(ctx context.Context, projectID string) error {
	if err := c.doJSON(ctx, http.MethodDelete, indexPath(projectID, "?source=local"), nil, nil); err != nil {
		return fmt.Errorf("index clear: %w", err)
	}
	return nil
}
