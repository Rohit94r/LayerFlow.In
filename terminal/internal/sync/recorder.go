package sync

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
)

// pushBatch matches the server's per-request op limit.
const pushBatch = 200

// Recorder journals local sessions and messages so the next push sends them
// to the cloud, where they show up on the project page. Payload shapes are
// pinned with the server (unix-ms timestamps):
//
//	session: {title, model?, project_id?, created_at, updated_at}
//	message: {session_id, role, content, model?, created_at, project_id?}
//
// Every call appends a new op with a unique op id, so a re-recorded session
// (new title, new updated_at) is not dropped as a duplicate.
type Recorder struct {
	DB        *sql.DB
	ProjectID string // linked project; empty when the folder is not linked
}

// Session journals a session create/update.
func (r *Recorder) Session(ctx context.Context, id, title, model string, createdAt, updatedAt int64) error {
	payload := map[string]any{"title": title, "created_at": createdAt, "updated_at": updatedAt}
	if model != "" {
		payload["model"] = model
	}
	if r.ProjectID != "" {
		payload["project_id"] = r.ProjectID
	}
	return r.append(ctx, "session", id, payload)
}

// Message journals one user or assistant message.
func (r *Recorder) Message(ctx context.Context, id, sessionID, role, content, model string, createdAt int64) error {
	payload := map[string]any{"session_id": sessionID, "role": role, "content": content, "created_at": createdAt}
	if model != "" {
		payload["model"] = model
	}
	if r.ProjectID != "" {
		payload["project_id"] = r.ProjectID
	}
	return r.append(ctx, "message", id, payload)
}

func (r *Recorder) append(ctx context.Context, entity, entityID string, payload map[string]any) error {
	if r == nil || r.DB == nil {
		return nil
	}
	deviceID, err := GetDeviceID(ctx, r.DB)
	if err != nil {
		return err
	}
	tick, err := nextTick(ctx, r.DB)
	if err != nil {
		return err
	}
	return NewSQLJournal(r.DB).Append(ctx, Operation{
		OpID:     generateOpID(),
		Entity:   entity,
		EntityID: entityID,
		Payload:  payload,
		DeviceID: deviceID,
		OpTick:   tick,
		State:    StateQueued,
	})
}

// nextTick advances this device's Lamport counter. It is kept apart from the
// server watermark, which is a different sequence.
func nextTick(ctx context.Context, db *sql.DB) (int64, error) {
	v, err := GetMeta(ctx, db, "op_tick")
	if err != nil {
		return 0, err
	}
	n, _ := strconv.ParseInt(v, 10, 64)
	n++
	return n, SetMeta(ctx, db, "op_tick", strconv.FormatInt(n, 10))
}

// PushPending sends queued ops in server-sized batches and records the
// outcome in the journal. It never moves the pull watermark: pushing our own
// ops says nothing about other devices' ops we have not pulled yet.
func PushPending(ctx context.Context, db *sql.DB, client Client) (int, error) {
	journal := NewSQLJournal(db)
	deviceID, err := GetDeviceID(ctx, db)
	if err != nil {
		return 0, err
	}
	pending, err := journal.Pending(ctx)
	if err != nil {
		return 0, err
	}
	accepted, err := pushOps(ctx, journal, client, deviceID, pending)
	return accepted, err
}

func pushOps(ctx context.Context, journal Journal, client Client, deviceID string, ops []Operation) (int, error) {
	accepted := 0
	for start := 0; start < len(ops); start += pushBatch {
		batch := ops[start:min(start+pushBatch, len(ops))]
		for i := range batch {
			batch[i].DeviceID = deviceID
		}
		res, err := client.Push(ctx, batch)
		if err != nil {
			return accepted, fmt.Errorf("push: %w", err)
		}
		for _, id := range res.Accepted {
			_ = journal.MarkAcked(ctx, id)
		}
		for _, rej := range res.Rejected {
			_ = journal.MarkFailed(ctx, rej.OpID, rej.Reason)
		}
		accepted += len(res.Accepted)
	}
	return accepted, nil
}
