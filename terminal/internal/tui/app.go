package tui

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	bkey "github.com/charmbracelet/bubbles/key"
	"github.com/charmbracelet/bubbles/textarea"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/layerflow/terminal/internal/auth"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/git"
	"github.com/layerflow/terminal/internal/search"
	"github.com/layerflow/terminal/internal/session"
)

// screen identifies the primary view.
type screen int

const (
	screenHome screen = iota
	screenChat
)

// overlay identifies an open modal on top of the current screen.
type overlay int

const (
	overlayNone overlay = iota
	overlaySlash
	overlaySearch
	overlaySessions
	overlayModels
	overlayActivity
	overlayHelp
	overlayLogin
)

// toastKind styles a transient notification.
type toastKind int

const (
	toastInfo toastKind = iota
	toastSuccess
	toastError
)

// toast is a transient notification.
type toast struct {
	text string
	kind toastKind
}

// ─── Messages ────────────────────────────────────────────────────────────────

type streamChunkMsg struct{ text string }

type streamDoneMsg struct {
	resp *cloud.ChatResponse
	err  error
}

type improveResultMsg struct {
	result *cloud.ImproveResponse
	err    error
}

type toastMsg struct {
	text string
	kind toastKind
}

type tickMsg struct{}

type modelsLoadedMsg struct {
	models []cloud.Model
	err    error
}

type sessionsLoadedMsg struct {
	sessions []session.Session
	rows     []sessionRow
	err      error
}

type gitStatusMsg struct {
	status git.Status
	repo   bool // true when the cwd is inside a git repository
}

type searchResultsMsg struct {
	query string
	hits  []search.Hit
	err   error
}

type loginResultMsg struct {
	err error
}

// pendingSendMsg fires right after the chat screen mounts, sending the text
// that was typed on the home screen.
type pendingSendMsg struct{}

// ─── App ─────────────────────────────────────────────────────────────────────

// App is the root Bubble Tea model.
type App struct {
	st     *State
	keymap KeyMap
	prog   *tea.Program

	width  int
	height int

	screen  screen
	overlay overlay

	// Chat state
	session       *session.Session
	messages      []session.Message
	streamingText strings.Builder
	streaming     bool
	cancelled     bool
	loading       bool
	cursorOn      bool

	// Inputs
	home        homeInput
	homeFocused bool
	chatInput   textarea.Model
	chatFocused bool
	pendingSend string

	// Toast state
	toasts []toast

	// Overlay instances
	slash    *slashPopup
	search   *searchModel
	sessions *sessionsModel
	models   *modelsModel
	activity *activityModel
	login    *loginModel
	help     *helpModel

	// Streaming cancellation
	cancelFn func()

	// Streaming result scratch (read by the pump after channel closes)
	streamResp *cloud.ChatResponse
	streamErr  error

	// Live streaming pump channels. The pump is a re-armable command: Bubble
	// Tea calls a command exactly once per frame, so the streamChunkMsg handler
	// must return a *new* drain command after each chunk or the next chunk never
	// gets read and the chat stalls after the first token.
	streamCh   chan streamChunkMsg
	streamDone chan struct{}

	// Render cache: message ID → pre-rendered string. Avoids re-running
	// glamour markdown on every View() tick (220ms) for all historical
	// messages. Only the streaming buffer is re-rendered on new text.
	renderedCache       map[string]string
	lastStreamRenderLen int

	// Chat viewport scrolling. scrollOffset == 0 means "follow the latest
	// message"; scrolling up increases it. streamDoneAt tracks the last token
	// arrival so we can show a "new messages" hint without forcing a scroll.
	scrollOffset int
	viewH        int // conversation viewport height (set during render)
	lastStreamAt time.Time

	// Model error fallback: a request is retried once with an available
	// model instead of leaving an invalid model selected.
	fallbackTried bool
	lastPrompt    []cloud.Message

	// Agent (tool-calling) state for the chat conversation.
	toolRound      int
	lastToolCalls  []cloud.ToolCall
	pendingToolIdx int
}

// NewApp creates the root app model.
func NewApp(st *State) *App {
	return &App{
		st:            st,
		keymap:        DefaultKeyMap(),
		screen:        screenHome,
		overlay:       overlayNone,
		home:          newHomeInput(),
		homeFocused:   true,
		chatInput:     newChatInput(),
		renderedCache: make(map[string]string),
	}
}

