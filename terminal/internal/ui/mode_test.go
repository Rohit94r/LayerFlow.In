package ui

import (
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"

	"github.com/layerflow/terminal/internal/ui/components/chat"
	"github.com/layerflow/terminal/internal/ui/config"
)

// shift+tab toggles Plan/Build, the status bar shows the mode, and /plan and
// /build typed in the editor switch it without reaching the model.
func TestModeToggleKeyAndSlashCommands(t *testing.T) {
	m, store, sessionID := newAuditApp(t)
	coder := func() string { return m.(appModel).app.CoderAgent.Mode() }
	if coder() != "build" || !strings.Contains(m.View(), "BUILD") {
		t.Fatalf("default mode = %q", coder())
	}

	m = feedKey(m, tea.KeyMsg{Type: tea.KeyShiftTab})
	if coder() != "plan" || config.Get().Mode != "plan" {
		t.Fatalf("after shift+tab mode = %q", coder())
	}
	if !strings.Contains(m.View(), "PLAN") {
		t.Error("status bar does not show PLAN")
	}
	m = feedKey(m, tea.KeyMsg{Type: tea.KeyShiftTab})
	if coder() != "build" {
		t.Fatalf("second shift+tab mode = %q", coder())
	}

	before, _ := store.GetMessages(t.Context(), sessionID, 0)
	m2, cmd := m.Update(chat.SendMsg{Text: "/plan"})
	m = runCmd(m2, cmd)
	if coder() != "plan" {
		t.Errorf("/plan → mode %q", coder())
	}
	m2, cmd = m.Update(chat.SendMsg{Text: "/build"})
	m = runCmd(m2, cmd)
	if coder() != "build" {
		t.Errorf("/build → mode %q", coder())
	}
	after, _ := store.GetMessages(t.Context(), sessionID, 0)
	if len(after) != len(before) {
		t.Errorf("slash commands reached the session: %d → %d messages", len(before), len(after))
	}
}
