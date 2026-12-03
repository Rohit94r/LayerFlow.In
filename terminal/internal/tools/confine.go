package tools

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// ErrOutsideRoot is returned when a tool path resolves outside the project root.
var ErrOutsideRoot = errors.New("path is outside the project root")

// ResolveRoot returns the absolute, symlink-resolved form of a project root.
func ResolveRoot(dir string) (string, error) {
	if strings.TrimSpace(dir) == "" {
		return "", errors.New("no project root")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", fmt.Errorf("resolve project root: %w", err)
	}
	return real, nil
}

// Confine resolves p against root and guarantees the result stays inside
// root after following symlinks. Relative paths are joined to root; absolute
// paths are accepted only when they point inside root. `..` escapes, symlinks
// that leave the root, dangling symlinks, UNC/device paths and Windows drive
// tricks are all rejected. The returned path is absolute and symlink-free for
// every component that exists.
func Confine(root, p string) (string, error) {
	if strings.TrimSpace(p) == "" {
		return "", errors.New("path must not be empty")
	}
	if strings.ContainsRune(p, 0) {
		return "", errors.New("path contains a NUL byte")
	}
	if err := rejectSpecialPath(p, runtime.GOOS); err != nil {
		return "", err
	}
	realRoot, err := ResolveRoot(root)
	if err != nil {
		return "", err
	}

	abs := p
	if !filepath.IsAbs(p) {
		abs = filepath.Join(realRoot, p)
	}
	abs = filepath.Clean(abs)

	real, err := resolveExisting(abs)
	if err != nil {
		return "", err
	}
	if !within(realRoot, real) {
		return "", fmt.Errorf("%w: %s", ErrOutsideRoot, p)
	}
	return real, nil
}

// rejectSpecialPath refuses path forms that can escape a root on Windows (or
// are meaningless elsewhere): UNC and device paths (\\server\share, \\?\C:\,
// //server/share), drive-relative paths (C:foo) and, off Windows, any
// drive-letter path at all. Reserved device names (NUL, CON, COM1…) are
// refused on Windows.
func rejectSpecialPath(p, goos string) error {
	if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, `//`) ||
		strings.HasPrefix(p, `\/`) || strings.HasPrefix(p, `/\`) {
		return errors.New("UNC and device paths are not allowed")
	}
	if len(p) >= 2 && p[1] == ':' && isASCIILetter(p[0]) {
		if goos != "windows" {
			return errors.New("drive-letter paths are not allowed")
		}
		if len(p) == 2 || (p[2] != '\\' && p[2] != '/') {
			return errors.New("drive-relative paths (C:foo) are not allowed")
		}
	}
	if goos == "windows" {
		for _, part := range strings.FieldsFunc(p, func(r rune) bool { return r == '\\' || r == '/' }) {
			base := strings.ToUpper(strings.TrimRight(part, " ."))
			if i := strings.IndexByte(base, '.'); i >= 0 {
				base = base[:i]
			}
			if isReservedDeviceName(base) {
				return fmt.Errorf("reserved device name %q is not allowed", part)
			}
		}
	}
	return nil
}

func isASCIILetter(b byte) bool { return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') }

func isReservedDeviceName(s string) bool {
	switch s {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return true
	}
	if len(s) == 4 && (strings.HasPrefix(s, "COM") || strings.HasPrefix(s, "LPT")) && s[3] >= '0' && s[3] <= '9' {
		return true
	}
	return false
}

// resolveExisting follows symlinks on the longest existing prefix of p and
// re-attaches the not-yet-existing remainder (a file about to be created).
// A path component that exists but cannot be resolved (a dangling symlink)
// is refused, because writing through it would create its target wherever
// it points.
func resolveExisting(p string) (string, error) {
	cur, rest := p, ""
	for {
		real, err := filepath.EvalSymlinks(cur)
		if err == nil {
			return filepath.Join(real, rest), nil
		}
		if _, lerr := os.Lstat(cur); lerr == nil {
			return "", fmt.Errorf("cannot resolve %s: %w", cur, err)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", fmt.Errorf("resolve %s: %w", p, err)
		}
		rest = filepath.Join(filepath.Base(cur), rest)
		cur = parent
	}
}

// within reports whether p is root or inside it. Both must be absolute and
// cleaned. filepath.Rel compares case-insensitively on Windows.
func within(root, p string) bool {
	rel, err := filepath.Rel(root, p)
	if err != nil || filepath.IsAbs(rel) {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// relToRoot renders p relative to root for display and diffs; it falls back
// to p when it cannot be made relative.
func relToRoot(root, p string) string {
	realRoot, err := ResolveRoot(root)
	if err != nil {
		return p
	}
	if rel, err := filepath.Rel(realRoot, p); err == nil && within(realRoot, p) {
		return filepath.ToSlash(rel)
	}
	return p
}
