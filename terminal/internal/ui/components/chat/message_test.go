package chat

import (
	"testing"

	"github.com/layerflow/terminal/internal/ui/message"
)

// Some providers number tool calls per turn, so two turns can both carry
// "call_0". Each card must show its own turn's result, not the first one in
// the conversation.
func TestToolResultMatchesItsOwnTurnWhenIDsRepeat(t *testing.T) {
	call := func(id, input string) message.Message {
		return message.Message{Role: message.Assistant, Parts: []message.ContentPart{
			message.ToolCall{ID: id, Name: "write_file", Input: input, Finished: true},
		}}
	}
	result := func(id, content string) message.Message {
		return message.Message{Role: message.Tool, Parts: []message.ContentPart{
			message.ToolResult{ToolCallID: id, Name: "write_file", Content: content},
		}}
	}
	all := []message.Message{
		{Role: message.User},
		call("call_0", `{"path":"denied.txt"}`),
		result("call_0", "denied by the user"),
		{Role: message.User},
		call("call_0", `{"path":"../escape.txt"}`),
		result("call_0", "path is outside the project root"),
	}

	first := findToolResponse("call_0", messagesAfter(all, 1))
	second := findToolResponse("call_0", messagesAfter(all, 4))
	if first == nil || first.Content != "denied by the user" {
		t.Fatalf("first turn: got %+v", first)
	}
	if second == nil || second.Content != "path is outside the project root" {
		t.Fatalf("second turn shows another turn's result: got %+v", second)
	}
	if got := findToolResponse("call_0", messagesAfter(all, len(all)-1)); got != nil {
		t.Fatalf("a call with no later messages has no result yet, got %+v", got)
	}
}
