package tools

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
)

// IsTestFile reports whether a project path looks like a test file:
// *_test.go, *.test.*, *.spec.*, test_*.py or *_test.py.
func IsTestFile(rel string) bool {
	base := strings.ToLower(filepath.Base(filepath.FromSlash(rel)))
	switch {
	case strings.HasSuffix(base, "_test.go"),
		strings.Contains(base, ".test."),
		strings.Contains(base, ".spec."),
		strings.HasPrefix(base, "test_") && strings.HasSuffix(base, ".py"),
		strings.HasSuffix(base, "_test.py"):
		return true
	}
	return false
}

var (
	// testCaseRe counts test functions and cases in the common frameworks.
	testCaseRe = []*regexp.Regexp{
		regexp.MustCompile(`(?m)^\s*func\s+(Test|Benchmark|Fuzz|Example)\w*\s*\(`),          // Go
		regexp.MustCompile(`(?m)\b(it|test|describe)(\.(each|only|concurrent))?\s*[(\x60]`), // Jest, Vitest, Mocha
		regexp.MustCompile(`(?m)^\s*(async\s+)?def\s+test\w*\s*\(`),                         // pytest, unittest
		regexp.MustCompile(`(?m)\bt\.Run\s*\(`),                                             // Go subtests
		regexp.MustCompile(`(?m)#\[(tokio::)?test\]`),                                       // Rust
	}
	// skipRe finds markers that turn a test off.
	skipRe = regexp.MustCompile(`\bt\.Skip(Now|f)?\s*\(|\b(it|test|describe)\.(skip|todo)\s*[(\x60]|\bx(it|describe|test)\s*\(|@pytest\.mark\.(skip|xfail)|@unittest\.skip|#\[ignore\]`)
)

func countTests(s string) int {
	n := 0
	for _, re := range testCaseRe {
		n += len(re.FindAllStringIndex(s, -1))
	}
	return n
}

// WeakensTests explains why a write to rel weakens the test suite — it
// removes test functions or cases, or adds skip markers to a test file — or
// returns "". New test files never weaken tests.
func WeakensTests(rel string, existed bool, before, after string) string {
	if !existed || !IsTestFile(rel) {
		return ""
	}
	var reasons []string
	if b, a := countTests(before), countTests(after); a < b {
		reasons = append(reasons, fmt.Sprintf("removes %d test function(s)/case(s)", b-a))
	}
	if b, a := len(skipRe.FindAllStringIndex(before, -1)), len(skipRe.FindAllStringIndex(after, -1)); a > b {
		reasons = append(reasons, fmt.Sprintf("adds %d skip marker(s)", a-b))
	}
	if len(reasons) == 0 {
		return ""
	}
	return fmt.Sprintf("weakens tests: %s in %s", strings.Join(reasons, " and "), rel)
}
