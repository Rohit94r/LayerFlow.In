package tui

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/charmbracelet/lipgloss"

	"github.com/layerflow/terminal/internal/session"
)

// These tests are the UI's safety net.
//
// Each one corresponds to a bug class that has actually bitten a terminal UI:
// content wider than the terminal (wrapped mid-word into garbage), content
// taller than the terminal (bottom clipped with no way to scroll to it), and
// multibyte text measured in bytes rather than display cells (which drops a
// border into the wrong column). A visual redesign cannot regress any of these,
// so they gate every change.

// newAuditApp builds an app at an explicit size. Uses lipgloss.Width rather
// than len() because the terminal measures display cells — len() passes on
// ASCII and fails on exactly the input most likely to break: emoji, CJK,
// Devanagari.
func newAuditApp(width, height int) *App {
	a := NewApp(&State{
		Model:         "gpt-4o-mini",
		Version:       "0.2.15",
		Authenticated: true,
	})
	a.width = width
	a.height = height
	return a
}

func cells(s string) int { return lipgloss.Width(s) }

// assertFits fails when output exceeds the terminal in either dimension.
// Lipgloss deliberately does not wrap, so a width bug appears as garbage
// mid-word rather than a clean error.
func assertFits(t *testing.T, name, rendered string, width, height int) {
	t.Helper()

	for i, line := range strings.Split(rendered, "\n") {
		if got := cells(line); got > width {
			t.Errorf("%s: line %d is %d cells, terminal is %d\n  %q", name, i+1, got, width, line)
		}
	}
	if got := len(strings.Split(rendered, "\n")); got > height {
		t.Errorf("%s: %d lines, terminal is %d tall", name, got, height)
	}
}

// Real-world terminal sizes. 80x24 is the important one: the classic default
// that breaks any layout tuned on a wide monitor.
var auditSizes = []struct {
	name          string
	width, height int
}{
	{"tiny-40x12", 40, 12},
	{"classic-80x24", 80, 24},
	{"laptop-100x30", 100, 30},
	{"wide-160x45", 160, 45},
}

func TestAuditHomeFitsTerminal(t *testing.T) {
	for _, s := range auditSizes {
		a := newAuditApp(s.width, s.height)
		a.screen = screenHome
		assertFits(t, "home/"+s.name, a.renderHome(), s.width, s.height)
	}
}

func TestAuditChatFitsTerminal(t *testing.T) {
	for _, s := range auditSizes {
		a := newAuditApp(s.width, s.height)
		a.screen = screenChat
		a.messages = []session.Message{{Role: "user", Content: "Refactor the auth middleware"}}
		assertFits(t, "chat/"+s.name, a.renderChat(), s.width, s.height)
	}
}

func TestAuditStatusBarFitsNarrowTerminal(t *testing.T) {
	// The status bar packs three columns. The bug this guards: the right-hand
	// column still renders at 40 cells and pushes past the edge, which reads
	// as a stray fragment floating after the border.
	for _, s := range auditSizes {
		a := newAuditApp(s.width, s.height)
		assertFits(t, "status/"+s.name, a.renderStatusBar(), s.width, 4)
	}
}

func TestAuditBrandFitsTerminal(t *testing.T) {
	for _, s := range auditSizes {
		assertFits(t, "brand/"+s.name, renderBrand(s.width, s.height), s.width, s.height)
	}
}

func TestAuditHomeHintsFitAtEveryThreshold(t *testing.T) {
	// Hints are additive — each one appears once the terminal is wide enough.
	// The bug: an off-by-one threshold, or padding counted twice, so the row
	// overflows exactly where the new hint first appears. Test the boundaries.
	for _, w := range []int{40, 62, 63, 64, 65, 84, 85, 86, 87, 120} {
		assertFits(t, "hints", renderHomeHints(w, true), w, 3)
	}
}

func TestAuditMultibyteInputKeepsLayout(t *testing.T) {
	// A user asking in their own language must not produce a broken layout.
	// The failure is subtle: len() counts bytes, so "नमस्ते" is 12 bytes but
	// 6 cells, and a byte-based width check either clips or misplaces borders.
	a := newAuditApp(80, 24)
	a.screen = screenHome
	a.home.SetValue("नमस्ते — مرحبا — 你好 — café 🚀")
	assertFits(t, "home/multibyte", a.renderHome(), 80, 24)
}