// Init implements tea.Model.
func (a *App) Init() tea.Cmd {
	return tea.Batch(
		a.tickCmd(),
		a.loadGitStatus(),
		a.loadModels(),
	)
}

// View implements tea.Model.
func (a *App) View() string {
	if a.width == 0 || a.height == 0 {
		return "Initializing..."
	}

	var body string
	switch a.screen {
	case screenHome:
		body = a.renderHome()
	case screenChat:
		body = a.renderChat()
	}

	// Overlays draw on top of the current screen. The activity drawer sits
	// beside the underlying screen instead of replacing it.
	switch a.overlay {
	case overlaySlash:
		body = a.slash.View()
	case overlaySearch:
		body = a.search.View()
	case overlaySessions:
		body = a.sessions.View()
	case overlayModels:
		body = a.models.View()
	case overlayActivity:
		drawer := a.activity.View()
		mainW := a.width - drawerWidth - 6
		if mainW < 10 {
			mainW = 10
		}
		main := lipgloss.NewStyle().
			Width(mainW).
			Render(body)
		body = lipgloss.JoinHorizontal(lipgloss.Left, main, drawer)
	case overlayHelp:
		body = a.help.View()
	case overlayLogin:
		body = a.login.View()
	}

	// Safety net: never emit more lines than the terminal is tall. This
	// prevents flicker and layout jumps on very small terminals.
	if a.height > 0 && lipgloss.Height(body) > a.height {
		lines := strings.Split(body, "\n")
		body = strings.Join(lines[:a.height], "\n")
	}

	// Apply the dark background to the full screen.
	return styleApp.Width(a.width).Height(a.height).Render(body)
}

// Update implements tea.Model.
func (a *App) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		a.width = msg.Width
		a.height = msg.Height
		return a, nil

	case tea.MouseMsg:
		// Mouse wheel scrolls the chat conversation (only meaningful there).
		if a.overlay == overlayNone && a.screen == screenChat {
			switch msg.Button {
			case tea.MouseButtonWheelUp:
				a.scrollOffset += scrollStep
				return a, nil
			case tea.MouseButtonWheelDown:
				a.scrollOffset -= scrollStep
				if a.scrollOffset < 0 {
					a.scrollOffset = 0
				}
				return a, nil
			}
		}
		return a, nil

	case tickMsg:
		a.cursorOn = !a.cursorOn
		return a, a.tickCmd()

	case pendingSendMsg:
		return a.handlePendingSend()

	case toastMsg:
		a.pushToast(msg.text, msg.kind)
		return a, nil

	case streamChunkMsg:
		a.streamingText.WriteString(msg.text)
		// Re-arm the pump: without returning a fresh command Bubble Tea never
		// reads the next chunk and the stream stalls after the first token.
		return a, a.drainStream

	case streamDoneMsg:
		return a.handleStreamDone(msg)

	case toolRoundDoneMsg:
		return a.handleToolRoundDone(msg)

	case improveResultMsg:
		return a.handleImproveResult(msg)

	case gitStatusMsg:
		a.st.GitRepo = msg.repo
		a.st.Branch = msg.status.Branch
		return a, nil

	case loginResultMsg:
		return a.handleLoginResult(msg)
	case modelsLoadedMsg:
		// When the model-switcher overlay is open, the async load result must
		// reach the overlay so `loading` clears and the full model list renders.
		// Otherwise the top-level auto-select handler consumes it and the
		// overlay stays stuck on the seeded single row.
		if a.overlay == overlayModels && a.models != nil {
			return a.models.Update(msg)
		}
		return a.handleModelsLoaded(msg)
	case errorMsg:
		errStr := msg.err.Error()
		if len(errStr) > 60 {
			errStr = errStr[:60] + "…"
		}
		a.pushToast("Error: "+errStr, toastError)
		a.loading = false
		return a, nil
	}

	// Route to overlay first; overlays consume most keys.
	if a.overlay != overlayNone {
		return a.updateOverlay(msg)
	}

	// Global keys when no overlay is open.
	if key, ok := msg.(tea.KeyMsg); ok {
		if handled, cmd := a.handleGlobalKey(key); handled {
			return a, cmd
		}
	}

	switch a.screen {
	case screenHome:
		return a.updateHome(msg)
	case screenChat:
		return a.updateChat(msg)
	}

	return a, nil
}

