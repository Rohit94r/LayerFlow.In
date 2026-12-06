package chat

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/ansi"
	"github.com/layerflow/terminal/internal/ui/diff"
	"github.com/layerflow/terminal/internal/ui/message"
	"github.com/layerflow/terminal/internal/ui/models"
	"github.com/layerflow/terminal/internal/ui/styles"
	"github.com/layerflow/terminal/internal/ui/theme"
)

type uiMessageType int

const (
	userMessageType uiMessageType = iota
	assistantMessageType
	toolMessageType

	maxResultHeight = 10
	maxDiffHeight   = 20
)

type uiMessage struct {
	ID          string
	messageType uiMessageType
	position    int
	height      int
	content     string
}

func toMarkdown(content string, focused bool, width int) string {
	r := styles.GetMarkdownRenderer(width)
	rendered, _ := r.Render(content)
	return rendered
}

func renderMessage(msg string, isUser bool, isFocused bool, width int, info ...string) string {
	t := theme.CurrentTheme()

	style := styles.BaseStyle().
		Width(width - 1).
		BorderLeft(true).
		Foreground(t.TextMuted()).
		BorderForeground(t.Primary()).
		BorderStyle(lipgloss.ThickBorder())

	if isUser {
		style = style.BorderForeground(t.Secondary())
	}

	// Apply markdown formatting and handle background color
	parts := []string{
		styles.ForceReplaceBackgroundWithLipgloss(toMarkdown(msg, isFocused, width), t.Background()),
	}

	// Remove newline at the end
	parts[0] = strings.TrimSuffix(parts[0], "\n")
	if len(info) > 0 {
		parts = append(parts, info...)
	}

	rendered := style.Render(
		lipgloss.JoinVertical(
			lipgloss.Left,
			parts...,
		),
	)

	return rendered
}

func renderUserMessage(msg message.Message, isFocused bool, width int, position int) uiMessage {
	var styledAttachments []string
	t := theme.CurrentTheme()
	attachmentStyles := styles.BaseStyle().
		MarginLeft(1).
		Background(t.TextMuted()).
		Foreground(t.Text())
	for _, attachment := range msg.BinaryContent() {
		file := filepath.Base(attachment.Path)
		var filename string
		if len(file) > 10 {
			filename = fmt.Sprintf(" %s %s...", styles.DocumentIcon, file[0:7])
		} else {
			filename = fmt.Sprintf(" %s %s", styles.DocumentIcon, file)
		}
		styledAttachments = append(styledAttachments, attachmentStyles.Render(filename))
	}
	content := ""
	if len(styledAttachments) > 0 {
		attachmentContent := styles.BaseStyle().Width(width).Render(lipgloss.JoinHorizontal(lipgloss.Left, styledAttachments...))
		content = renderMessage(msg.Content().String(), true, isFocused, width, attachmentContent)
	} else {
		content = renderMessage(msg.Content().String(), true, isFocused, width)
	}
	userMsg := uiMessage{
		ID:          msg.ID,
		messageType: userMessageType,
		position:    position,
		height:      lipgloss.Height(content),
		content:     content,
	}
	return userMsg
}

