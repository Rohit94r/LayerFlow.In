package tui

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/charmbracelet/lipgloss"

	"github.com/layerflow/terminal/internal/session"
)

// TestDumpLayout is a visual inspection harness, not an assertion.
//
// Run it and read the output:
//
//	go test ./internal/tui/ -run TestDumpLayout -v
//
// A layout can satisfy every width/height assertion and still look wrong —
// bad rhythm, competing visual weight, a dead zone at the bottom. Those are
// judgments, and the only way to make one is to look.
//
// Widths are shown as a ruler because "it overflows by two cells" is
// invisible in a terminal you are already inside.
func TestDumpLayout(t *testing.T) {
	if os.Getenv("LF_DUMP") == "" {
		t.Skip("set LF_DUMP=1 to inspect rendered layouts")
	}

	type size struct {
		name          string
		width, height int
	}
	sizes := []size{
		{"classic-80x24", 80, 24},
		{"tiny-40x12", 40, 12},
		{"laptop-100x30", 100, 30},
	}

	for _, s := range sizes {
		a := newAuditApp(s.width, s.height)

		t.Logf("\n╔══ %s ═══════════════════════════════════════════════╗", s.name)

		// Ruler makes column overflow legible at a glance.
		ruler := strings.Builder{}
		for i := 0; i < s.width; i++ {
			if i%10 == 0 {
				ruler.WriteByte(byte('0' + (i/10)%10))
			} else {
				ruler.WriteByte('·')
			}
		}
		t.Logf("   %s", ruler.String())

		a.screen = screenHome
		t.Logf("┌─ HOME ─────────────────────────────────────────────────")
		for i, line := range strings.Split(a.renderHome(), "\n") {
			t.Logf("%2d │%s│ w=%d", i+1, line, lipgloss.Width(line))
		}
		t.Logf("└───────────────────────────────────────────────────────────")

		a2 := newAuditApp(s.width, s.height)
		a2.screen = screenChat
		a2.messages = []session.Message{
			{Role: "user", Content: "Refactor the auth middleware and add tests"},
			{Role: "assistant", Content: "I'll start by reading the current middleware."},
		}
		t.Logf("┌─ CHAT ───────────────────────────────────────────────────")
		for i, line := range strings.Split(a2.renderChat(), "\n") {
			t.Logf("%2d │%s│ w=%d", i+1, line, lipgloss.Width(line))
		}
		t.Logf("└───────────────────────────────────────────────────────────")

		t.Logf("┌─ STATUS BAR ────────────────────────────────────────────")
		for i, line := range strings.Split(a2.renderStatusBar(), "\n") {
			t.Logf("%2d │%s│ w=%d", i+1, line, lipgloss.Width(line))
		}
		t.Logf("└───────────────────────────────────────────────────────────")
	}

	fmt.Println("dump complete")
}