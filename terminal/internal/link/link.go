// Package link reads and writes .layerflow/project.json, the file that ties a
// directory to a LayerFlow project (packages/contracts projectLinkFileSchema).
// It never contains secrets.
package link

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Dir and File locate the link file inside a project directory.
const (
	Dir  = ".layerflow"
	File = "project.json"
)

// Link is the content of .layerflow/project.json.
type Link struct {
	ProjectID   string `json:"projectId"`
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	LinkedAt    string `json:"linkedAt"`
}

// Path returns the link file path for a project directory.
func Path(dir string) string { return filepath.Join(dir, Dir, File) }

// Find walks up from dir to the nearest directory holding a link file and
// returns the link and that directory (the project root). It stops below the
// user's home directory, so a stray ~/.layerflow/project.json never turns the
// whole home folder into a project. When nothing is linked it returns
// (nil, dir, nil).
func Find(dir string) (*Link, string, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, dir, err
	}
	home, _ := os.UserHomeDir()
	for cur := abs; ; {
		if home != "" && samePath(cur, home) {
			break
		}
		l, err := Read(cur)
		if err == nil {
			return l, cur, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, abs, err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return nil, abs, nil
}

// Read loads dir/.layerflow/project.json.
func Read(dir string) (*Link, error) {
	data, err := os.ReadFile(Path(dir))
	if err != nil {
		return nil, err
	}
	var l Link
	if err := json.Unmarshal(data, &l); err != nil {
		return nil, fmt.Errorf("parse %s: %w", Path(dir), err)
	}
	if strings.TrimSpace(l.ProjectID) == "" {
		return nil, fmt.Errorf("%s has no projectId", Path(dir))
	}
	return &l, nil
}

// Write stores l in dir/.layerflow/project.json, stamping LinkedAt when empty.
func Write(dir string, l Link) error {
	if strings.TrimSpace(l.ProjectID) == "" {
		return errors.New("link: project id is required")
	}
	if l.LinkedAt == "" {
		l.LinkedAt = time.Now().UTC().Format(time.RFC3339)
	}
	if err := os.MkdirAll(filepath.Join(dir, Dir), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(l, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(Path(dir), append(data, '\n'), 0o644)
}

func samePath(a, b string) bool {
	ra, err1 := filepath.EvalSymlinks(a)
	rb, err2 := filepath.EvalSymlinks(b)
	if err1 != nil || err2 != nil {
		return filepath.Clean(a) == filepath.Clean(b)
	}
	return ra == rb
}
