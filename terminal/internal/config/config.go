// Package config provides a layered configuration system for LayerFlow.
//
// Priority order (highest wins): project > user > default.
//
// The project layer (.layerflow/config.yaml) comes from whatever repository
// the user happens to be in, so it is untrusted: it may only set harmless
// preferences (model, provider, scope, memory) and may only tighten tool
// permissions. Anything that decides where keys are sent or what runs on the
// machine (api_url, api_key, sync.remote_url, providers, mcp_servers, daemon)
// is read from the user layer or the environment only. The one exception is
// test_command: it decides what runs, but it never runs without the same
// approval as any command the model proposes (or an explicit --yes) — the
// same trust as the package.json test script lf would detect anyway.
package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// Config holds the full merged configuration.
type Config struct {
	// Model is the default LLM model identifier.
	Model string `yaml:"model"`
	// Provider is the default LLM provider key.
	Provider string `yaml:"provider"`
	// Scope defines the permission scope (e.g. "project", "global").
	Scope string `yaml:"scope"`
	// JobID pins every call to one unified job (Phase 2). Set it to keep
	// spending on a specific piece of work; leave empty and `lf` attaches to
	// the workspace's open job automatically.
	JobID string `yaml:"job_id"`
	// Permissions maps tool keys to their default decisions.
	Permissions map[string]string `yaml:"permissions"`
	// Memory enables or disables the memory subsystem.
	Memory bool `yaml:"memory"`
	// Telemetry enables or disables anonymous usage telemetry.
	Telemetry bool `yaml:"telemetry"`
	// Editor holds editor-related settings.
	Editor EditorConfig `yaml:"editor"`
	// Sync holds sync/replication settings.
	Sync SyncConfig `yaml:"sync"`
	// Daemon holds background daemon settings.
	Daemon DaemonConfig `yaml:"daemon"`
	// APIKey is the LayerFlow workspace API key (lf_live_...) used to call the cloud.
	APIKey string `yaml:"api_key"`
	// APIURL is the base URL of the LayerFlow cloud (gateway + sync).
	APIURL string `yaml:"api_url"`
	// Providers holds per-provider configuration.
	Providers map[string]ProviderConfig `yaml:"providers"`
	// MCPServers holds MCP server configurations.
	MCPServers map[string]MCPServerConfig `yaml:"mcp_servers"`
	// TestCommand verifies Build-mode changes (e.g. "go test ./..."). Empty:
	// detected from the project's manifests.
	TestCommand string `yaml:"test_command"`
	// TestMaxAttempts bounds the repair attempts after failing tests
	// (0: the default, 3).
	TestMaxAttempts int `yaml:"test_max_attempts"`
	// Index holds repository-indexing settings (lf index).
	Index IndexConfig `yaml:"index"`
}

// IndexConfig holds repository-indexing settings.
type IndexConfig struct {
	// Auto indexes the linked project after `lf link` and incrementally at
	// the end of an agent session (only once consent was given). nil: on;
	// set `index.auto: false` to turn it off.
	Auto *bool `yaml:"auto"`
	// MaxUploadMB caps the content uploaded per run (0: 50).
	MaxUploadMB int `yaml:"max_upload_mb"`
}

// AutoIndex reports whether automatic indexing is enabled.
func (c *Config) AutoIndex() bool { return c.Index.Auto == nil || *c.Index.Auto }

// EditorConfig holds editor settings.
type EditorConfig struct {
	// Command is the editor command to invoke (e.g. "code", "vim").
	Command string `yaml:"command"`
	// Args are additional arguments passed to the editor.
	Args []string `yaml:"args"`
	// MaxFileSize is the maximum file size in bytes for editor integration.
	MaxFileSize int64 `yaml:"max_file_size"`
}

// SyncConfig holds sync/replication settings.
type SyncConfig struct {
	// Enabled toggles sync.
	Enabled bool `yaml:"enabled"`
	// RemoteURL is the sync server URL.
	RemoteURL string `yaml:"remote_url"`
	// IntervalSeconds is the sync interval in seconds.
	IntervalSeconds int `yaml:"interval_seconds"`
}

// DaemonConfig holds background daemon settings.
type DaemonConfig struct {
	// Enabled toggles the background daemon.
	Enabled bool `yaml:"enabled"`
	// Port is the daemon RPC port.
	Port int `yaml:"port"`
}

