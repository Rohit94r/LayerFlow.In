package repoindex

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Consent records, per project id, that the user agreed to upload an index
// of this folder. It lives in the user's config directory, never in the
// repository, so a cloned repo cannot pre-grant it.
type Consent struct {
	// Path is the consent file (~/.config/layerflow/index-consent.json).
	Path string
}

// DefaultConsent returns the consent store in the user's config directory.
func DefaultConsent() (*Consent, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	return &Consent{Path: filepath.Join(home, ".config", "layerflow", "index-consent.json")}, nil
}

type consentFile struct {
	Projects map[string]consentEntry `json:"projects"`
}

type consentEntry struct {
	GrantedAt string `json:"grantedAt"`
	Root      string `json:"root,omitempty"`
}

func (c *Consent) load() consentFile {
	var f consentFile
	if data, err := os.ReadFile(c.Path); err == nil {
		_ = json.Unmarshal(data, &f)
	}
	if f.Projects == nil {
		f.Projects = map[string]consentEntry{}
	}
	return f
}

// Has reports whether consent was granted for projectID.
func (c *Consent) Has(projectID string) bool {
	if c == nil || strings.TrimSpace(projectID) == "" {
		return false
	}
	_, ok := c.load().Projects[projectID]
	return ok
}

// Grant stores consent for projectID (root is informational).
func (c *Consent) Grant(projectID, root string) error {
	if c == nil || strings.TrimSpace(projectID) == "" {
		return errors.New("consent: project id is required")
	}
	f := c.load()
	f.Projects[projectID] = consentEntry{GrantedAt: time.Now().UTC().Format(time.RFC3339), Root: root}
	return c.save(f)
}

// Revoke removes consent for projectID.
func (c *Consent) Revoke(projectID string) error {
	if c == nil {
		return nil
	}
	f := c.load()
	delete(f.Projects, projectID)
	return c.save(f)
}

func (c *Consent) save(f consentFile) error {
	if err := os.MkdirAll(filepath.Dir(c.Path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(c.Path, append(data, '\n'), 0o600)
}
