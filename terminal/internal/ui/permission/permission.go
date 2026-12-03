// Package permission carries approval requests from the agent to the TUI's
// permission dialog and the user's answer back.
package permission

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"

	"github.com/layerflow/terminal/internal/ui/pubsub"
)

// The user's answers.
const (
	ActionAllowSession = "allow_session"
	ActionAllow        = "allow"
	ActionDeny         = "deny"
)

type PermissionRequest struct {
	ID          string `json:"id"`
	SessionID   string `json:"session_id"`
	ToolName    string `json:"tool_name"`
	Description string `json:"description"`
	Action      string `json:"action"`
	Params      any    `json:"params"`
	Path        string `json:"path"`
}

type CreatePermissionRequest struct {
	SessionID   string `json:"session_id"`
	ToolName    string `json:"tool_name"`
	Description string `json:"description"`
	Action      string `json:"action"`
	Params      any    `json:"params"`
	Path        string `json:"path"`
}

// Service publishes approval requests (CreatedEvent) and withdraws them
// (DeletedEvent) when the run that asked is cancelled. Session-wide grants
// are kept by the caller (tools.Approver), not here.
type Service interface {
	pubsub.Suscriber[PermissionRequest]
	GrantPersistant(permission PermissionRequest)
	Grant(permission PermissionRequest)
	Deny(permission PermissionRequest)
	// Ask blocks until the user answers and returns ActionAllow,
	// ActionAllowSession or ActionDeny. A cancelled ctx counts as a deny.
	Ask(ctx context.Context, opts CreatePermissionRequest) string
}

type permissionService struct {
	*pubsub.Broker[PermissionRequest]
	pending sync.Map // request id -> chan string
}

func NewPermissionService() Service {
	return &permissionService{Broker: pubsub.NewBroker[PermissionRequest]()}
}

func (s *permissionService) answer(p PermissionRequest, action string) {
	if ch, ok := s.pending.LoadAndDelete(p.ID); ok {
		ch.(chan string) <- action
	}
}

func (s *permissionService) GrantPersistant(p PermissionRequest) { s.answer(p, ActionAllowSession) }
func (s *permissionService) Grant(p PermissionRequest)           { s.answer(p, ActionAllow) }
func (s *permissionService) Deny(p PermissionRequest)            { s.answer(p, ActionDeny) }

func (s *permissionService) Ask(ctx context.Context, opts CreatePermissionRequest) string {
	req := PermissionRequest{
		ID:          newRequestID(),
		SessionID:   opts.SessionID,
		ToolName:    opts.ToolName,
		Description: opts.Description,
		Action:      opts.Action,
		Params:      opts.Params,
		Path:        opts.Path,
	}
	ch := make(chan string, 1)
	s.pending.Store(req.ID, ch)
	s.Publish(pubsub.CreatedEvent, req)

	select {
	case action := <-ch:
		return action
	case <-ctx.Done():
		s.pending.Delete(req.ID)
		s.Publish(pubsub.DeletedEvent, req)
		return ActionDeny
	}
}

var requestIDCounter atomic.Uint64

func newRequestID() string {
	return fmt.Sprintf("req-%d", requestIDCounter.Add(1))
}