// handleGlobalKey processes keys that work on every screen.
// Returns true if the key was consumed.
func (a *App) handleGlobalKey(key tea.KeyMsg) (bool, tea.Cmd) {
	switch {
	case bkey.Matches(key, a.keymap.Palette):
		a.openSlashPopup()
		return true, nil
	case bkey.Matches(key, a.keymap.Search):
		a.openSearch()
		return true, nil
	case bkey.Matches(key, a.keymap.Sessions):
		a.openSessions()
		return true, nil
	case bkey.Matches(key, a.keymap.Models):
		return true, a.openModels()
	case bkey.Matches(key, a.keymap.Activity):
		a.openActivity()
		return true, a.activity.refresh()
	case bkey.Matches(key, a.keymap.Help):
		a.openHelp()
		return true, nil
	case key.String() == "ctrl+c":
		if a.streaming {
			a.cancelStream()
			return true, nil
		}
		if a.overlay != overlayNone {
			a.closeOverlay()
			return true, nil
		}
		// Quit.
		return true, tea.Quit
	}
	return false, nil
}

func (a *App) cancelStream() {
	if a.cancelFn != nil {
		a.cancelFn()
		a.cancelFn = nil
	}
	a.streaming = false
	a.cancelled = true
	a.pushToast("Streaming cancelled", toastInfo)
}

func (a *App) cancel() {
	if a.cancelFn != nil {
		a.cancelFn()
		a.cancelFn = nil
	}
}

// ─── Toasts ──────────────────────────────────────────────────────────────────

func (a *App) tickCmd() tea.Cmd {
	return tea.Tick(220*time.Millisecond, func(time.Time) tea.Msg { return tickMsg{} })
}

func (a *App) pushToast(text string, kind toastKind) {
	a.toasts = append(a.toasts, toast{text: text, kind: kind})
	if len(a.toasts) > 5 {
		a.toasts = a.toasts[len(a.toasts)-5:]
	}
}

func (a *App) renderToasts() string {
	if len(a.toasts) == 0 {
		return ""
	}
	var lines []string
	for _, t := range a.toasts {
		var s lipgloss.Style
		switch t.kind {
		case toastSuccess:
			s = styleToastSuccess
		case toastError:
			s = styleToastError
		default:
			s = styleToastInfo
		}
		lines = append(lines, s.Render(t.text))
	}
	return lipgloss.NewStyle().Margin(0, 1).Render(strings.Join(lines, "\n"))
}

// ─── Async helpers ───────────────────────────────────────────────────────────

func (a *App) loadGitStatus() tea.Cmd {
	return func() tea.Msg {
		// Being outside a git repository is normal (e.g. ~/Documents) and
		// must never surface as a red error. We only report a status when we
		// are actually inside a repo; otherwise we quietly mark it as such.
		st, err := a.st.Git.Status(context.Background())
		if err != nil {
			return gitStatusMsg{repo: false}
		}
		return gitStatusMsg{status: st, repo: true}
	}
}

func (a *App) loadModels() tea.Cmd {
	return func() tea.Msg {
		models, err := a.st.Client.ListModels(context.Background())
		return modelsLoadedMsg{models: models, err: err}
	}
}

func (a *App) loadSessions() tea.Cmd {
	return func() tea.Msg {
		sessions, err := a.st.Sessions.List(context.Background(), a.st.Project, 100)
		return sessionsLoadedMsg{sessions: sessions, err: err}
	}
}

// errorMsg carries an error from an async operation.
type errorMsg struct{ err error }

// handleLoginResult processes the async login outcome.
func (a *App) handleLoginResult(msg loginResultMsg) (tea.Model, tea.Cmd) {
	a.login = nil
	a.overlay = overlayNone
	if msg.err != nil {
		a.pushToast(msg.err.Error(), toastError)
		return a, nil
	}
	a.st.Authenticated = true
	a.pushToast("Authenticated. Welcome back!", toastSuccess)
	return a, nil
}

