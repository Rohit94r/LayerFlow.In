package sync

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/layerflow/terminal/internal/session"
)

// pullLimit matches the server's maximum ops per pull.
const pullLimit = 500

// SyncState represents the state of a sync operation.
type SyncState string

const (
	StateSynced   SyncState = "synced"
	StateQueued   SyncState = "queued"
	StateConflict SyncState = "conflict"
)

// Operation represents a single syncable unit of work. Its JSON form is the
// server's strict op schema; Sequence is only ever read (pulled ops) and is
// omitted when zero, which it always is for local ops.
type Operation struct {
	OpID     string    `json:"op_id"`
	Entity   string    `json:"entity"` // session, message, memory, project
	EntityID string    `json:"entity_id"`
	Payload  any       `json:"payload"`
	DeviceID string    `json:"device_id"`
	OpTick   int64     `json:"op_tick"` // Lamport timestamp
	State    SyncState `json:"state"`
	Attempts int       `json:"attempts"`
	Sequence int64     `json:"sequence,omitempty"` // server sequence (pulled ops)
}

// Client defines the wire protocol for the sync server.
type Client interface {
	// Start initiates a sync session with the server.
	Start(ctx context.Context, deviceID string, lastWatermark int64) (*HandshakeResult, error)
	// Push sends local operations to the server.
	Push(ctx context.Context, ops []Operation) (*PushResult, error)
	// Pull fetches remote operations after the given (client) watermark.
	Pull(ctx context.Context, since int64) (*PullResult, error)
}

// HandshakeResult is returned after a successful sync handshake. Ops is the
// backlog after the client's last watermark.
type HandshakeResult struct {
	ServerWatermark int64       `json:"server_watermark"`
	Ops             []Operation `json:"ops"`
}

// PushResult describes the server's response to a push.
type PushResult struct {
	Accepted        []string       `json:"accepted"`
	Rejected        []RejectReason `json:"rejected"`
	ServerWatermark int64          `json:"server_watermark"`
}

// PullResult is one page of remote operations.
type PullResult struct {
	Ops             []Operation `json:"ops"`
	ServerWatermark int64       `json:"server_watermark"`
}

// RejectReason explains why an operation was rejected.
type RejectReason struct {
	OpID   string `json:"op_id"`
	Reason string `json:"reason"`
}

// Conflict represents a detected conflict between local and remote operations.
type Conflict struct {
	Type       string    `json:"type"`
	Local      Operation `json:"local"`
	Remote     Operation `json:"remote"`
	Resolution string    `json:"resolution"`
}

// Journal manages the local queue of pending operations.
type Journal interface {
	// Pending returns all operations awaiting sync.
	Pending(ctx context.Context) ([]Operation, error)
	// MarkAcked marks an operation as successfully synced.
	MarkAcked(ctx context.Context, opID string) error
	// MarkFailed records a failure for an operation.
	MarkFailed(ctx context.Context, opID string, reason string) error
	// Append adds a new operation to the journal.
	Append(ctx context.Context, op Operation) error
}

// Merger defines the conflict resolution strategy.
type Merger interface {
	// Merge combines local and remote operations for the same entity.
	Merge(local, remote Operation) (Operation, Conflict, error)
}

// Syncer orchestrates bidirectional push/pull with conflict resolution.
type Syncer struct {
	client   Client
	journal  Journal
	merger   Merger
	deviceID string
	db       *sql.DB // optional: used to materialize pulled ops into local stores
	mu       sync.Mutex
}

// NewSyncer creates a Syncer with the given dependencies.
// Pass db to enable materializing pulled ops into local session/message stores.
func NewSyncer(client Client, journal Journal, merger Merger, deviceID string, db *sql.DB) *Syncer {
	return &Syncer{client: client, journal: journal, merger: merger, deviceID: deviceID, db: db}
}

