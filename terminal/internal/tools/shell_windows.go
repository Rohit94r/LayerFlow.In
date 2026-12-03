//go:build windows

package tools

import (
	"os/exec"
	"syscall"
)

// setRawCmdLine hands cmd.exe its command line verbatim. cmd.exe does not
// parse argv quoting, so Go's default escaping would mangle quotes.
func setRawCmdLine(cmd *exec.Cmd, line string) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CmdLine = line
}