// handleModelsLoaded auto-selects an available model when the configured
// default isn't usable on this workspace, so chat works out of the box
// (e.g. no provider key configured for the default model).
func (a *App) handleModelsLoaded(msg modelsLoadedMsg) (tea.Model, tea.Cmd) {
	if msg.err != nil {
		if msg.err != cloud.ErrInvalidKey {
			a.pushToast("models: "+msg.err.Error(), toastError)
		}
		return a, nil
	}
	if len(msg.models) == 0 {
		return a, nil
	}

	var available []string
	for _, m := range msg.models {
		if m.Available {
			available = append(available, m.ID)
		}
	}
	if len(available) == 0 {
		a.pushToast("No model is available on this workspace yet — add provider keys under Settings.", toastError)
		return a, nil
	}

	for _, id := range available {
		if id == a.st.Model {
			return a, nil // configured model already usable
		}
	}

	// Auto-switch to the first available model so the user can chat immediately.
	next := available[0]
	a.st.Model = next
	a.st.Cfg.Model = next
	a.st.CmdCtx.Model = next
	a.st.Provider = ""
	a.st.Router.SetOverride("model", next)
	if a.session != nil {
		a.session.Model = next
		_ = a.st.Sessions.Update(context.Background(), a.session)
	}
	a.pushToast(fmt.Sprintf("Model → %s (auto-selected)", next), toastSuccess)
	return a, nil
}

// handlePendingSend sends the message typed on the home screen once chat is up.
func (a *App) handlePendingSend() (tea.Model, tea.Cmd) {
	if a.pendingSend == "" {
		return a, nil
	}
	text := a.pendingSend
	a.pendingSend = ""
	return a.sendMessage(text)
}

// closeOverlay closes the current overlay.
func (a *App) closeOverlay() {
	a.overlay = overlayNone
	a.slash = nil
	a.search = nil
	a.sessions = nil
	a.models = nil
	a.activity = nil
	a.help = nil
	a.login = nil
}

// updateOverlay routes messages to the active overlay.
func (a *App) updateOverlay(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch a.overlay {
	case overlaySlash:
		return a.slash.Update(msg)
	case overlaySearch:
		return a.search.Update(msg)
	case overlaySessions:
		return a.sessions.Update(msg)
	case overlayModels:
		return a.models.Update(msg)
	case overlayActivity:
		return a.activity.Update(msg)
	case overlayHelp:
		return a.help.Update(msg)
	case overlayLogin:
		return a.login.Update(msg)
	}
	return a, nil
}

// performTuiLogin validates a platform key and stores it in the keyring.
func performTuiLogin(key string) error {
	key = strings.TrimSpace(key)
	if key == "" {
		return fmt.Errorf("empty key")
	}
	client := cloud.NewClient(cloud.DefaultBaseURL, key)
	if err := client.Validate(context.Background()); err != nil {
		if err == cloud.ErrInvalidKey {
			return fmt.Errorf("that platform key was rejected")
		}
		return fmt.Errorf("could not reach LayerFlow: %w", err)
	}
	if err := auth.SetAPIKey(key); err != nil {
		return fmt.Errorf("store key: %w", err)
	}
	return nil
}

// Run launches the full-screen TUI. It returns when the program exits.
// On first launch the user goes straight to the clean home screen — no
// promotional splash or congratulations wall.
func Run(version string) error {
	st, err := NewState(version)
	if err != nil {
		return fmt.Errorf("init tui state: %w", err)
	}
	defer st.Close()

	app := NewApp(st)

	prog := tea.NewProgram(app, tea.WithAltScreen(), tea.WithMouseCellMotion())
	app.prog = prog

	// A panic anywhere in Update or View kills the whole program, leaving the
	// terminal in alt-screen with no way back except killing the process from
	// another window. That is the single worst failure mode a TUI has, and it
	// usually comes from a layout edge case on an unusual terminal size.
	//
	// Recover here so the UI unwinds cleanly and returns an actionable error
	// instead of a garbled screen.
	defer func() {
		if r := recover(); r != nil {
			// Leave alt-screen before anything is printed to stdout, or the
			// message is swallowed by the alternate buffer.
			fmt.Fprintf(os.Stderr, "\nlf: internal error: %v\n", r)
			fmt.Fprintln(os.Stderr, "If this keeps happening, please report it with the model and terminal size above.")
			prog.Quit()
		}
	}()

	_, err = prog.Run()
	return err
}