// Sync pushes pending local ops, then pulls everything after the client's
// lastWatermark. The returned Watermark is where the next sync should start.
func (s *Syncer) Sync(ctx context.Context, lastWatermark int64) (*SyncResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	handshake, err := s.client.Start(ctx, s.deviceID, lastWatermark)
	if err != nil {
		return nil, fmt.Errorf("sync handshake: %w", err)
	}

	pending, err := s.journal.Pending(ctx)
	if err != nil {
		return nil, fmt.Errorf("fetch pending ops: %w", err)
	}
	accepted, err := pushOps(ctx, s.journal, s.client, s.deviceID, pending)
	if err != nil {
		return nil, err
	}

	// Pull from the client's watermark. (Pulling from the server head, as this
	// used to, always returned nothing.)
	page, err := s.client.Pull(ctx, lastWatermark)
	if err != nil {
		return nil, fmt.Errorf("pull ops: %w", err)
	}
	remoteOps := mergeOps(handshake.Ops, page.Ops)

	var conflicts []Conflict
	pulled := 0
	for _, remote := range remoteOps {
		if remote.DeviceID == s.deviceID {
			continue // our own op echoed back; it already exists locally
		}
		pulled++

		var localMatch *Operation
		for i := range pending {
			if pending[i].Entity == remote.Entity && pending[i].EntityID == remote.EntityID {
				localMatch = &pending[i]
				break
			}
		}

		if localMatch == nil {
			remote.State = StateSynced
			if err := s.journal.Append(ctx, remote); err != nil {
				return nil, fmt.Errorf("append remote op: %w", err)
			}
			if err := materializeOp(ctx, nil, &remote, s.db); err != nil {
				slog.Warn("sync: materialize remote op failed", "entity", remote.Entity, "entity_id", remote.EntityID, "err", err)
			}
			continue
		}

		resolved, conflict, err := s.merger.Merge(*localMatch, remote)
		if err != nil {
			return nil, fmt.Errorf("merge conflict: %w", err)
		}
		conflict.Local = *localMatch
		conflict.Remote = remote
		resolved.State = StateSynced
		if err := s.journal.Append(ctx, resolved); err != nil {
			return nil, fmt.Errorf("append resolved op: %w", err)
		}
		if err := materializeOp(ctx, localMatch, &resolved, s.db); err != nil {
			slog.Warn("sync: materialize resolved op failed", "entity", resolved.Entity, "entity_id", resolved.EntityID, "err", err)
		}
		conflicts = append(conflicts, conflict)
	}

	return &SyncResult{
		Pushed:    len(pending),
		Accepted:  accepted,
		Rejected:  len(pending) - accepted,
		Pulled:    pulled,
		Conflicts: conflicts,
		Watermark: nextWatermark(lastWatermark, remoteOps, page),
	}, nil
}

// mergeOps combines the handshake backlog and a pull page, dropping repeats.
func mergeOps(lists ...[]Operation) []Operation {
	seen := map[string]bool{}
	var out []Operation
	for _, list := range lists {
		for _, op := range list {
			if seen[op.OpID] {
				continue
			}
			seen[op.OpID] = true
			out = append(out, op)
		}
	}
	return out
}

// nextWatermark is the highest server sequence the client has now seen.
// Pulled ops carry their sequence; for a server that does not send it, a
// pull page shorter than the server's limit holds everything up to the
// reported server watermark.
func nextWatermark(last int64, ops []Operation, page *PullResult) int64 {
	wm := last
	labelled := false
	for _, op := range ops {
		if op.Sequence > 0 {
			labelled = true
		}
		if op.Sequence > wm {
			wm = op.Sequence
		}
	}
	if !labelled && len(page.Ops) < pullLimit && page.ServerWatermark > wm {
		wm = page.ServerWatermark
	}
	return wm
}

// SyncResult summarizes a sync cycle.
type SyncResult struct {
	Pushed    int        `json:"pushed"`
	Accepted  int        `json:"accepted"`
	Rejected  int        `json:"rejected"`
	Pulled    int        `json:"pulled"`
	Conflicts []Conflict `json:"conflicts"`
	Watermark int64      `json:"watermark"`
}

// HTTPClient implements Client over HTTP, authenticated with a LayerFlow
// workspace API key (Authorization: Bearer lf_live_...).
type HTTPClient struct {
	baseURL    string
	apiKey     string
	httpClient *http.Client
}

// NewHTTPClientWithKey creates a sync HTTP client authenticated with a
// LayerFlow workspace API key (lf_live_...).
func NewHTTPClientWithKey(baseURL, apiKey string) *HTTPClient {
	return &HTTPClient{
		baseURL:    strings.TrimRight(baseURL, "/"),
		apiKey:     apiKey,
		httpClient: &http.Client{Timeout: 30 * time.Second},
	}
}

