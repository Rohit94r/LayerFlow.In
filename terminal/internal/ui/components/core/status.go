package core

import (
	"fmt"
	"strings"
	"time"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/ansi"
	"github.com/layerflow/terminal/internal/ui/components/chat"
	"github.com/layerflow/terminal/internal/ui/config"
	"github.com/layerflow/terminal/internal/ui/models"
	"github.com/layerflow/terminal/internal/ui/pubsub"
	"github.com/layerflow/terminal/internal/ui/session"
	"github.com/layerflow/terminal/internal/ui/styles"
	"github.com/layerflow/terminal/internal/ui/theme"
	"github.com/layerflow/terminal/internal/ui/util"
)

type StatusCmp interface {
	tea.Model
}

// statusCmp is the bottom bar: help hint, session tokens and spend, status
// messages, the linked project and the model.
type statusCmp struct {
	info       util.InfoMsg
	width      int
	messageTTL time.Duration
	session    session.Session
}

// clearMessageCmd is a command that clears status messages after a timeout
func (m statusCmp) clearMessageCmd(ttl time.Duration) tea.Cmd {
	return tea.Tick(ttl, func(time.Time) tea.Msg {
		return util.ClearStatusMsg{}
	})
}

func (m statusCmp) Init() tea.Cmd {
	return nil
}

func (m statusCmp) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width = msg.Width
		return m, nil
	case chat.SessionSelectedMsg:
		m.session = msg
	case chat.SessionClearedMsg:
		m.session = session.Session{}
	case pubsub.Event[session.Session]:
		if msg.Type == pubsub.UpdatedEvent {
			if m.session.ID == msg.Payload.ID {
				m.session = msg.Payload
			}
		}
	case util.InfoMsg:
		m.info = msg
		ttl := msg.TTL
		if ttl == 0 {
			ttl = m.messageTTL
		}
		return m, m.clearMessageCmd(ttl)
	case util.ClearStatusMsg:
		m.info = util.InfoMsg{}
	}
	return m, nil
}

// getHelpWidget returns the help widget with current theme colors
func getHelpWidget() string {
	t := theme.CurrentTheme()
	return styles.Padded().
		Background(t.TextMuted()).
		Foreground(t.BackgroundDarker()).
		Bold(true).
		Render("ctrl+? help")
}

func formatTokensAndCost(tokens, contextWindow int64, cost float64) string {
	// Format tokens in human-readable format (e.g., 110K, 1.2M)
	var formattedTokens string
	switch {
	case tokens >= 1_000_000:
		formattedTokens = fmt.Sprintf("%.1fM", float64(tokens)/1_000_000)
	case tokens >= 1_000:
		formattedTokens = fmt.Sprintf("%.1fK", float64(tokens)/1_000)
	default:
		formattedTokens = fmt.Sprintf("%d", tokens)
	}
	formattedTokens = strings.Replace(formattedTokens, ".0K", "K", 1)
	formattedTokens = strings.Replace(formattedTokens, ".0M", "M", 1)

	if contextWindow > 0 {
		if percentage := float64(tokens) / float64(contextWindow) * 100; percentage > 80 {
			formattedTokens = fmt.Sprintf("%s(%d%%)", styles.WarningIcon, int(percentage))
		}
	}

	// Small sessions cost fractions of a cent; show enough digits to see it.
	formattedCost := fmt.Sprintf("$%.2f", cost)
	if cost > 0 && cost < 0.01 {
		formattedCost = fmt.Sprintf("$%.4f", cost)
	}
	return fmt.Sprintf("Tokens: %s · Spend: %s", formattedTokens, formattedCost)
}

func (m statusCmp) View() string {
	t := theme.CurrentTheme()
	help := getHelpWidget() + modeWidget()
	status := help

	modelID := config.Get().Agents[config.AgentCoder].Model
	model := models.SupportedModels[modelID]

	tokenInfo := ""
	if m.session.ID != "" {
		totalTokens := m.session.PromptTokens + m.session.CompletionTokens
		tokens := formatTokensAndCost(totalTokens, model.ContextWindow, m.session.Cost)
		tokensStyle := styles.Padded().
			Background(t.Text()).
			Foreground(t.BackgroundSecondary())
		if model.ContextWindow > 0 && float64(totalTokens)/float64(model.ContextWindow) > 0.8 {
			tokensStyle = tokensStyle.Background(t.Warning())
		}
		tokenInfo = tokensStyle.Render(tokens)
	}

	project := m.project()
	modelWidget := m.model()
	// A narrow terminal drops the least important widgets first, so the bar
	// stays one line exactly as wide as the window.
	fixed := func() int {
		return lipgloss.Width(help) + lipgloss.Width(tokenInfo) + lipgloss.Width(project) + lipgloss.Width(modelWidget)
	}
	if fixed() > m.width {
		tokenInfo = ""
	}
	if fixed() > m.width {
		project = ""
	}
	status += tokenInfo
	available := max(0, m.width-fixed())

	if m.info.Msg != "" && available > 2 {
		infoStyle := styles.Padded().
			Foreground(t.Background()).
			Width(available)
		switch m.info.Type {
		case util.InfoTypeInfo:
			infoStyle = infoStyle.Background(t.Info())
		case util.InfoTypeWarn:
			infoStyle = infoStyle.Background(t.Warning())
		case util.InfoTypeError:
			infoStyle = infoStyle.Background(t.Error())
		}
		// Keep the bar on one line: never let a long message wrap.
		msg := ansi.Truncate(strings.ReplaceAll(m.info.Msg, "\n", " "), max(0, available-2), "...")
		status += infoStyle.Render(msg)
	} else if available > 0 {
		status += lipgloss.NewStyle().
			Background(t.BackgroundSecondary()).
			Width(available).
			Render("")
	}

	status += project
	status += modelWidget
	return ansi.Truncate(status, max(m.width, 0), "")
}

// modeWidget shows the agent mode: PLAN (read-only) stands out, BUILD is
// the quiet default.
func modeWidget() string {
	t := theme.CurrentTheme()
	if config.Get().Mode == "plan" {
		return styles.Padded().
			Background(t.Warning()).
			Foreground(t.Background()).
			Bold(true).
			Render("PLAN · read-only")
	}
	return styles.Padded().
		Background(t.BackgroundDarker()).
		Foreground(t.Text()).
		Render("BUILD")
}

// project shows the linked LayerFlow project, or how to link one.
func (m statusCmp) project() string {
	t := theme.CurrentTheme()
	name := config.Get().ProjectName
	if name == "" {
		return styles.Padded().
			Background(t.BackgroundDarker()).
			Foreground(t.TextMuted()).
			Render("no project · lf link")
	}
	return styles.Padded().
		Background(t.BackgroundDarker()).
		Foreground(t.Text()).
		Render("◆ " + ansi.Truncate(name, 24, "…"))
}

func (m statusCmp) model() string {
	t := theme.CurrentTheme()

	coder, ok := config.Get().Agents[config.AgentCoder]
	if !ok {
		return "Unknown"
	}
	name := models.SupportedModels[coder.Model].Name
	if name == "" {
		name = string(coder.Model)
	}
	return styles.Padded().
		Background(t.Secondary()).
		Foreground(t.Background()).
		Render(name)
}

func NewStatusCmp() StatusCmp {
	return &statusCmp{messageTTL: 10 * time.Second}
}
