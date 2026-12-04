package agent

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadInstructionsReadsProjectFiles(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".layerflow"), 0o755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(root, "AGENTS.md"), []byte("Run make test before finishing.\n"), 0o644)
	os.WriteFile(filepath.Join(root, ".layerflow", "instructions.md"), []byte("Use tabs.\n"), 0o644)

	text, used := LoadInstructions(root)
	if strings.Join(used, ",") != "AGENTS.md,.layerflow/instructions.md" {
		t.Errorf("used = %v", used)
	}
	if !strings.Contains(text, "### AGENTS.md\nRun make test before finishing.") || !strings.Contains(text, "Use tabs.") {
		t.Errorf("text = %q", text)
	}

	p := SystemPrompt(Env{Root: root, Instructions: text})
	if !strings.Contains(p, "Project instructions") || !strings.Contains(p, "Run make test") {
		t.Errorf("system prompt lacks the instructions:\n%s", p)
	}
	if strings.Contains(SystemPrompt(Env{Root: root}), "Project instructions") {
		t.Error("no instructions should add no section")
	}
}

// Instructions are capped at 32 KB, and a symlink out of the project is
// ignored (confined to the root).
func TestLoadInstructionsIsCappedAndConfined(t *testing.T) {
	root := t.TempDir()
	os.WriteFile(filepath.Join(root, "AGENTS.md"), []byte(strings.Repeat("a", 40*1024)), 0o644)
	text, _ := LoadInstructions(root)
	if len(text) > MaxInstructionBytes+200 || !strings.Contains(text, "truncated") {
		t.Errorf("instructions = %d bytes", len(text))
	}

	outside := filepath.Join(t.TempDir(), "secret.md")
	os.WriteFile(outside, []byte("SECRET"), 0o644)
	root2 := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(root2, "LAYERFLOW.md")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	text, used := LoadInstructions(root2)
	if strings.Contains(text, "SECRET") || len(used) != 0 {
		t.Errorf("followed a symlink out of the root: %q %v", text, used)
	}
}