func (c *HTTPClient) Start(ctx context.Context, deviceID string, lastWatermark int64) (*HandshakeResult, error) {
	body := map[string]any{"device_id": deviceID, "last_watermark": lastWatermark}
	var result HandshakeResult
	if err := c.do(ctx, "/api/v1/sync/handshake", body, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *HTTPClient) Push(ctx context.Context, ops []Operation) (*PushResult, error) {
	var result PushResult
	if err := c.do(ctx, "/api/v1/sync/push", map[string]any{"ops": ops}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *HTTPClient) Pull(ctx context.Context, since int64) (*PullResult, error) {
	var result PullResult
	if err := c.do(ctx, "/api/v1/sync/pull", map[string]any{"since": since}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *HTTPClient) do(ctx context.Context, path string, reqBody, respBody any) error {
	payload, err := json.Marshal(reqBody)
	if err != nil {
		return fmt.Errorf("marshal request: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("http request: %w", err)
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("read response: %w", err)
	}
	if resp.StatusCode >= 400 {
		return fmt.Errorf("sync server error %d: %s", resp.StatusCode, string(respBytes))
	}
	if respBody != nil {
		if err := json.Unmarshal(respBytes, respBody); err != nil {
			return fmt.Errorf("unmarshal response: %w", err)
		}
	}
	return nil
}

// DefaultMerger uses a deterministic heuristic: higher OpTick wins, ties go to local.
type DefaultMerger struct{}

// Merge picks the operation with the higher Lamport tick; ties favor local.
func (m DefaultMerger) Merge(local, remote Operation) (Operation, Conflict, error) {
	if local.OpTick >= remote.OpTick {
		return local, Conflict{Type: "timestamp", Resolution: "local"}, nil
	}
	return remote, Conflict{Type: "timestamp", Resolution: "remote"}, nil
}

// generateOpID creates a unique operation identifier.
func generateOpID() string {
	return fmt.Sprintf("op_%d_%s", time.Now().UnixNano(), randomHex(8))
}

// materializeOp writes a pulled or resolved sync operation into the local
// SQLite session/message stores so the data is immediately available in the
// terminal — not just in the sync journal. Supports "session" and "message"
// entity types. Skips silently when no local DB handle is available.
func materializeOp(ctx context.Context, localMatch *Operation, remote *Operation, db *sql.DB) error {
	if db == nil {
		return nil // no local store available; skip materialization
	}
	store := session.NewSQLStore(db)

	// Remote payload is expected to be a map with entity-specific fields.
	payload, ok := remote.Payload.(map[string]any)
	if !ok {
		return nil // unknown payload shape; skip silently
	}

	switch remote.Entity {
	case "session":
		sess := &session.Session{
			ID:        remote.EntityID,
			Title:     stringOr(payload, "title"),
			Model:     stringOr(payload, "model"),
			CreatedAt: int64Or(payload, "created_at"),
			UpdatedAt: int64Or(payload, "updated_at"),
			SyncState: "synced",
		}
		_ = store.Create(ctx, sess)
		slog.Debug("sync: materialized session", "id", sess.ID, "title", sess.Title)

	case "message":
		msg := &session.Message{
			ID:        remote.EntityID,
			SessionID: stringOr(payload, "session_id"),
			Role:      stringOr(payload, "role"),
			Content:   stringOr(payload, "content"),
			Model:     stringOr(payload, "model"),
			CreatedAt: int64Or(payload, "created_at"),
			SyncState: "synced",
		}
		_ = store.AddMessage(ctx, msg)
		slog.Debug("sync: materialized message", "id", msg.ID, "session", msg.SessionID)
	}

	return nil
}

func stringOr(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return v
}

func int64Or(m map[string]any, key string) int64 {
	v, ok := m[key].(float64)
	if ok {
		return int64(v)
	}
	return 0
}

// randomHex returns n bytes of hex-encoded random data (crypto/rand).
func randomHex(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		// crypto/rand only fails on catastrophic entropy failure; fall back
		// to a timestamp-based ID so sync never deadlocks.
		return fmt.Sprintf("%0*d", n*2, time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}
