package tools

import (
	"fmt"
	"strings"
)

// Mode is the agent's working mode.
type Mode int

const (
	// ModeBuild is the default: the agent may propose writes and commands,
	// each one approved by the user (or --yes).
	ModeBuild Mode = iota
	// ModePlan is read-only: the model only sees read tools, and any write,
	// command or git mutation is refused without asking.
	ModePlan
)

func (m Mode) String() string {
	if m == ModePlan {
		return "plan"
	}
	return "build"
}

// ParseMode maps "plan" or "build" (any case) to a Mode. Empty is Build.
func ParseMode(s string) (Mode, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "build":
		return ModeBuild, nil
	case "plan":
		return ModePlan, nil
	}
	return ModeBuild, fmt.Errorf("unknown mode %q (want plan or build)", s)
}

// AllowedIn reports whether a tool may be offered to the model in mode. Plan
// mode keeps only tools whose every invocation is a read.
func AllowedIn(mode Mode, spec Spec) bool {
	return mode != ModePlan || spec.Risk == RiskRead
}

// DescribeFor returns the tool specs offered to the model in mode, sorted by
// name (see DescribeAll).
func DescribeFor(mode Mode) []ToolSpec {
	all := DescribeAll()
	if mode != ModePlan {
		return all
	}
	out := make([]ToolSpec, 0, len(all))
	for _, s := range all {
		if t, err := Get(s.Name); err == nil && AllowedIn(mode, t.Spec()) {
			out = append(out, s)
		}
	}
	return out
}

// planModeRefusal is the tool result for a mutation attempted in Plan mode.
func planModeRefusal(desc string) CallResult {
	return CallResult{
		Content: fmt.Sprintf("Refused: the agent is in Plan mode, which is read-only (%s was not run). "+
			"Put this change in your plan instead; the user can switch to Build mode to apply it.", desc),
		IsError: true,
		Denied:  true,
	}
}
