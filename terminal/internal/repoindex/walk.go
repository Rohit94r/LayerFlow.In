// Package repoindex scans a project folder locally and uploads a redacted,
// chunked index of it to LayerFlow (docs/PRODUCT-V1.md §5.2). Only authorized
// files are read: the walk is confined to the root, honours .gitignore and
// .layerflowignore, skips secrets, binaries and oversized files, and redacts
// credentials inside files before anything leaves the machine.
package repoindex

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Limits.
const (
	MaxFileSize         = 256 * 1024
	MaxFiles            = 5000
	DefaultMaxUploadMB  = 50
	IgnoreFileName      = ".layerflowignore"
	binarySniffBytes    = 8000
	minifiedMinSize     = 1024
	minifiedAvgLineSize = 500
)

// Skip reasons (the excluded categories shown in the consent preview).
const (
	ReasonIgnored   = "ignored"
	ReasonDenied    = "default-denied"
	ReasonSecret    = "secret-file"
	ReasonBinary    = "binary"
	ReasonTooLarge  = "too-large"
	ReasonLockfile  = "lockfile-too-large"
	ReasonMinified  = "minified"
	ReasonSymlink   = "symlink"
	ReasonSpecial   = "not-a-regular-file"
	ReasonEmpty     = "empty"
	ReasonFileLimit = "file-limit"
	ReasonUploadCap = "upload-cap"
	ReasonUnread    = "unreadable"
)

var denyDirs = map[string]bool{
	".git": true, "node_modules": true, "vendor": true, "dist": true, "build": true,
	".next": true, "target": true, "coverage": true,
}

var lockfiles = map[string]bool{
	"package-lock.json": true, "yarn.lock": true, "pnpm-lock.yaml": true, "go.sum": true,
	"cargo.lock": true, "gemfile.lock": true, "poetry.lock": true, "composer.lock": true,
	"bun.lockb": true, "pipfile.lock": true,
}

// File is an indexable file found by Scan.
type File struct {
	Path     string // slash-separated, relative to the root
	Abs      string
	Size     int64
	SHA256   string
	Language string
}

// ScanResult is the outcome of walking the root.
type ScanResult struct {
	Root    string
	Files   []File
	Skipped map[string]int // reason -> entries (files and pruned directories)
	// Examples keeps a few skipped paths per reason for the preview.
	Examples map[string][]string
}

// Scanned is the number of entries the walk examined.
func (r *ScanResult) Scanned() int {
	n := len(r.Files)
	for _, c := range r.Skipped {
		n += c
	}
	return n
}

// TotalSkipped is the number of excluded entries.
func (r *ScanResult) TotalSkipped() int { return r.Scanned() - len(r.Files) }

// TotalBytes is the size of all indexable files.
func (r *ScanResult) TotalBytes() int64 {
	var n int64
	for _, f := range r.Files {
		n += f.Size
	}
	return n
}

func (r *ScanResult) skip(reason, rel string) {
	r.Skipped[reason]++
	if len(r.Examples[reason]) < 5 {
		r.Examples[reason] = append(r.Examples[reason], rel)
	}
}

// Scan walks root and returns the files that may be indexed. Symlinks are
// never followed (a link can point out of the root), special files are
// skipped, and at most MaxFiles files are returned.
func Scan(ctx context.Context, root string) (*ScanResult, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return nil, fmt.Errorf("resolve project root: %w", err)
	}
	res := &ScanResult{Root: real, Skipped: map[string]int{}, Examples: map[string][]string{}}
	rules := &ruleSet{}
	if err := walkDir(ctx, res, real, "", rules); err != nil {
		return nil, err
	}
	return res, nil
}

func walkDir(ctx context.Context, res *ScanResult, absDir, relDir string, parent *ruleSet) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	entries, err := os.ReadDir(absDir)
	if err != nil {
		if relDir == "" {
			return err
		}
		res.skip(ReasonUnread, relDir)
		return nil
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })

	rules := parent
	for _, name := range []string{".gitignore", IgnoreFileName} {
		if data, ok := readSmall(filepath.Join(absDir, name)); ok {
			if rules == parent {
				rules = parent.clone()
			}
			rules.add(relDir, string(data))
		}
	}

	for _, e := range entries {
		name := e.Name()
		rel := name
		if relDir != "" {
			rel = relDir + "/" + name
		}
		abs := filepath.Join(absDir, name)
		mode := e.Type()

		if mode&os.ModeSymlink != 0 {
			res.skip(ReasonSymlink, rel)
			continue
		}
		if mode.IsDir() {
			if denyDirs[name] {
				res.skip(ReasonDenied, rel)
				continue
			}
			if rules.ignored(rel, true) {
				res.skip(ReasonIgnored, rel)
				continue
			}
			if err := walkDir(ctx, res, abs, rel, rules); err != nil {
				return err
			}
			continue
		}
		if !mode.IsRegular() {
			res.skip(ReasonSpecial, rel)
			continue
		}
		if rules.ignored(rel, false) {
			res.skip(ReasonIgnored, rel)
			continue
		}
		if IsSecretFile(name) {
			res.skip(ReasonSecret, rel)
			continue
		}
		if len(res.Files) >= MaxFiles {
			res.skip(ReasonFileLimit, rel)
			continue
		}
		f, reason := inspect(abs, rel, name)
		if reason != "" {
			res.skip(reason, rel)
			continue
		}
		res.Files = append(res.Files, *f)
	}
	return nil
}

// inspect applies the per-file filters and hashes the content.
func inspect(abs, rel, name string) (*File, string) {
	fh, err := os.Open(abs)
	if err != nil {
		return nil, ReasonUnread
	}
	defer fh.Close()
	info, err := fh.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, ReasonSpecial
	}
	if info.Size() == 0 {
		return nil, ReasonEmpty
	}
	if info.Size() > MaxFileSize {
		if lockfiles[strings.ToLower(name)] {
			return nil, ReasonLockfile
		}
		return nil, ReasonTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(fh, MaxFileSize+1))
	if err != nil {
		return nil, ReasonUnread
	}
	if len(data) > MaxFileSize {
		return nil, ReasonTooLarge
	}
	if reason := contentReason(name, data); reason != "" {
		return nil, reason
	}
	sum := sha256.Sum256(data)
	return &File{
		Path: rel, Abs: abs, Size: int64(len(data)),
		SHA256: hex.EncodeToString(sum[:]), Language: Language(name),
	}, ""
}

// contentReason returns why data must not be indexed ("" when it may be).
func contentReason(name string, data []byte) string {
	sniff := data
	if len(sniff) > binarySniffBytes {
		sniff = sniff[:binarySniffBytes]
	}
	if bytes.IndexByte(sniff, 0) >= 0 {
		return ReasonBinary
	}
	if isMinified(name, data) {
		return ReasonMinified
	}
	return ""
}

func isMinified(name string, data []byte) bool {
	l := strings.ToLower(name)
	if strings.HasSuffix(l, ".min.js") || strings.HasSuffix(l, ".min.css") ||
		strings.HasSuffix(l, ".min.mjs") || strings.HasSuffix(l, ".map") {
		return true
	}
	if len(data) < minifiedMinSize {
		return false
	}
	lines := bytes.Count(data, []byte{'\n'}) + 1
	return len(data)/lines > minifiedAvgLineSize
}

// readSmall reads an ignore file (capped at 1 MB); symlinked ignore files are
// not followed.
func readSmall(path string) ([]byte, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return nil, false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	return data, true
}
