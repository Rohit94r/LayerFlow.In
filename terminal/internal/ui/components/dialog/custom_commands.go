package dialog

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/layerflow/terminal/internal/ui/config"
	"github.com/layerflow/terminal/internal/ui/util"
)

// Command prefix constants
const (
	UserCommandPrefix    = "user:"
	ProjectCommandPrefix = "project:"
)

// namedArgPattern is a regex pattern to find named arguments in the format $NAME
var namedArgPattern = regexp.MustCompile(`\$([A-Z][A-Z0-9_]*)`)

// LoadCustomCommands loads custom commands (*.md prompts):
//
//   - user commands from ~/.config/layerflow/commands (XDG_CONFIG_HOME is
//     honoured), with the older ~/.config/opencode/commands and
//     ~/.opencode/commands as fallbacks;
//   - project commands from <project>/.layerflow/commands.
//
// Missing directories are simply empty; nothing is created. Symlinked and
// non-regular files are skipped, so a cloned repository cannot point a
// "command" at a file outside the project.
func LoadCustomCommands() ([]Command, error) {
	cfg := config.Get()
	if cfg == nil {
		return nil, fmt.Errorf("config not loaded")
	}
	var commands []Command
	var firstErr error
	load := func(dir, prefix string) {
		cmds, err := loadCommandsFromDir(dir, prefix)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			return
		}
		commands = append(commands, cmds...)
	}
	for _, dir := range userCommandDirs() {
		load(dir, UserCommandPrefix)
	}
	if cfg.WorkingDir != "" {
		load(filepath.Join(cfg.WorkingDir, ".layerflow", "commands"), ProjectCommandPrefix)
	}
	return commands, firstErr
}

// userCommandDirs lists the user-level command directories, preferred first.
func userCommandDirs() []string {
	configHome := os.Getenv("XDG_CONFIG_HOME")
	home, _ := os.UserHomeDir()
	if configHome == "" && home != "" {
		configHome = filepath.Join(home, ".config")
	}
	var dirs []string
	if configHome != "" {
		dirs = append(dirs, filepath.Join(configHome, "layerflow", "commands"), filepath.Join(configHome, "opencode", "commands"))
	}
	if home != "" {
		dirs = append(dirs, filepath.Join(home, ".opencode", "commands"))
	}
	return dirs
}

// loadCommandsFromDir loads commands from a specific directory with the given prefix
func loadCommandsFromDir(commandsDir string, prefix string) ([]Command, error) {
	if st, err := os.Stat(commandsDir); err != nil || !st.IsDir() {
		return nil, nil // no commands here
	}

	var commands []Command

	// Walk through the commands directory and load all .md files
	err := filepath.Walk(commandsDir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}

		// Skip directories, symlinks and anything that is not a plain file.
		if info.IsDir() || !info.Mode().IsRegular() {
			return nil
		}

		// Only process markdown files
		if !strings.HasSuffix(strings.ToLower(info.Name()), ".md") {
			return nil
		}

		// Read the file content
		content, err := os.ReadFile(path)
		if err != nil {
			return fmt.Errorf("failed to read command file %s: %w", path, err)
		}

		// Get the command ID from the file name without the .md extension
		commandID := strings.TrimSuffix(info.Name(), filepath.Ext(info.Name()))

		// Get relative path from commands directory
		relPath, err := filepath.Rel(commandsDir, path)
		if err != nil {
			return fmt.Errorf("failed to get relative path for %s: %w", path, err)
		}

		// Create the command ID from the relative path
		// Replace directory separators with colons
		commandIDPath := strings.ReplaceAll(filepath.Dir(relPath), string(filepath.Separator), ":")
		if commandIDPath != "." {
			commandID = commandIDPath + ":" + commandID
		}

		// Create a command
		command := Command{
			ID:          prefix + commandID,
			Title:       prefix + commandID,
			Description: fmt.Sprintf("Custom command from %s", relPath),
			Handler: func(cmd Command) tea.Cmd {
				commandContent := string(content)

				// Check for named arguments
				matches := namedArgPattern.FindAllStringSubmatch(commandContent, -1)
				if len(matches) > 0 {
					// Extract unique argument names
					argNames := make([]string, 0)
					argMap := make(map[string]bool)

					for _, match := range matches {
						argName := match[1] // Group 1 is the name without $
						if !argMap[argName] {
							argMap[argName] = true
							argNames = append(argNames, argName)
						}
					}

					// Show multi-arguments dialog for all named arguments
					return util.CmdHandler(ShowMultiArgumentsDialogMsg{
						CommandID: cmd.ID,
						Content:   commandContent,
						ArgNames:  argNames,
					})
				}

				// No arguments needed, run command directly
				return util.CmdHandler(CommandRunCustomMsg{
					Content: commandContent,
					Args:    nil, // No arguments
				})
			},
		}

		commands = append(commands, command)
		return nil
	})

	if err != nil {
		return nil, fmt.Errorf("failed to load custom commands from %s: %w", commandsDir, err)
	}

	return commands, nil
}

// CommandRunCustomMsg is sent when a custom command is executed
type CommandRunCustomMsg struct {
	Content string
	Args    map[string]string // Map of argument names to values
}
