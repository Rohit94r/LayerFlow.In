package agent

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/layerflow/terminal/internal/cloud"
)

func call(id, name, args string) cloud.ToolCall {
	tc := cloud.ToolCall{ID: id, Type: "function"}
	tc.Function.Name = name
	tc.Function.Arguments = args
	return tc
}

func compactor(t *testing.T, summary string) (*Compactor, *fakeGateway) {
	t.Helper()
	gw := &fakeGateway{t: t, turns: []func(http.ResponseWriter){
		func(w http.ResponseWriter) { sse(w, textChunk(summary)) },
	}}
	srv := httptest.NewServer(gw)
	t.Cleanup(srv.Close)
	return &Compactor{Client: cloud.NewClient(srv.URL, "k"), Model: "m"}, gw
}

// The summary asks for the structured sections, sends no tools, and always
// keeps the original goal and every file path the tools touched — even when
// the model's summary leaves them out.
func TestSummarizeKeepsGoalAndFilePaths(t *testing.T) {
	c, gw := compactor(t, "## Goal\nA health endpoint.\n## Next steps\nRun the tests.")
	history := []cloud.Message{
		{Role: "user", Content: "Add a /health endpoint to the server and cover it with a test"},
		{Role: "assistant", ToolCalls: []cloud.ToolCall{call("c1", "read_file", `{"path":"cmd/server.go"}`)}},
		{Role: "tool", ToolCallID: "c1", Content: "package main"},
		{Role: "assistant", ToolCalls: []cloud.ToolCall{call("c2", "write_file", `{"path":"cmd/health_test.go","content":"x"}`)}},
		{Role: "tool", ToolCallID: "c2", Content: "wrote cmd/health_test.go"},
		{Role: "assistant", Content: "Added the endpoint."},
	}
	sum, err := c.Summarize(context.Background(), history)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"## Goal\nA health endpoint.",
		"## Original request (verbatim)\nAdd a /health endpoint to the server and cover it with a test",
		"- cmd/health_test.go",
		"- cmd/server.go",
	} {
		if !strings.Contains(sum, want) {
			t.Errorf("summary missing %q:\n%s", want, sum)
		}
	}

	req := gw.requests[0]
	if _, ok := req["tools"]; ok {
		t.Error("the compaction request offered tools")
	}
	msgs := req["messages"].([]any)
	sys := msgs[0].(map[string]any)["content"].(string)
	for _, section := range []string{"## Goal", "## Decisions", "## Constraints", "## Files touched", "## Open questions", "## Next steps"} {
		if !strings.Contains(sys, section) {
			t.Errorf("compaction prompt does not ask for %s", section)
		}
	}
	if tr := msgs[1].(map[string]any)["content"].(string); !strings.Contains(tr, "cmd/server.go") || !strings.Contains(tr, "USER: Add a /health") {
		t.Errorf("transcript = %q", tr)
	}

	if _, err := c.Summarize(context.Background(), nil); err != ErrNothingToCompact {
		t.Errorf("empty history err = %v", err)
	}
}

// A second compaction carries the first one's original request and files
// forward, merges new files, and does not duplicate the kept sections when
// the model echoes them.
func TestSummarizeCarriesEarlierSummaryForward(t *testing.T) {
	earlier := SummaryPreamble + "## Goal\nold\n\n" + originalRequestHeading + "\nMigrate the db to Postgres\n\n" + filesTouchedHeading + "\n- db/schema.sql\n"
	c, _ := compactor(t, "## Goal\nPostgres.\n\n"+originalRequestHeading+"\nsomething else\n\n## Next steps\nmore")
	history := []cloud.Message{
		{Role: "user", Content: earlier},
		{Role: "user", Content: "now the queries"},
		{Role: "assistant", ToolCalls: []cloud.ToolCall{call("c1", "edit_file", `{"path":"db/queries.go","edits":[]}`)}},
		{Role: "tool", ToolCallID: "c1", Content: "edited"},
	}
	sum, err := c.Summarize(context.Background(), history)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(sum, originalRequestHeading+"\nMigrate the db to Postgres") {
		t.Errorf("original request not carried forward:\n%s", sum)
	}
	if strings.Count(sum, originalRequestHeading) != 1 || strings.Contains(sum, "something else") {
		t.Errorf("echoed section kept:\n%s", sum)
	}
	if !strings.Contains(sum, "- db/schema.sql") || !strings.Contains(sum, "- db/queries.go") {
		t.Errorf("files not merged:\n%s", sum)
	}
	if !strings.Contains(sum, "## Next steps\nmore") {
		t.Errorf("model sections after the echoed one were lost:\n%s", sum)
	}
}

func TestNeedsCompactionAtThreshold(t *testing.T) {
	msg := func(n int) []cloud.Message { return []cloud.Message{{Role: "user", Content: strings.Repeat("x", n)}} }
	// Window 1000 tokens → threshold 700 tokens ≈ 2800 characters.
	if NeedsCompaction(msg(2000), 1000) {
		t.Error("compacted below the threshold")
	}
	if !NeedsCompaction(msg(3200), 1000) {
		t.Error("did not compact above the threshold")
	}
	if NeedsCompaction(msg(3200), 0) {
		t.Error("default window should be large")
	}
	if got := EstimateTokens(msg(400)); got < 100 || got > 110 {
		t.Errorf("EstimateTokens = %d, want about 100", got)
	}
}
