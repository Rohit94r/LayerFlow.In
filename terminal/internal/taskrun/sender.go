// Package taskrun reports an `lf task accept` run to the LayerFlow task API:
// events are spooled to local SQLite first and sent in order with
// idempotency keys, so a lost connection delays them but never loses or
// duplicates them.
package taskrun

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/layerflow/terminal/internal/cloud"
)

const sendTimeout = 20 * time.Second

// Spool is the local outbox of task events (table task_events_outbox).
type Spool struct{ db *sql.DB }

// NewSpool wraps an open lf database.
func NewSpool(db *sql.DB) *Spool { return &Spool{db: db} }

type row struct {
	id     int64
	taskID string
	req    cloud.TaskEventRequest
}

// Add queues an event. A key already queued for the task is ignored.
func (s *Spool) Add(ctx context.Context, taskID string, req cloud.TaskEventRequest) error {
	body, err := json.Marshal(req)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `INSERT OR IGNORE INTO task_events_outbox
		(task_id, idempotency_key, body, created_at) VALUES (?, ?, ?, ?)`,
		taskID, req.IdempotencyKey, string(body), time.Now().UnixMilli())
	return err
}

func (s *Spool) pending(ctx context.Context) ([]row, error) {
	rs, err := s.db.QueryContext(ctx, `SELECT id, task_id, body FROM task_events_outbox ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	var out []row
	for rs.Next() {
		var r row
		var body string
		if err := rs.Scan(&r.id, &r.taskID, &body); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(body), &r.req); err != nil {
			slog.Warn("task outbox: unreadable row dropped", "id", r.id, "err", err)
			_ = s.remove(ctx, r.id)
			continue
		}
		out = append(out, r)
	}
	return out, rs.Err()
}

func (s *Spool) remove(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM task_events_outbox WHERE id = ?`, id)
	return err
}

func (s *Spool) fail(ctx context.Context, id int64, msg string) {
	_, _ = s.db.ExecContext(ctx, `UPDATE task_events_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?`, msg, id)
}

// Count returns how many events wait to be sent.
func (s *Spool) Count(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM task_events_outbox`).Scan(&n)
	return n, err
}

// FlushResult is what one flush did.
type FlushResult struct {
	Sent      int // accepted by the server (including replays it already had)
	Duplicate int // of Sent: the server already had them
	Dropped   []string
	Remaining int
	// Err is why the flush stopped early (network down, server error); the
	// remaining events stay queued.
	Err error
}

// Sender sends spooled events to the task API in order.
type Sender struct {
	Client   *cloud.Client
	Spool    *Spool
	DeviceID string

	mu       sync.Mutex
	versions map[string]int // task id → last known version
	offline  bool
	closed   map[string]bool // task id → server says it is finished
}

// NewSender builds a Sender.
func NewSender(client *cloud.Client, spool *Spool, deviceID string) *Sender {
	return &Sender{Client: client, Spool: spool, DeviceID: deviceID, versions: map[string]int{}, closed: map[string]bool{}}
}

// SetVersion records the task's current version (from accept or a fetch).
func (s *Sender) SetVersion(taskID string, v int) {
	s.mu.Lock()
	s.versions[taskID] = v
	s.mu.Unlock()
}

// Closed reports whether the server told us the task is already finished.
func (s *Sender) Closed(taskID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed[taskID]
}

// Offline reports whether the last flush could not reach the server.
func (s *Sender) Offline() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.offline
}

// Enqueue spools an event and, unless the server was unreachable on the
// last attempt, tries to send everything queued.
func (s *Sender) Enqueue(ctx context.Context, taskID string, req cloud.TaskEventRequest) error {
	req.DeviceID = s.DeviceID
	if req.Actor == "" {
		req.Actor = "device"
	}
	if err := s.Spool.Add(ctx, taskID, req); err != nil {
		return err
	}
	if s.Offline() {
		return nil
	}
	s.Flush(ctx)
	return nil
}

// Retry clears the offline flag and flushes once more.
func (s *Sender) Retry(ctx context.Context) FlushResult {
	s.mu.Lock()
	s.offline = false
	s.mu.Unlock()
	return s.Flush(ctx)
}

// Flush sends queued events oldest first. It stops at the first failure
// that may go away (network, 5xx, rate limit) and drops events the server
// will never accept (task finished, wrong device, validation).
func (s *Sender) Flush(ctx context.Context) FlushResult {
	var res FlushResult
	rows, err := s.Spool.pending(ctx)
	if err != nil {
		res.Err = err
		return res
	}
	for i, r := range rows {
		outcome, err := s.send(ctx, r)
		switch {
		case err == nil:
			res.Sent++
			if outcome == "duplicate" {
				res.Duplicate++
			}
			_ = s.Spool.remove(ctx, r.id)
		case isPermanent(err):
			res.Dropped = append(res.Dropped, fmt.Sprintf("%s %s: %v", r.taskID, r.req.Type, err))
			_ = s.Spool.remove(ctx, r.id)
		default:
			s.Spool.fail(ctx, r.id, err.Error())
			s.mu.Lock()
			s.offline = true
			s.mu.Unlock()
			res.Err = err
			res.Remaining = len(rows) - i
			return res
		}
	}
	return res
}

func isPermanent(err error) bool {
	var te *cloud.TaskError
	if errors.As(err, &te) {
		return te.Permanent()
	}
	return false
}

// send posts one event. A status change carries the task's current version;
// a version conflict refreshes it once, an invalid transition keeps the
// event's data and drops only the status change.
func (s *Sender) send(ctx context.Context, r row) (string, error) {
	req := r.req
	req.DeviceID = s.DeviceID
	conflicts := 0
	for {
		if req.Status != "" {
			v, err := s.version(ctx, r.taskID)
			if err != nil {
				return "", err
			}
			req.ExpectedVersion = v
		} else {
			req.ExpectedVersion = 0
		}
		cctx, cancel := context.WithTimeout(ctx, sendTimeout)
		out, err := s.Client.AppendTaskEvent(cctx, r.taskID, req)
		cancel()
		if err == nil {
			s.mu.Lock()
			s.versions[r.taskID] = out.Task.Version
			if cloud.TaskClosed(out.Task.Status) {
				s.closed[r.taskID] = true
			}
			s.mu.Unlock()
			if out.Duplicate {
				return "duplicate", nil
			}
			return "sent", nil
		}
		switch cloud.TaskErrorCode(err) {
		case "task_closed":
			s.mu.Lock()
			s.closed[r.taskID] = true
			s.mu.Unlock()
		case "version_conflict":
			conflicts++
			if conflicts > 1 {
				return "", transient(err)
			}
			s.mu.Lock()
			delete(s.versions, r.taskID)
			s.mu.Unlock()
			continue
		case "invalid_transition":
			if req.Status != "" {
				req.Status = ""
				continue
			}
		}
		return "", err
	}
}

// transient wraps a permanent-looking error so the flush keeps the event.
type transientErr struct{ error }

func (t transientErr) Unwrap() error { return nil }

func transient(err error) error { return transientErr{err} }

func (s *Sender) version(ctx context.Context, taskID string) (int, error) {
	s.mu.Lock()
	v, ok := s.versions[taskID]
	s.mu.Unlock()
	if ok {
		return v, nil
	}
	cctx, cancel := context.WithTimeout(ctx, sendTimeout)
	defer cancel()
	t, _, err := s.Client.GetTask(cctx, taskID)
	if err != nil {
		return 0, err
	}
	s.SetVersion(taskID, t.Version)
	return t.Version, nil
}
