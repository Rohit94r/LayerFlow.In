package tools

import (
	"context"
	"os/exec"
	"runtime"
)

// shell describes how to run a command string on this machine.
type shell struct {
	Name string   // human name for prompts: "sh", "pwsh", "powershell", "cmd"
	Path string   // executable
	Args []string // arguments placed before the command string
	Raw  bool     // cmd.exe: pass the command line verbatim (no argv quoting)
}

// pickShell chooses the shell for goos. Unix runs sh -c. Windows has no
// POSIX sh by default, so it prefers PowerShell 7 (pwsh), then Windows
// PowerShell, and falls back to cmd.exe.
func pickShell(goos string, lookPath func(string) (string, error)) shell {
	if goos != "windows" {
		return shell{Name: "sh", Path: "sh", Args: []string{"-c"}}
	}
	for _, name := range []string{"pwsh", "powershell"} {
		if p, err := lookPath(name); err == nil {
			return shell{Name: name, Path: p, Args: []string{"-NoProfile", "-NonInteractive", "-Command"}}
		}
	}
	return shell{Name: "cmd", Path: "cmd.exe", Args: []string{"/C"}, Raw: true}
}

// ShellName names the shell run_command uses here, for the agent's prompt.
func ShellName() string {
	return pickShell(runtime.GOOS, exec.LookPath).Name
}

// ShellCommand builds the command that runs a shell string on this machine.
func ShellCommand(ctx context.Context, command string) *exec.Cmd {
	sh := pickShell(runtime.GOOS, exec.LookPath)
	cmd := exec.CommandContext(ctx, sh.Path, append(append([]string{}, sh.Args...), command)...)
	if sh.Raw {
		setRawCmdLine(cmd, `cmd.exe /C `+command)
	}
	return cmd
}