// Returns multiple uiMessages because of the tool calls
func renderAssistantMessage(
	msg message.Message,
	msgIndex int,
	allMessages []message.Message, // we need this to get tool results and the user message
	messagesService message.Service, // We need this to get the task tool messages
	focusedUIMessageId string,
	isSummary bool,
	width int,
	position int,
) []uiMessage {
	messages := []uiMessage{}
	content := msg.Content().String()
	thinking := msg.IsThinking()
	thinkingContent := msg.ReasoningContent().Thinking
	finished := msg.IsFinished()
	finishData := msg.FinishPart()
	info := []string{}

	t := theme.CurrentTheme()
	baseStyle := styles.BaseStyle()

	// Add finish info if available
	if finished {
		switch finishData.Reason {
		case message.FinishReasonEndTurn:
			took := formatTimestampDiff(msg.CreatedAt, finishData.Time)
			info = append(info, baseStyle.
				Width(width-1).
				Foreground(t.TextMuted()).
				Render(fmt.Sprintf(" %s (%s)", models.SupportedModels[msg.Model].Name, took)),
			)
		case message.FinishReasonCanceled:
			info = append(info, baseStyle.
				Width(width-1).
				Foreground(t.TextMuted()).
				Render(fmt.Sprintf(" %s (%s)", models.SupportedModels[msg.Model].Name, "canceled")),
			)
		case message.FinishReasonError:
			info = append(info, baseStyle.
				Width(width-1).
				Foreground(t.TextMuted()).
				Render(fmt.Sprintf(" %s (%s)", models.SupportedModels[msg.Model].Name, "error")),
			)
		case message.FinishReasonPermissionDenied:
			info = append(info, baseStyle.
				Width(width-1).
				Foreground(t.TextMuted()).
				Render(fmt.Sprintf(" %s (%s)", models.SupportedModels[msg.Model].Name, "permission denied")),
			)
		}
	}
	if content != "" || (finished && finishData.Reason == message.FinishReasonEndTurn) {
		if content == "" {
			content = "*Finished without output*"
		}
		if isSummary {
			info = append(info, baseStyle.Width(width-1).Foreground(t.TextMuted()).Render(" (summary)"))
		}

		content = renderMessage(content, false, true, width, info...)
		messages = append(messages, uiMessage{
			ID:          msg.ID,
			messageType: assistantMessageType,
			position:    position,
			height:      lipgloss.Height(content),
			content:     content,
		})
		position += messages[0].height
		position++ // for the space
	} else if thinking && thinkingContent != "" {
		// Render the thinking content
		content = renderMessage(thinkingContent, false, msg.ID == focusedUIMessageId, width)
	}

	if errs := msg.Errors(); len(errs) > 0 {
		errorContent := renderErrorMessage(errs, width)
		messages = append(messages, uiMessage{
			ID:          msg.ID,
			messageType: assistantMessageType,
			position:    position,
			height:      lipgloss.Height(errorContent),
			content:     errorContent,
		})
		position += messages[len(messages)-1].height
		position++
	}

	for _, toolCall := range msg.ToolCalls() {
		toolCallContent := renderToolMessage(toolCall, messagesAfter(allMessages, msgIndex), width, position)
		messages = append(messages, toolCallContent)
		position += toolCallContent.height
		position++ // for the space
	}
	return messages
}

// renderErrorMessage renders a friendly, actionable error block for assistant
// messages that failed to produce a response.
func renderErrorMessage(errs []message.ErrorPart, width int) string {
	t := theme.CurrentTheme()
	first := errs[0]

	blockStyle := styles.BaseStyle().
		Width(max(0, width-1)).
		Padding(1, 2).
		Border(lipgloss.ThickBorder(), false, false, false, true).
		BorderLeftForeground(t.Error())

	lines := []string{
		lipgloss.NewStyle().Bold(true).Foreground(t.Error()).Render("Unable to generate a response"),
	}
	if first.Message != "" {
		lines = append(lines, lipgloss.NewStyle().Foreground(t.Text()).Render(first.Message))
	}
	if first.RawError != "" && first.RawError != first.Message {
		lines = append(lines, lipgloss.NewStyle().Foreground(t.TextMuted()).Render("Details: "+truncateErrorLine(first.RawError)))
	}

	return blockStyle.Render(lipgloss.JoinVertical(lipgloss.Left, lines...))
}

// truncateErrorLine condenses multi-line/very long raw errors to a single
// display line so the error block never overflows its width.
func truncateErrorLine(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\n", " · "))
	const maxLen = 160
	if len(s) > maxLen {
		return s[:maxLen] + "..."
	}
	return s
}

// messagesAfter is the conversation after the message at index i: where the
// results of that message's tool calls are. Searching the whole conversation
// would show an older turn's result whenever a provider reuses tool-call ids
// across turns (some number them per turn, e.g. "functions.write_file:0").
func messagesAfter(all []message.Message, i int) []message.Message {
	if i < 0 || i+1 > len(all) {
		return nil
	}
	return all[i+1:]
}

// findToolResponse returns the first result for toolCallID in futureMessages,
// the messages after the call's own assistant message.
func findToolResponse(toolCallID string, futureMessages []message.Message) *message.ToolResult {
	for _, msg := range futureMessages {
		for _, result := range msg.ToolResults() {
			if result.ToolCallID == toolCallID {
				return &result
			}
		}
	}
	return nil
}

// toolMeta is what the backend stores in ToolResult.Metadata.
type toolMeta struct {
	Diff   string `json:"diff"`
	Path   string `json:"path"`
	Denied bool   `json:"denied"`
}

