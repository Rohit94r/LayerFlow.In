//go:build !windows

package tools

import "os/exec"

// setRawCmdLine is only meaningful for cmd.exe on Windows.
func setRawCmdLine(*exec.Cmd, string) {}