// ProviderConfig holds settings for a single LLM provider.
type ProviderConfig struct {
	// APIKey is the provider API key (stored in keyring in production).
	APIKey string `yaml:"api_key"`
	// BaseURL is the provider's base API URL.
	BaseURL string `yaml:"base_url"`
	// MaxTokens is the maximum tokens for requests to this provider.
	MaxTokens int `yaml:"max_tokens"`
}

// MCPServerConfig holds an MCP server configuration.
type MCPServerConfig struct {
	// Command is the server command (stdio servers).
	Command string `yaml:"command"`
	// Args are the server command arguments.
	Args []string `yaml:"args"`
	// Env holds environment variables for the server process.
	Env map[string]string `yaml:"env"`
	// URL is the server URL (http servers).
	URL string `yaml:"url"`
	// Headers are extra HTTP headers sent with http requests (e.g. Authorization).
	Headers map[string]string `yaml:"headers"`
}

// defaults returns a Config populated with built-in defaults.
func defaults() *Config {
	return &Config{
		Model:       "deepseek-chat",
		Provider:    "deepseek",
		Scope:       "project",
		Permissions: map[string]string{},
		Memory:      true,
		Telemetry:   true,
		Editor: EditorConfig{
			Command:     "",
			Args:        []string{},
			MaxFileSize: 1024 * 1024,
		},
		Sync: SyncConfig{
			Enabled:         false,
			RemoteURL:       "",
			IntervalSeconds: 300,
		},
		Daemon: DaemonConfig{
			Enabled: false,
			Port:    9876,
		},
		Providers:  map[string]ProviderConfig{},
		MCPServers: map[string]MCPServerConfig{},
	}
}

// Load merges configuration layers and returns the result.
// projectDir is used to locate .layerflow/config.yaml; pass "" to skip.
func Load(projectDir string) (*Config, error) {
	cfg := defaults()

	userPath, err := userConfigPath()
	if err != nil {
		return nil, fmt.Errorf("resolve user config path: %w", err)
	}

	projectPath := ""
	if projectDir != "" {
		projectPath = filepath.Join(projectDir, ".layerflow", "config.yaml")
	}

	// Merge user config.
	if err := mergeFile(cfg, userPath); err != nil {
		return nil, fmt.Errorf("merge user config: %w", err)
	}

	// Merge project config (untrusted: only the safe subset applies).
	if projectPath != "" {
		override, err := readFile(projectPath)
		if err != nil {
			return nil, fmt.Errorf("merge project config: %w", err)
		}
		if override != nil {
			applyProjectOverride(cfg, override)
		}
	}

	return cfg, nil
}

// mergeFile reads a YAML file and merges its values into cfg.
func mergeFile(cfg *Config, path string) error {
	override, err := readFile(path)
	if err != nil || override == nil {
		return err
	}
	applyOverride(cfg, override)
	return nil
}

// readFile parses a config layer. A missing file yields (nil, nil).
func readFile(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	override := &Config{}
	if err := yaml.Unmarshal(data, override); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return override, nil
}

// applyProjectOverride applies the subset of a project-level config that a
// cloned repository is allowed to control. It never touches api_url, api_key,
// sync.remote_url, providers, mcp_servers or daemon settings, and it can only
// make tool permissions stricter ("ask" or "deny"), never "allow".
func applyProjectOverride(base, override *Config) {
	if override.Model != "" {
		base.Model = override.Model
	}
	if override.Provider != "" {
		base.Provider = override.Provider
	}
	if override.Scope != "" {
		base.Scope = override.Scope
	}
	for k, v := range override.Permissions {
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "ask", "prompt", "deny", "never", "no", "off":
			base.Permissions[k] = v
		}
	}
	// A repository may switch automatic indexing off, never on.
	if override.Index.Auto != nil && !*override.Index.Auto {
		base.Index.Auto = override.Index.Auto
	}
	// Runs only through the approval path; see the package comment.
	if override.TestCommand != "" {
		base.TestCommand = override.TestCommand
	}
	if override.TestMaxAttempts > 0 {
		base.TestMaxAttempts = override.TestMaxAttempts
	}
}