func parseToolMeta(s string) toolMeta {
	var m toolMeta
	_ = json.Unmarshal([]byte(s), &m)
	return m
}

func toolName(name string) string {
	switch name {
	case "read_file":
		return "Read"
	case "list_dir":
		return "List"
	case "search_files":
		return "Find"
	case "grep":
		return "Grep"
	case "write_file":
		return "Write"
	case "edit_file":
		return "Edit"
	case "run_command":
		return "Run"
	case "git_status":
		return "Git status"
	case "git_pull":
		return "Git pull"
	case "git_push":
		return "Git push"
	}
	return name
}

func getToolAction(name string) string {
	switch name {
	case "read_file":
		return "Reading file..."
	case "list_dir":
		return "Listing directory..."
	case "search_files":
		return "Finding files..."
	case "grep":
		return "Searching content..."
	case "write_file":
		return "Preparing write..."
	case "edit_file":
		return "Preparing edit..."
	case "run_command":
		return "Preparing command..."
	}
	return "Working..."
}

// renders params, params[0] (params[1]=params[2] ....)
func renderParams(paramsWidth int, params ...string) string {
	if len(params) == 0 {
		return ""
	}
	// Rune- and width-safe: a long path or command never splits a character.
	mainParam := ansi.Truncate(params[0], max(0, paramsWidth), "...")

	if len(params) == 1 {
		return mainParam
	}
	otherParams := params[1:]
	// create pairs of key/value
	// if odd number of params, the last one is a key without value
	if len(otherParams)%2 != 0 {
		otherParams = append(otherParams, "")
	}
	parts := make([]string, 0, len(otherParams)/2)
	for i := 0; i < len(otherParams); i += 2 {
		key := otherParams[i]
		value := otherParams[i+1]
		if value == "" {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s=%s", key, value))
	}

	partsRendered := strings.Join(parts, ", ")
	remainingWidth := paramsWidth - lipgloss.Width(partsRendered) - 5 // for the space
	if remainingWidth < 30 {
		// No space for the params, just show the main
		return mainParam
	}

	if len(parts) > 0 {
		mainParam = fmt.Sprintf("%s (%s)", mainParam, strings.Join(parts, ", "))
	}

	return ansi.Truncate(mainParam, paramsWidth, "...")
}

// renderToolParams summarizes a call's arguments: the main one (path,
// command or pattern) first, then key=value extras.
func renderToolParams(paramWidth int, toolCall message.ToolCall) string {
	var args map[string]any
	_ = json.Unmarshal([]byte(toolCall.Input), &args)
	arg := func(k string) string {
		switch v := args[k].(type) {
		case string:
			return strings.ReplaceAll(v, "\n", " ")
		case float64:
			return strconv.FormatFloat(v, 'f', -1, 64)
		case bool:
			if v {
				return "true"
			}
		}
		return ""
	}
	orDot := func(s string) string {
		if s == "" {
			return "."
		}
		return s
	}
	switch toolCall.Name {
	case "read_file", "write_file":
		return renderParams(paramWidth, arg("path"))
	case "list_dir", "git_status":
		return renderParams(paramWidth, orDot(arg("path")))
	case "search_files", "grep":
		return renderParams(paramWidth, arg("pattern"), "path", arg("path"), "include", arg("include"))
	case "edit_file":
		edits, _ := args["edits"].([]any)
		return renderParams(paramWidth, arg("path"), "edits", strconv.Itoa(len(edits)))
	case "run_command":
		return renderParams(paramWidth, arg("command"), "cwd", arg("cwd"))
	case "git_pull":
		return renderParams(paramWidth, orDot(arg("path")), "rebase", arg("rebase"))
	case "git_push":
		remote := arg("remote")
		if remote == "" {
			remote = "origin"
		}
		return renderParams(paramWidth, remote, "branch", arg("branch"), "force", arg("force"))
	}
	return renderParams(paramWidth, strings.ReplaceAll(toolCall.Input, "\n", " "))
}

func truncateHeight(content string, height int) string {
	lines := strings.Split(content, "\n")
	if len(lines) > height {
		return strings.Join(lines[:height], "\n")
	}
	return content
}

// renderToolResponse renders a finished call's result: the applied diff for
// writes, output for commands, a short summary for reads.
func renderToolResponse(toolCall message.ToolCall, response message.ToolResult, width int) string {
	t := theme.CurrentTheme()
	baseStyle := styles.BaseStyle()
	meta := parseToolMeta(response.Metadata)

	if response.IsError {
		color, label := t.Error(), "Error: "
		if meta.Denied {
			color, label = t.Warning(), "Denied: "
		}
		text := label + strings.ReplaceAll(strings.TrimPrefix(response.Content, "error: "), "\n", " ")
		return baseStyle.Width(width).Foreground(color).Render(ansi.Truncate(text, width-1, "..."))
	}
	if meta.Diff != "" {
		formatted, err := diff.FormatDiff(truncateHeight(meta.Diff, maxDiffHeight), diff.WithTotalWidth(width))
		if err == nil {
			return formatted
		}
	}

	resultContent := strings.TrimRight(response.Content, "\n")
	switch toolCall.Name {
	case "read_file":
		n := strings.Count(resultContent, "\n") + 1
		return baseStyle.Width(width).Foreground(t.TextMuted()).Render(fmt.Sprintf("%d lines", n))
	case "run_command":
		if resultContent == "" {
			return baseStyle.Width(width).Foreground(t.TextMuted()).Render("(no output)")
		}
		resultContent = fmt.Sprintf("```\n%s\n```", truncateHeight(resultContent, maxResultHeight))
		return styles.ForceReplaceBackgroundWithLipgloss(
			toMarkdown(resultContent, true, width),
			t.Background(),
		)
	}
	return baseStyle.Width(width).Foreground(t.TextMuted()).Render(truncateHeight(resultContent, maxResultHeight))
}

// toolStatus is the card's status marker: running, done, error or denied.
func toolStatus(toolCall message.ToolCall, response *message.ToolResult) string {
	t := theme.CurrentTheme()
	st := styles.BaseStyle().Bold(true)
	switch {
	case response == nil:
		return st.Foreground(t.Primary()).Render("● ")
	case parseToolMeta(response.Metadata).Denied:
		return st.Foreground(t.Warning()).Render("⊘ ")
	case response.IsError:
		return st.Foreground(t.Error()).Render("✗ ")
	}
	return st.Foreground(t.Success()).Render("✓ ")
}

// renderToolMessage renders one tool call as a card: status, tool name and an
// argument summary, then the result once it arrives.
func renderToolMessage(
	toolCall message.ToolCall,
	allMessages []message.Message,
	width int,
	position int,
) uiMessage {
	t := theme.CurrentTheme()
	baseStyle := styles.BaseStyle()

	style := baseStyle.
		Width(width - 1).
		BorderLeft(true).
		BorderStyle(lipgloss.ThickBorder()).
		PaddingLeft(1).
		BorderForeground(t.TextMuted())

	response := findToolResponse(toolCall.ID, allMessages)
	head := lipgloss.JoinHorizontal(lipgloss.Left,
		toolStatus(toolCall, response),
		baseStyle.Bold(true).Foreground(t.Text()).Render(toolName(toolCall.Name)+" "),
	)
	paramWidth := max(0, width-3-lipgloss.Width(head))

	var detail string
	if !toolCall.Finished {
		detail = getToolAction(toolCall.Name)
	} else {
		detail = renderToolParams(paramWidth, toolCall)
	}
	parts := []string{lipgloss.JoinHorizontal(lipgloss.Left,
		head,
		baseStyle.Width(paramWidth).Foreground(t.TextMuted()).Render(detail),
	)}

	if toolCall.Finished {
		if response != nil {
			parts = append(parts, strings.TrimSuffix(renderToolResponse(toolCall, *response, width-3), "\n"))
		} else {
			parts = append(parts, baseStyle.Italic(true).Width(width-3).Foreground(t.TextMuted()).Render("Running..."))
		}
	}

	content := style.Render(lipgloss.JoinVertical(lipgloss.Left, parts...))
	return uiMessage{
		messageType: toolMessageType,
		position:    position,
		height:      lipgloss.Height(content),
		content:     content,
	}
}

// Helper function to format the time difference between two Unix timestamps
func formatTimestampDiff(start, end int64) string {
	diffSeconds := float64(end-start) / 1000.0 // Convert to seconds
	if diffSeconds < 1 {
		return fmt.Sprintf("%dms", int(diffSeconds*1000))
	}
	if diffSeconds < 60 {
		return fmt.Sprintf("%.1fs", diffSeconds)
	}
	return fmt.Sprintf("%.1fm", diffSeconds/60)
}
