package dialog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/layerflow/terminal/internal/ui/config"
	"github.com/layerflow/terminal/internal/ui/session"
)

// The session picker shows each session's last run status.
func TestSessionPickerShowsStatus(t *testing.T) {
	d := NewSessionDialogCmp()
	d.SetSessions([]session.Session{{ID: "1", Title: "Fix login", Status: "awaiting_approval"}, {ID: "2", Title: "Old"}})
	if v := d.View(); !strings.Contains(v, "Fix login  [awaiting approv") || strings.Contains(v, "Old  [") {
		t.Errorf("picker = %s", v)
	}
}

// Project commands come from <project>/.layerflow/commands, user commands
// from ~/.config/layerflow/commands (opencode paths as fallback); symlinks
// are skipped and missing directories are not created.
func TestLoadCustomCommandsFromLayerFlowDirs(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	project := t.TempDir()
	config.Set(&config.Config{WorkingDir: project})
	t.Cleanup(func() { config.Set(nil) })

	write := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(project, ".layerflow", "commands", "review.md"), "Review $FILE")
	write(filepath.Join(home, ".config", "layerflow", "commands", "standup.md"), "Summarize today")
	write(filepath.Join(home, ".config", "opencode", "commands", "legacy.md"), "Old command")
	secret := filepath.Join(t.TempDir(), "secret.md")
	write(secret, "SECRET")
	_ = os.Symlink(secret, filepath.Join(project, ".layerflow", "commands", "leak.md"))

	cmds, err := LoadCustomCommands()
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for _, c := range cmds {
		ids[c.ID] = true
	}
	for _, want := range []string{"project:review", "user:standup", "user:legacy"} {
		if !ids[want] {
			t.Errorf("missing %s (got %v)", want, ids)
		}
	}
	if ids["project:leak"] {
		t.Error("loaded a symlinked command file")
	}
	if _, err := os.Stat(filepath.Join(home, ".opencode")); !os.IsNotExist(err) {
		t.Error("loading commands created a directory")
	}
}
