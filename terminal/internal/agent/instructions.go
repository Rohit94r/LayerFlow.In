package agent

import (
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/layerflow/terminal/internal/tools"
)

// InstructionFiles are read, in this order, from the project root.
var InstructionFiles = []string{"AGENTS.md", "LAYERFLOW.md", ".layerflow/instructions.md"}

// MaxInstructionBytes caps the project instructions added to the prompt.
const MaxInstructionBytes = 32 * 1024

// LoadInstructions reads the project's instruction files (see
// InstructionFiles) that exist inside root. Paths are confined to root, so a
// symlink pointing outside the project is ignored. The combined text is
// capped at MaxInstructionBytes. It returns the text and the files used.
func LoadInstructions(root string) (string, []string) {
	var b strings.Builder
	var used []string
	for _, name := range InstructionFiles {
		remaining := MaxInstructionBytes - b.Len()
		if remaining <= 0 {
			break
		}
		path, err := tools.Confine(root, name)
		if err != nil {
			continue
		}
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		st, err := f.Stat()
		if err != nil || !st.Mode().IsRegular() {
			f.Close()
			continue
		}
		data, _ := io.ReadAll(io.LimitReader(f, int64(remaining)+1))
		f.Close()
		text := strings.TrimSpace(string(data))
		if text == "" {
			continue
		}
		truncated := len(data) > remaining
		if truncated {
			text = strings.TrimSpace(string(data[:remaining]))
		}
		fmt.Fprintf(&b, "### %s\n%s\n", name, text)
		if truncated {
			b.WriteString("[truncated: project instructions are capped at 32 KB]\n")
		}
		b.WriteString("\n")
		used = append(used, name)
	}
	return strings.TrimSpace(b.String()), used
}
