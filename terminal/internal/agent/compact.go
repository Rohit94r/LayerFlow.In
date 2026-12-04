package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/layerflow/terminal/internal/cloud"
)

// DefaultContextWindow is assumed when the model's context window is unknown.
const DefaultContextWindow = 128000

// CompactThreshold is the share of the context window at which a session is
// compacted automatically before the next run.
const CompactThreshold = 0.70

// SummaryPreamble introduces a compaction summary when it is sent to the
// model in place of the messages it replaced.
const SummaryPreamble = "Summary of the earlier part of this session (older messages were compacted to save context; continue from here):\n\n"

// Headings of the sections Summarize appends itself, so the original goal and
// the files touched survive any number of compactions verbatim.
const (
	originalRequestHeading = "## Original request (verbatim)"
	filesTouchedHeading    = "## Files touched by tools"
)

// compactSystemPrompt asks for the structured summary.
const compactSystemPrompt = `You compact the transcript of a coding-agent session so the agent can continue with far less context.
Write a faithful, specific summary in Markdown with exactly these sections:

## Goal
What the user wants overall, in their terms (keep any acceptance criteria).
## Decisions
Choices made and why (approaches taken or rejected, agreed APIs, names, versions).
## Constraints
Rules the user or the project set (style, files not to touch, tools not to use, limits).
## Files touched
Every file path read, created or changed, each with one line on what happened to it. Use exact paths.
## Current state
What has been done and verified so far, including test results and errors still open.
## Open questions
Anything unresolved or waiting on the user.
## Next steps
The concrete next actions, in order.

Rules: keep exact paths, identifiers, commands and error messages; never invent work that did not happen; if an earlier summary is part of the transcript, carry its content forward. Output only the summary.`

// maxTranscriptChars bounds what is sent to the summarizer; the middle of a
// longer transcript is cut (the start has the goal, the end the state).
const maxTranscriptChars = 300_000

// EstimateTokens approximates the prompt size of msgs (about 4 characters
// per token, plus a small per-message overhead). No tokenizer is involved.
func EstimateTokens(msgs []cloud.Message) int {
	chars := 0
	for _, m := range msgs {
		chars += len(m.Content) + 16
		for _, tc := range m.ToolCalls {
			chars += len(tc.Function.Name) + len(tc.Function.Arguments) + 16
		}
	}
	return chars / 4
}

// NeedsCompaction reports whether msgs fill more than CompactThreshold of a
// context window of contextWindow tokens (0: DefaultContextWindow).
func NeedsCompaction(msgs []cloud.Message, contextWindow int) bool {
	if contextWindow <= 0 {
		contextWindow = DefaultContextWindow
	}
	return float64(EstimateTokens(msgs)) > CompactThreshold*float64(contextWindow)
}

// ErrNothingToCompact is returned for an empty history.
var ErrNothingToCompact = errors.New("nothing to compact yet")

// Compactor summarizes a session's history with the agent's own model client.
type Compactor struct {
	Client    Chatter
	Model     string
	ProjectID string
	JobID     string
}

// Summarize asks the model for a structured summary of history (model
// messages without the system prompt). The original request and the paths
// of every file the tools touched are appended verbatim, so they are kept
// even if the model leaves them out.
func (c *Compactor) Summarize(ctx context.Context, history []cloud.Message) (string, error) {
	if len(history) == 0 {
		return "", ErrNothingToCompact
	}
	resp, err := c.Client.ChatStreamFull(ctx, cloud.ChatOptions{
		Model: c.Model,
		Messages: []cloud.Message{
			{Role: "system", Content: compactSystemPrompt},
			{Role: "user", Content: "Transcript to summarize:\n\n" + Transcript(history)},
		},
		ProjectID: c.ProjectID,
		JobID:     c.JobID,
	}, cloud.StreamHandlers{})
	if err != nil {
		return "", fmt.Errorf("summarize: %w", err)
	}
	var text string
	if len(resp.Choices) > 0 {
		text = strings.TrimSpace(resp.Choices[0].Message.Content)
	}
	if text == "" {
		return "", errors.New("summarize: the model returned an empty summary")
	}

	var b strings.Builder
	b.WriteString(stripKeptSections(text))
	if goal := OriginalRequest(history); goal != "" {
		b.WriteString("\n\n" + originalRequestHeading + "\n" + goal)
	}
	if files := FilesTouched(history); len(files) > 0 {
		b.WriteString("\n\n" + filesTouchedHeading + "\n")
		for _, f := range files {
			b.WriteString("- " + f + "\n")
		}
	}
	return strings.TrimRight(b.String(), "\n") + "\n", nil
}

