package agent

import (
	"context"

	"github.com/layerflow/terminal/internal/ui/config"
	"github.com/layerflow/terminal/internal/ui/message"
	"github.com/layerflow/terminal/internal/ui/models"
	"github.com/layerflow/terminal/internal/ui/pubsub"
)

const (
	AgentToolName = "agent"
)

type AgentParams struct {
	Prompt string `json:"prompt"`
}

type AgentEventType string

const (
	AgentEventTypeError     AgentEventType = "error"
	AgentEventTypeResponse  AgentEventType = "response"
	AgentEventTypeSummarize AgentEventType = "summarize"
)

type AgentEvent struct {
	Type    AgentEventType
	Message message.Message
	Error   error

	// When summarizing
	SessionID string
	Progress  string
	Done      bool
}

type Service interface {
	pubsub.Suscriber[AgentEvent]
	Model() models.Model
	Run(ctx context.Context, sessionID string, content string, attachments ...message.Attachment) (<-chan AgentEvent, error)
	Cancel(sessionID string)
	IsSessionBusy(sessionID string) bool
	IsBusy() bool
	Update(agentName config.AgentName, modelID models.ModelID) (models.Model, error)
	Summarize(ctx context.Context, sessionID string) error
	// Mode is the working mode for the next run: "plan" (read-only) or
	// "build" (approved writes and commands).
	Mode() string
	// SetMode switches the mode for later runs; a running turn keeps the
	// mode it started with.
	SetMode(mode string) error
	// Undo reverts the file changes of the session's last run (or, with
	// all, of the whole session) and returns a one-line summary. Files
	// changed since the agent wrote them are left alone.
	Undo(ctx context.Context, sessionID string, all bool) (string, error)
}
