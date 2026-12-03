package tools

import (
	"errors"
	"testing"
)

func lookPathWith(available ...string) func(string) (string, error) {
	return func(name string) (string, error) {
		for _, a := range available {
			if a == name {
				return `C:\bin\` + name + ".exe", nil
			}
		}
		return "", errors.New("not found")
	}
}

func TestPickShell(t *testing.T) {
	cases := []struct {
		goos      string
		available []string
		want      string
		raw       bool
	}{
		{"linux", nil, "sh", false},
		{"darwin", []string{"pwsh"}, "sh", false},
		{"windows", []string{"pwsh", "powershell"}, "pwsh", false},
		{"windows", []string{"powershell"}, "powershell", false},
		{"windows", nil, "cmd", true},
	}
	for _, c := range cases {
		got := pickShell(c.goos, lookPathWith(c.available...))
		if got.Name != c.want || got.Raw != c.raw {
			t.Errorf("pickShell(%s, %v) = %+v, want %s (raw=%v)", c.goos, c.available, got, c.want, c.raw)
		}
	}
	ps := pickShell("windows", lookPathWith("pwsh"))
	if ps.Path != `C:\bin\pwsh.exe` || ps.Args[len(ps.Args)-1] != "-Command" {
		t.Errorf("pwsh invocation = %+v", ps)
	}
}
