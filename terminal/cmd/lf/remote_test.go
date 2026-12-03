package main

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"github.com/layerflow/terminal/internal/remote"
)

func TestTerminalConfirmOnlyYesRuns(t *testing.T) {
	var out bytes.Buffer
	confirm := terminalConfirm(strings.NewReader("y\n\nno\nYES\n"), &out)
	cmd := &remote.Command{Command: "rm -rf build", Cwd: "/work"}
	want := []bool{true, false, false, true, false} // the last read hits EOF
	for i, w := range want {
		if got := confirm(context.Background(), cmd); got != w {
			t.Errorf("answer %d = %v, want %v", i, got, w)
		}
	}
	if !strings.Contains(out.String(), "$ rm -rf build") || !strings.Contains(out.String(), "in /work") {
		t.Errorf("prompt = %q", out.String())
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	blocked := terminalConfirm(strings.NewReader(""), &out)
	if blocked(ctx, cmd) {
		t.Error("a cancelled prompt approved the command")
	}
}