func TestAuditLongUnbrokenWordDoesNotOverflow(t *testing.T) {
	// One 200-char token — a minified URL, a base64 blob, a long path. There
	// are no spaces to wrap on, so a layout relying on word wrapping falls off
	// the edge.
	a := newAuditApp(80, 24)
	a.screen = screenChat
	a.messages = []session.Message{{Role: "user", Content: strings.Repeat("x", 200)}}
	assertFits(t, "chat/long-word", a.renderChat(), 80, 24)
}

func TestAuditHomeIsNotSparse(t *testing.T) {
	// Guards the "lopsided dead zone" class of bug: a bad height calculation
	// pads the screen out with a huge run of blank lines and the UI looks
	// empty and broken even though nothing overflows.
	a := newAuditApp(80, 24)
	a.screen = screenHome
	home := a.renderHome()

	run, blanks := 0, 0
	lines := strings.Split(home, "\n")
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			blanks++
			run++
			if run > 14 {
				t.Errorf("home: %d consecutive blank lines — layout is not filling the screen", run)
			}
		} else {
			run = 0
		}
	}
	if blanks > 22 {
		t.Errorf("home: %d blank lines of %d — too sparse", blanks, len(lines))
	}
}

func TestAuditRenderIsDeterministic(t *testing.T) {
	// The same state must render identically. Non-determinism in View is the
	// classic cause of Bubble Tea flicker: the framework re-renders on every
	// tick and diffs frames, so an unstable frame makes the whole UI shake.
	a := newAuditApp(80, 24)
	a.screen = screenHome
	first := a.renderHome()
	for i := 0; i < 5; i++ {
		if got := a.renderHome(); got != first {
			t.Fatalf("render not deterministic on call %d", i+1)
		}
	}
}

func TestAuditZeroAndTinySizeDoesNotPanic(t *testing.T) {
	// WindowSizeMsg can arrive before the terminal reports dimensions, and a
	// View that indexes an empty slice panics and kills the TUI with no way
	// back except killing the process.
	for _, s := range []struct{ w, h int }{{0, 0}, {1, 1}, {0, 24}, {24, 0}} {
		a := newAuditApp(s.w, s.h)
		a.screen = screenHome
		_ = a.renderHome()
		a.screen = screenChat
		_ = a.renderChat()
		_ = a.View()
	}
}

func TestAuditTruncationStaysRuneAligned(t *testing.T) {
	// Truncating by bytes splits a rune and emits invalid UTF-8, which renders
	// as a replacement box. Every truncation path in the UI must be
	// rune-aligned.
	for _, s := range []string{"🚀🚀🚀", "नमस्ते", "你好世界", "a🚀b"} {
		if cut := shorten(s, 3); !utf8.ValidString(cut) {
			t.Errorf("shorten(%q, 3) produced invalid UTF-8: %q", s, cut)
		}
	}
}

func TestAuditErrorMessagesAreActionable(t *testing.T) {
	// A raw provider error is the worst thing to show a user: it names an
	// HTTP status and an internal code and tells them nothing about what to do
	// next. Each of these must map to a sentence that names a next action.
	cases := []struct {
		err  error
		want string // substring that must appear
	}{
		{errors.New("401 Unauthorized"), "lf login"},
		{errors.New("connection refused"), "connection"},
		{errors.New("i/o timeout"), "time"},
		{errors.New("model gpt-9 does not exist"), "/models"},
		{errors.New("budget exceeded"), "limit"},
		{nil, "wrong"},
	}
	for _, c := range cases {
		got := userError(c.err)
		if c.want == "wrong" {
			// A nil error must still produce something printable, not an empty
			// line the user cannot interpret.
			if strings.TrimSpace(got) == "" {
				t.Error("userError(nil) returned an empty message")
			}
			continue
		}
		if !strings.Contains(strings.ToLower(got), strings.ToLower(c.want)) {
			t.Errorf("userError(%v) = %q, want it to mention %q", c.err, got, c.want)
		}
	}
}

func TestAuditErrorTextFitsNarrowTerminal(t *testing.T) {
	// An error is rendered into the conversation body and the toast. A long
	// one that overflows pushes the composer off-screen, which is exactly when
	// the user needs to see it.
	a := newAuditApp(40, 12)
	a.screen = screenChat
	a.messages = []session.Message{
		{Role: "system", Content: userError(errors.New("401 Unauthorized"))},
	}
	assertFits(t, "chat/error", a.renderChat(), 40, 12)
}