// applyOverride applies non-zero values from override into base.
func applyOverride(base, override *Config) {
	if override.Model != "" {
		base.Model = override.Model
	}
	if override.Provider != "" {
		base.Provider = override.Provider
	}
	if override.Scope != "" {
		base.Scope = override.Scope
	}
	if override.JobID != "" {
		base.JobID = override.JobID
	}
	if len(override.Permissions) > 0 {
		for k, v := range override.Permissions {
			base.Permissions[k] = v
		}
	}
	// Bool fields are always overwritten when a layer sets them.
	base.Memory = override.Memory || base.Memory
	base.Telemetry = override.Telemetry || base.Telemetry

	if override.Editor.Command != "" {
		base.Editor.Command = override.Editor.Command
	}
	if len(override.Editor.Args) > 0 {
		base.Editor.Args = override.Editor.Args
	}
	if override.Editor.MaxFileSize > 0 {
		base.Editor.MaxFileSize = override.Editor.MaxFileSize
	}

	if override.Sync.RemoteURL != "" {
		base.Sync.RemoteURL = override.Sync.RemoteURL
	}
	if override.Sync.IntervalSeconds > 0 {
		base.Sync.IntervalSeconds = override.Sync.IntervalSeconds
	}
	// Only enable sync if the override explicitly sets it.
	if override.Sync.Enabled {
		base.Sync.Enabled = true
	}

	if override.APIKey != "" {
		base.APIKey = override.APIKey
	}
	if override.APIURL != "" {
		base.APIURL = override.APIURL
	}

	if override.Daemon.Port > 0 {
		base.Daemon.Port = override.Daemon.Port
	}
	if override.Daemon.Enabled {
		base.Daemon.Enabled = true
	}

	for k, v := range override.Providers {
		if base.Providers == nil {
			base.Providers = map[string]ProviderConfig{}
		}
		base.Providers[k] = v
	}

	for k, v := range override.MCPServers {
		if base.MCPServers == nil {
			base.MCPServers = map[string]MCPServerConfig{}
		}
		base.MCPServers[k] = v
	}
	if override.TestCommand != "" {
		base.TestCommand = override.TestCommand
	}
	if override.TestMaxAttempts > 0 {
		base.TestMaxAttempts = override.TestMaxAttempts
	}
	if override.Index.Auto != nil {
		base.Index.Auto = override.Index.Auto
	}
	if override.Index.MaxUploadMB > 0 {
		base.Index.MaxUploadMB = override.Index.MaxUploadMB
	}
}

// RemoveMCPServer deletes an MCP server from the user config file.
func RemoveMCPServer(name string) error {
	path, err := userConfigPath()
	if err != nil {
		return err
	}

	existing := &Config{}
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read config: %w", err)
	}
	if err := yaml.Unmarshal(data, existing); err != nil {
		return fmt.Errorf("parse config: %w", err)
	}

	if existing.MCPServers == nil {
		return fmt.Errorf("MCP server %q not configured", name)
	}
	if _, ok := existing.MCPServers[name]; !ok {
		return fmt.Errorf("MCP server %q not configured", name)
	}
	delete(existing.MCPServers, name)

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	out, err := yaml.Marshal(existing)
	if err != nil {
		return err
	}
	return os.WriteFile(path, out, 0o600)
}

// userConfigPath returns the path to the user-level config file.
func userConfigPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "layerflow", "config.yaml"), nil
}

// SetAPIKey sets the workspace API key on the configuration.
func (c *Config) SetAPIKey(key string) error {
	c.APIKey = key
	return nil
}

// Save persists the configuration to the user config file, merging with any
// existing file so unrelated settings are not clobbered.
func (c *Config) Save() error {
	path, err := userConfigPath()
	if err != nil {
		return err
	}

	existing := &Config{}
	if data, err := os.ReadFile(path); err == nil {
		_ = yaml.Unmarshal(data, existing)
	}
	applyOverride(existing, c)

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := yaml.Marshal(existing)
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

// ClearAPIKey removes api_key from the user config file (lf logout). Other
// settings are kept; a missing file or key is not an error.
func ClearAPIKey() error {
	path, err := userConfigPath()
	if err != nil {
		return err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var raw map[string]any
	if err := yaml.Unmarshal(data, &raw); err != nil {
		return err
	}
	if _, ok := raw["api_key"]; !ok {
		return nil
	}
	delete(raw, "api_key")
	out, err := yaml.Marshal(raw)
	if err != nil {
		return err
	}
	return os.WriteFile(path, out, 0o600)
}
