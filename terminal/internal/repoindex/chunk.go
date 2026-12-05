package repoindex

import (
	"path/filepath"
	"strings"

	"github.com/layerflow/terminal/internal/cloud"
)

// Chunking parameters.
const (
	ChunkLines   = 80
	ChunkOverlap = 10
	ChunkMaxChar = 4000
)

type segment struct {
	text string
	line int // 1-based line number in the file
}

// utf16Len is the length JavaScript would report, a safe upper bound for the
// server's character limit.
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		n++
		if r > 0xFFFF {
			n++
		}
	}
	return n
}

// splitLong cuts s into pieces of at most max characters on rune boundaries.
func splitLong(s string, max int) []string {
	if utf16Len(s) <= max {
		return []string{s}
	}
	var out []string
	var cur strings.Builder
	n := 0
	for _, r := range s {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		if n+w > max {
			out = append(out, cur.String())
			cur.Reset()
			n = 0
		}
		cur.WriteRune(r)
		n += w
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out
}

// Chunk splits content into overlapping chunks on line boundaries: about
// ChunkLines lines each with ChunkOverlap lines shared with the previous
// chunk, never more than ChunkMaxChar characters. Lines longer than the
// limit are split; the pieces keep their line number.
func Chunk(content string) []cloud.IndexChunk {
	content = strings.ToValidUTF8(content, "�")
	content = strings.TrimSuffix(content, "\n")
	if content == "" {
		return nil
	}
	var segs []segment
	for i, line := range strings.Split(content, "\n") {
		line = strings.TrimSuffix(line, "\r")
		for _, piece := range splitLong(line, ChunkMaxChar) {
			segs = append(segs, segment{text: piece, line: i + 1})
		}
	}
	var chunks []cloud.IndexChunk
	for start := 0; start < len(segs); {
		end, chars := start, 0
		for end < len(segs) && end-start < ChunkLines {
			add := utf16Len(segs[end].text)
			if end > start {
				add++ // joining newline
			}
			if end > start && chars+add > ChunkMaxChar {
				break
			}
			chars += add
			end++
		}
		parts := make([]string, 0, end-start)
		for _, s := range segs[start:end] {
			parts = append(parts, s.text)
		}
		chunks = append(chunks, cloud.IndexChunk{
			Idx:       len(chunks),
			StartLine: segs[start].line,
			EndLine:   segs[end-1].line,
			Content:   strings.Join(parts, "\n"),
		})
		if end >= len(segs) {
			break
		}
		next := end - ChunkOverlap
		if next <= start {
			next = start + 1
		}
		start = next
	}
	return chunks
}

var languages = map[string]string{
	".go": "go", ".ts": "typescript", ".tsx": "typescript", ".js": "javascript", ".jsx": "javascript",
	".mjs": "javascript", ".cjs": "javascript", ".py": "python", ".rb": "ruby", ".rs": "rust",
	".java": "java", ".kt": "kotlin", ".swift": "swift", ".c": "c", ".h": "c", ".cc": "cpp",
	".cpp": "cpp", ".hpp": "cpp", ".cs": "csharp", ".php": "php", ".scala": "scala",
	".sh": "shell", ".bash": "shell", ".zsh": "shell", ".sql": "sql", ".md": "markdown",
	".mdx": "markdown", ".json": "json", ".yaml": "yaml", ".yml": "yaml", ".toml": "toml",
	".html": "html", ".css": "css", ".scss": "scss", ".vue": "vue", ".svelte": "svelte",
	".proto": "protobuf", ".graphql": "graphql", ".tf": "terraform", ".lua": "lua",
	".dart": "dart", ".ex": "elixir", ".exs": "elixir", ".xml": "xml", ".txt": "text",
}

// Language detects a language name from the file extension ("" if unknown).
func Language(name string) string {
	base := filepath.Base(name)
	switch strings.ToLower(base) {
	case "dockerfile":
		return "dockerfile"
	case "makefile":
		return "makefile"
	}
	return languages[strings.ToLower(filepath.Ext(base))]
}
