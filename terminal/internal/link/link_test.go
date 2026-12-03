package link

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestWriteFindRoundTrip(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	root := t.TempDir()
	sub := filepath.Join(root, "a", "b")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := Write(root, Link{ProjectID: "proj_1", WorkspaceID: "ws_1", Name: "Demo"}); err != nil {
		t.Fatal(err)
	}

	// The file matches the contract field names and holds no secrets.
	data, err := os.ReadFile(filepath.Join(root, ".layerflow", "project.json"))
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"projectId", "workspaceId", "name", "linkedAt"} {
		if _, ok := raw[k]; !ok {
			t.Errorf("project.json missing %q: %s", k, data)
		}
	}
	if len(raw) != 4 {
		t.Errorf("project.json has extra fields: %s", data)
	}

	l, dir, err := Find(sub)
	if err != nil || l == nil {
		t.Fatalf("Find = %v, %v", l, err)
	}
	realRoot, _ := filepath.EvalSymlinks(root)
	realDir, _ := filepath.EvalSymlinks(dir)
	if realDir != realRoot || l.ProjectID != "proj_1" || l.Name != "Demo" || l.LinkedAt == "" {
		t.Errorf("Find = %+v in %s, want proj_1 in %s", l, dir, root)
	}
}

func TestFindUnlinked(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	l, root, err := Find(dir)
	if err != nil || l != nil {
		t.Fatalf("Find = %+v, %v", l, err)
	}
	if abs, _ := filepath.Abs(dir); root != abs {
		t.Errorf("root = %q, want %q", root, abs)
	}
}

func TestFindStopsAtHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := Write(home, Link{ProjectID: "proj_home"}); err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(home, "code", "app")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if l, _, _ := Find(sub); l != nil {
		t.Errorf("a link in $HOME made every subfolder a project: %+v", l)
	}
}