// stripKeptSections removes copies of the verbatim sections the model may
// have echoed from an earlier summary; Summarize re-appends them.
func stripKeptSections(s string) string {
	for _, h := range []string{originalRequestHeading, filesTouchedHeading} {
		if i := strings.Index(s, h); i >= 0 {
			rest := s[i+len(h):]
			end := strings.Index(rest, "\n## ")
			if end < 0 {
				s = strings.TrimRight(s[:i], "\n")
			} else {
				s = s[:i] + strings.TrimLeft(rest[end+1:], "\n")
			}
		}
	}
	return strings.TrimSpace(s)
}

// section returns the body of a "## heading" section of an earlier summary.
func section(summary, heading string) string {
	i := strings.Index(summary, heading)
	if i < 0 {
		return ""
	}
	rest := summary[i+len(heading):]
	if end := strings.Index(rest, "\n## "); end >= 0 {
		rest = rest[:end]
	}
	return strings.TrimSpace(rest)
}

// OriginalRequest is the session's first user request: carried over from an
// earlier summary when history starts with one, else the first user message.
func OriginalRequest(history []cloud.Message) string {
	for _, m := range history {
		if m.Role != "user" {
			continue
		}
		if strings.HasPrefix(m.Content, SummaryPreamble) {
			if goal := section(m.Content, originalRequestHeading); goal != "" {
				return goal
			}
			continue
		}
		goal := strings.TrimSpace(m.Content)
		if r := []rune(goal); len(r) > 4000 {
			goal = string(r[:4000]) + " …"
		}
		return goal
	}
	return ""
}

// FilesTouched lists, sorted, every path a tool call named (path or file
// arguments) plus the files listed by an earlier summary.
func FilesTouched(history []cloud.Message) []string {
	seen := map[string]bool{}
	for _, m := range history {
		if m.Role == "user" && strings.HasPrefix(m.Content, SummaryPreamble) {
			for _, line := range strings.Split(section(m.Content, filesTouchedHeading), "\n") {
				if p := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "- ")); p != "" {
					seen[p] = true
				}
			}
		}
		for _, tc := range m.ToolCalls {
			var args map[string]any
			if json.Unmarshal([]byte(tc.Function.Arguments), &args) != nil {
				continue
			}
			for _, k := range []string{"path", "file"} {
				if p, ok := args[k].(string); ok && strings.TrimSpace(p) != "" && strings.TrimSpace(p) != "." {
					seen[strings.TrimSpace(p)] = true
				}
			}
		}
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// Transcript renders history as plain text for the summarizer.
func Transcript(history []cloud.Message) string {
	var b strings.Builder
	for _, m := range history {
		switch m.Role {
		case "user":
			b.WriteString("USER: " + m.Content + "\n\n")
		case "assistant":
			if m.Content != "" {
				b.WriteString("ASSISTANT: " + m.Content + "\n\n")
			}
			for _, tc := range m.ToolCalls {
				fmt.Fprintf(&b, "ASSISTANT called %s %s\n\n", tc.Function.Name, clip(tc.Function.Arguments, 1500))
			}
		case "tool":
			b.WriteString("TOOL RESULT: " + clip(m.Content, 2000) + "\n\n")
		}
	}
	s := b.String()
	if len(s) > maxTranscriptChars {
		half := maxTranscriptChars / 2
		s = s[:half] + "\n\n[… middle of the transcript omitted …]\n\n" + s[len(s)-half:]
	}
	return s
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + fmt.Sprintf(" …[%d more bytes]", len(s)-n)
}
