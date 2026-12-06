package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestPickModel(t *testing.T) {
	cases := []struct {
		name                   string
		current                string
		chosen, found          bool
		operatorDefault, first string
		want                   string
		warns                  bool
	}{
		{"user choice available", "gpt-4.1-mini", true, true, "mock-coder", "gpt-4o-mini", "gpt-4.1-mini", false},
		{"no choice: operator default beats the built-in fallback", "deepseek-chat", false, true, "mock-coder", "deepseek-chat", "mock-coder", false},
		{"no choice, fallback unavailable: operator default", "deepseek-chat", false, false, "mock-coder", "gpt-4o-mini", "mock-coder", false},
		{"user choice unavailable: operator default, with a warning", "o3", true, false, "mock-coder", "gpt-4o-mini", "mock-coder", true},
		{"no operator default: first available", "o3", true, false, "", "gpt-4o-mini", "gpt-4o-mini", true},
		{"no choice, no default, fallback available: keep it", "deepseek-chat", false, true, "", "gpt-4o-mini", "deepseek-chat", false},
		{"nothing available: keep the current id", "deepseek-chat", false, false, "", "", "deepseek-chat", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var warn bytes.Buffer
			got := pickModel(c.current, c.chosen, c.found, c.operatorDefault, c.first, &warn)
			if got != c.want {
				t.Fatalf("pickModel = %q, want %q", got, c.want)
			}
			if gotWarn := strings.Contains(warn.String(), "unavailable"); gotWarn != c.warns {
				t.Fatalf("warning %v, want %v (%q)", gotWarn, c.warns, warn.String())
			}
		})
	}
}
