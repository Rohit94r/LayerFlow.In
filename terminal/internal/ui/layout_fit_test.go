package ui

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/ansi"
	"github.com/muesli/termenv"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/session"
	"github.com/layerflow/terminal/internal/storage"
	"github.com/layerflow/terminal/internal/ui/backend"
	"github.com/layerflow/terminal/internal/ui/components/chat"
)

// The whole view must fit the window exactly. Bubble Tea keeps the BOTTOM of a
// view taller than the terminal, so every extra line silently cuts the top of
// the conversation and the sidebar's header.
func TestViewFitsTheWindow(t *testing.T) {
	// Render like a real colour terminal: backgrounds pad lines to their width,
	// which is what exposes a component wider than its slot.
	lipgloss.SetColorProfile(termenv.TrueColor)
	defer lipgloss.SetColorProfile(termenv.Ascii)
	db, err := storage.Open(&storage.Options{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("open storage: %v", err)
	}
	defer storage.Close()
	store := session.NewSQLStore(db)
	ctx := context.Background()
	sess := &session.Session{Title: strings.Repeat("a long session title ", 4), ProjectPath: "."}
	if err := store.Create(ctx, sess); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		_ = store.AddMessage(ctx, &session.Message{SessionID: sess.ID, Role: "user", Content: fmt.Sprintf("question %d", i)})
		_ = store.AddMessage(ctx, &session.Message{SessionID: sess.ID, Role: "assistant", Content: fmt.Sprintf("answer %d", i)})
	}
	a := backend.NewApp(&backend.State{Sessions: store, Project: ".", Model: cloud.DefaultModel})

	for _, size := range [][2]int{{60, 20}, {80, 24}, {120, 36}, {160, 48}, {100, 30}} {
		t.Run(fmt.Sprintf("empty/%dx%d", size[0], size[1]), func(t *testing.T) {
			m := drive(New(a), tea.WindowSizeMsg{Width: size[0], Height: size[1]})
			lines := strings.Split(m.View(), "\n")
			if len(lines) != size[1] {
				t.Errorf("start screen is %d lines, window is %d", len(lines), size[1])
			}
			for i, l := range lines {
				if w := ansi.StringWidth(l); w > size[0] {
					t.Errorf("start screen line %d is %d wide, window is %d", i, w, size[0])
				}
			}
		})
		t.Run(fmt.Sprintf("%dx%d", size[0], size[1]), func(t *testing.T) {
			m := New(a)
			m = drive(m, tea.WindowSizeMsg{Width: size[0], Height: size[1]})
			m = drive(m, chat.SessionSelectedMsg{ID: sess.ID, Title: sess.Title})
			out := m.View()
			if !strings.Contains(ansi.Strip(out), "answer 2") {
				t.Fatalf("conversation did not render:\n%s", ansi.Strip(out))
			}
			lines := strings.Split(out, "\n")
			if len(lines) != size[1] {
				t.Errorf("view is %d lines, window is %d", len(lines), size[1])
			}
			for i, l := range lines {
				if w := ansi.StringWidth(l); w > size[0] {
					t.Errorf("line %d is %d wide, window is %d: %q", i, w, size[0], ansi.Strip(l))
				}
			}
			if !strings.Contains(ansi.Strip(out), "cwd:") {
				t.Errorf("sidebar header (cwd) is not on screen:\n%s", ansi.Strip(out))
			}
		})
	}
}

// drive delivers msg and then runs the commands it returns (and theirs), the
// way the Bubble Tea runtime would, skipping ticks and anything slow.
func drive(m tea.Model, msg tea.Msg) tea.Model {
	queue := []tea.Msg{msg}
	for steps := 0; len(queue) > 0 && steps < 200; steps++ {
		next := queue[0]
		queue = queue[1:]
		var cmd tea.Cmd
		m, cmd = m.Update(next)
		queue = append(queue, run(cmd)...)
	}
	return m
}

func run(cmd tea.Cmd) []tea.Msg {
	if cmd == nil {
		return nil
	}
	done := make(chan tea.Msg, 1)
	go func() { done <- cmd() }()
	select {
	case msg := <-done:
		switch v := msg.(type) {
		case tea.BatchMsg:
			var out []tea.Msg
			for _, c := range v {
				out = append(out, run(c)...)
			}
			return out
		case nil:
			return nil
		default:
			return []tea.Msg{v}
		}
	case <-time.After(50 * time.Millisecond):
		return nil // a tick or a subscription: not needed for a layout check
	}
}
