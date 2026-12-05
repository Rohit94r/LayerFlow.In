package repoindex

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"github.com/layerflow/terminal/internal/cloud"
)

func write(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func scanPaths(t *testing.T, root string) (map[string]bool, *ScanResult) {
	t.Helper()
	res, err := Scan(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, f := range res.Files {
		got[f.Path] = true
	}
	return got, res
}

func TestIgnoreRulesNestedNegationAndLayerflowignore(t *testing.T) {
	root := t.TempDir()
	write(t, root, ".gitignore", "*.log\n!keep.log\n/build-out\ntmp/\ndocs/**/draft.md\n")
	write(t, root, "a.go", "package a\n")
	write(t, root, "debug.log", "x\n")
	write(t, root, "keep.log", "kept\n")
	write(t, root, "build-out/x.go", "package x\n")
	write(t, root, "sub/build-out/y.go", "package y\n") // anchored: not ignored
	write(t, root, "tmp/z.go", "package z\n")
	write(t, root, "docs/a/b/draft.md", "d\n")
	write(t, root, "docs/a/b/final.md", "f\n")
	// nested ignore file with its own negation, relative to its directory
	write(t, root, "sub/.gitignore", "*.txt\n!important.txt\nonly-here.go\n")
	write(t, root, "sub/n.txt", "n\n")
	write(t, root, "sub/important.txt", "i\n")
	write(t, root, "sub/only-here.go", "package o\n")
	write(t, root, "other/only-here.go", "package o\n")
	write(t, root, ".layerflowignore", "private/\n*.gen.go\n")
	write(t, root, "private/p.go", "package p\n")
	write(t, root, "x.gen.go", "package g\n")

	got, _ := scanPaths(t, root)
	for _, want := range []string{"a.go", "keep.log", "sub/build-out/y.go", "docs/a/b/final.md", "sub/important.txt", "other/only-here.go"} {
		if !got[want] {
			t.Errorf("%s should be indexed; got %v", want, got)
		}
	}
	for _, no := range []string{"debug.log", "build-out/x.go", "tmp/z.go", "docs/a/b/draft.md", "sub/n.txt", "sub/only-here.go", "private/p.go", "x.gen.go"} {
		if got[no] {
			t.Errorf("%s should be ignored", no)
		}
	}
}

func TestDefaultDenyList(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{".git", "node_modules", "vendor", "dist", "build", ".next", "target", "coverage"} {
		write(t, root, d+"/f.js", "x\n")
		write(t, root, "pkg/"+d+"/f.js", "x\n")
	}
	write(t, root, "src/main.go", "package main\n")
	got, res := scanPaths(t, root)
	if len(got) != 1 || !got["src/main.go"] {
		t.Fatalf("only src/main.go expected, got %v", got)
	}
	if res.Skipped[ReasonDenied] != 16 {
		t.Errorf("denied = %d", res.Skipped[ReasonDenied])
	}
}

func TestSecretFilesNeverIndexed(t *testing.T) {
	root := t.TempDir()
	secrets := []string{".env", ".env.local", ".env.production", "server.pem", "tls.key", "id_rsa", "id_rsa.pub",
		"cert.p12", "credentials", "credentials.json", ".npmrc", ".pypirc", "secrets.yaml", "app/secrets.json"}
	for _, s := range secrets {
		write(t, root, s, "TOKEN=whatever\n")
	}
	write(t, root, "ok.go", "package ok\n")
	got, res := scanPaths(t, root)
	if len(got) != 1 || !got["ok.go"] {
		t.Fatalf("unexpected files: %v", got)
	}
	if res.Skipped[ReasonSecret] != len(secrets) {
		t.Errorf("secret skips = %d, want %d", res.Skipped[ReasonSecret], len(secrets))
	}
}

func TestRedaction(t *testing.T) {
	ghp := "ghp_" + strings.Repeat("a1B2c3", 6)
	cases := map[string]string{
		"aws":    "key = AKIAIOSFODNN7EXAMPLE end",
		"ghp":    "t: " + ghp,
		"pat":    "github_pat_" + strings.Repeat("A1b2C3d4", 4),
		"sk":     "OPENAI=sk-proj-" + strings.Repeat("x9", 15),
		"assign": `password = "hunter2hunter2hunter2"`,
		"json":   `{"secret": "abcdefghijklmnop1234"}`,
		"token":  "token: abcdefghijklmnop",
	}
	for name, in := range cases {
		out, changed := Redact(in)
		if !changed || !strings.Contains(out, "[REDACTED]") {
			t.Errorf("%s: not redacted: %q", name, out)
		}
		for _, leak := range []string{"AKIAIOSFODNN7EXAMPLE", ghp, "hunter2hunter2", "abcdefghijklmnop"} {
			if strings.Contains(out, leak) {
				t.Errorf("%s: leaked %s in %q", name, leak, out)
			}
		}
	}
	// Assignment redaction keeps the key name.
	out, _ := Redact(`password = "hunter2hunter2hunter2"`)
	if !strings.HasPrefix(out, `password = "`) {
		t.Errorf("key name lost: %q", out)
	}

	pk := "a\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\nDEF\n-----END RSA PRIVATE KEY-----\nb\n"
	out, changed := Redact(pk)
	if !changed || strings.Contains(out, "MIIabc") || strings.Count(out, "\n") != strings.Count(pk, "\n") {
		t.Errorf("private key block: %q", out)
	}
	if o, _ := Redact("-----BEGIN PRIVATE KEY-----\nSECRETDATA"); strings.Contains(o, "SECRETDATA") {
		t.Errorf("unterminated block leaked: %q", o)
	}

	// Ordinary code is untouched.
	for _, safe := range []string{"password := getPassword()", "token = short", "const x = 'sk-'", "tokenizer.encode(text)"} {
		if o, changed := Redact(safe); changed || o != safe {
			t.Errorf("false positive: %q -> %q", safe, o)
		}
	}
}

func TestSymlinkEscapeNotFollowed(t *testing.T) {
	outside := t.TempDir()
	write(t, outside, "secret.txt", "outside data\n")
	write(t, outside, "dir/inner.go", "package inner\n")
	root := t.TempDir()
	write(t, root, "ok.go", "package ok\n")
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(root, "link.txt")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "linkdir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "ok.go"), filepath.Join(root, "inroot.go")); err != nil {
		t.Fatal(err)
	}
	got, res := scanPaths(t, root)
	if len(got) != 1 || !got["ok.go"] {
		t.Fatalf("only ok.go expected, got %v", got)
	}
	if res.Skipped[ReasonSymlink] != 3 {
		t.Errorf("symlink skips = %d", res.Skipped[ReasonSymlink])
	}
}

func TestBinaryMinifiedAndSizeCaps(t *testing.T) {
	root := t.TempDir()
	write(t, root, "bin.dat", "ab\x00cd")
	write(t, root, "app.min.js", "var a=1;")
	write(t, root, "bundle.js", strings.Repeat("a", 3000)) // one 3000-char line
	write(t, root, "big.txt", strings.Repeat("x\n", MaxFileSize/2+10))
	write(t, root, "package-lock.json", strings.Repeat("{}\n", MaxFileSize/3+10))
	write(t, root, "empty.go", "")
	write(t, root, "edge.txt", strings.Repeat("y\n", MaxFileSize/2)) // exactly the cap
	write(t, root, "ok.go", "package ok\n")
	got, res := scanPaths(t, root)
	if len(got) != 2 || !got["ok.go"] || !got["edge.txt"] {
		t.Fatalf("unexpected: %v", got)
	}
	want := map[string]int{ReasonBinary: 1, ReasonMinified: 2, ReasonTooLarge: 1, ReasonLockfile: 1, ReasonEmpty: 1}
	for k, v := range want {
		if res.Skipped[k] != v {
			t.Errorf("%s = %d, want %d (%v)", k, res.Skipped[k], v, res.Skipped)
		}
	}
}

func TestFileCountCap(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < MaxFiles+5; i++ {
		write(t, root, fmt.Sprintf("d/f%05d.txt", i), "x\n")
	}
	got, res := scanPaths(t, root)
	if len(got) != MaxFiles || res.Skipped[ReasonFileLimit] != 5 {
		t.Fatalf("files=%d limit-skips=%d", len(got), res.Skipped[ReasonFileLimit])
	}
}

func lines(n int) string {
	var b strings.Builder
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, "line %d\n", i)
	}
	return b.String()
}

func TestChunkBoundariesAndOverlap(t *testing.T) {
	chunks := Chunk(lines(200))
	// 80-line chunks starting every 70 lines: 1-80, 71-150, 141-200.
	want := [][2]int{{1, 80}, {71, 150}, {141, 200}}
	if len(chunks) != len(want) {
		t.Fatalf("chunks = %d: %+v", len(chunks), chunks)
	}
	for i, w := range want {
		c := chunks[i]
		if c.Idx != i || c.StartLine != w[0] || c.EndLine != w[1] {
			t.Errorf("chunk %d = %d-%d (idx %d), want %v", i, c.StartLine, c.EndLine, c.Idx, w)
		}
		if !strings.HasPrefix(c.Content, fmt.Sprintf("line %d\n", w[0])) || !strings.HasSuffix(c.Content, fmt.Sprintf("line %d", w[1])) {
			t.Errorf("chunk %d content boundaries wrong", i)
		}
	}
	if got := Chunk(lines(5)); len(got) != 1 || got[0].StartLine != 1 || got[0].EndLine != 5 {
		t.Errorf("short file: %+v", got)
	}
	if Chunk("") != nil {
		t.Error("empty content should yield no chunks")
	}
}

func TestChunkLongLinesAndCharLimit(t *testing.T) {
	long := strings.Repeat("é", 9000) // multi-byte: 9000 chars
	content := "first\n" + long + "\nlast\n"
	chunks := Chunk(content)
	var rebuilt strings.Builder
	for _, c := range chunks {
		if utf8.RuneCountInString(c.Content) > ChunkMaxChar {
			t.Fatalf("chunk %d has %d chars", c.Idx, utf8.RuneCountInString(c.Content))
		}
		if !utf8.ValidString(c.Content) {
			t.Fatal("invalid utf-8")
		}
		rebuilt.WriteString(c.Content)
	}
	if strings.Count(rebuilt.String(), "é") < 9000 {
		t.Error("long line content lost")
	}
	if chunks[len(chunks)-1].EndLine != 3 || chunks[0].StartLine != 1 {
		t.Errorf("line range wrong: %+v", chunks)
	}

	// Many 100-char lines hit the 4000-char limit before 80 lines.
	var b strings.Builder
	for i := 0; i < 200; i++ {
		b.WriteString(strings.Repeat("z", 100) + "\n")
	}
	cs := Chunk(b.String())
	for i, c := range cs {
		if len(c.Content) > ChunkMaxChar {
			t.Fatalf("chunk %d too long: %d", i, len(c.Content))
		}
		if i > 0 && c.StartLine > cs[i-1].EndLine {
			t.Errorf("chunk %d has a gap", i)
		}
	}
	if cs[len(cs)-1].EndLine != 200 {
		t.Errorf("last chunk ends at %d", cs[len(cs)-1].EndLine)
	}
}

func TestLanguage(t *testing.T) {
	for in, want := range map[string]string{"a/b.go": "go", "x.TSX": "typescript", "Dockerfile": "dockerfile", "r.unknown": ""} {
		if got := Language(in); got != want {
			t.Errorf("Language(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRevision(t *testing.T) {
	root := t.TempDir()
	if Revision(root) != "" {
		t.Error("no repo should give empty revision")
	}
	sha := strings.Repeat("ab", 20)
	write(t, root, ".git/HEAD", "ref: refs/heads/main\n")
	write(t, root, ".git/refs/heads/main", sha+"\n")
	if got := Revision(root); got != sha {
		t.Errorf("loose ref: %q", got)
	}
	os.Remove(filepath.Join(root, ".git/refs/heads/main"))
	write(t, root, ".git/packed-refs", "# pack\n"+sha+" refs/heads/main\n")
	if got := Revision(root); got != sha {
		t.Errorf("packed ref: %q", got)
	}
	write(t, root, ".git/HEAD", sha+"\n")
	if got := Revision(root); got != sha {
		t.Errorf("detached: %q", got)
	}
	write(t, root, ".git/HEAD", "ref: refs/../../etc/passwd\n")
	if Revision(root) != "" {
		t.Error("traversal ref accepted")
	}
}

// fakeServer is an in-memory implementation of the index contract.
type fakeServer struct {
	mu        sync.Mutex
	files     map[string]string // path -> sha
	posts     int
	requests  []cloud.IndexUploadRequest
	maxFiles  int // answer 413 when a request carries more files (0: never)
	manifests int
	srv       *httptest.Server
}

func newFake(t *testing.T) (*fakeServer, *cloud.Client) {
	t.Helper()
	f := &fakeServer{files: map[string]string{}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer lf_live_test" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /api/projects/p1/index/manifest":
			f.manifests++
			if r.URL.Query().Get("source") != "local" {
				http.Error(w, "source", 400)
				return
			}
			var out []map[string]string
			for p, s := range f.files {
				out = append(out, map[string]string{"path": p, "sha256": s})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"files": out})
		case "POST /api/projects/p1/index/files":
			f.posts++
			var req cloud.IndexUploadRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), 400)
				return
			}
			if f.maxFiles > 0 && len(req.Files) > f.maxFiles {
				http.Error(w, "too big", http.StatusRequestEntityTooLarge)
				return
			}
			f.requests = append(f.requests, req)
			resp := cloud.IndexUploadResponse{Rejected: []cloud.IndexRejection{}}
			for _, file := range req.Files {
				f.files[file.Path] = file.SHA256
				resp.Accepted++
			}
			for _, p := range req.DeletePaths {
				if _, ok := f.files[p]; ok {
					delete(f.files, p)
					resp.Deleted++
				}
			}
			_ = json.NewEncoder(w).Encode(resp)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f, cloud.NewClient(f.srv.URL, "lf_live_test")
}

func sha(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func sync1(t *testing.T, c *cloud.Client, root string, opts Options) *Report {
	t.Helper()
	scan, err := Scan(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	opts.ProjectID = "p1"
	rep, err := Sync(context.Background(), c, scan, opts)
	if err != nil {
		t.Fatal(err)
	}
	return rep
}

func TestIncrementalManifestDiffAndDeletes(t *testing.T) {
	f, c := newFake(t)
	root := t.TempDir()
	write(t, root, "a.go", "package a\n")
	write(t, root, "b.go", "package b\n")
	write(t, root, ".env", "SECRET=1\n")

	rep := sync1(t, c, root, Options{Revision: "abc"})
	if rep.Uploaded != 2 || rep.Unchanged != 0 || rep.Deleted != 0 {
		t.Fatalf("first run: %+v", rep)
	}
	if f.requests[0].Source != "local" || f.requests[0].Revision != "abc" {
		t.Errorf("request meta: %+v", f.requests[0])
	}
	if f.files["a.go"] != sha("package a\n") {
		t.Error("sha256 must be of the original content")
	}

	// Nothing changed: no upload at all.
	posts := f.posts
	rep = sync1(t, c, root, Options{})
	if rep.Uploaded != 0 || rep.Unchanged != 2 || f.posts != posts {
		t.Fatalf("second run: %+v posts %d->%d", rep, posts, f.posts)
	}

	// Change a, delete b, add c.
	write(t, root, "a.go", "package a2\n")
	os.Remove(filepath.Join(root, "b.go"))
	write(t, root, "c.go", "package c\n")
	rep = sync1(t, c, root, Options{})
	if rep.Uploaded != 2 || rep.Deleted != 1 || rep.Unchanged != 0 {
		t.Fatalf("third run: %+v", rep)
	}
	if _, ok := f.files["b.go"]; ok || len(f.files) != 2 {
		t.Errorf("server files: %v", f.files)
	}
	last := f.requests[len(f.requests)-1]
	if len(last.DeletePaths) != 1 || last.DeletePaths[0] != "b.go" {
		t.Errorf("deletePaths: %+v", last)
	}
	for _, r := range f.requests {
		for _, file := range r.Files {
			if file.Path == ".env" {
				t.Fatal(".env was uploaded")
			}
		}
	}
}

func TestUploadedContentIsRedactedButHashIsOriginal(t *testing.T) {
	f, c := newFake(t)
	root := t.TempDir()
	orig := "const k = \"AKIAIOSFODNN7EXAMPLE\"\nfunc main() {}\n"
	write(t, root, "main.go", orig)
	rep := sync1(t, c, root, Options{})
	if rep.Redacted != 1 {
		t.Errorf("redacted = %d", rep.Redacted)
	}
	body, _ := json.Marshal(f.requests)
	if strings.Contains(string(body), "AKIAIOSFODNN7EXAMPLE") {
		t.Fatal("credential leaked in upload")
	}
	file := f.requests[0].Files[0]
	if file.SHA256 != sha(orig) || file.Language != "go" || file.Size != int64(len(orig)) {
		t.Errorf("file meta: %+v", file)
	}
}

func TestBatchSplitOn413(t *testing.T) {
	f, c := newFake(t)
	f.maxFiles = 3
	root := t.TempDir()
	for i := 0; i < 10; i++ {
		write(t, root, fmt.Sprintf("f%d.go", i), fmt.Sprintf("package f%d\n", i))
	}
	rep := sync1(t, c, root, Options{})
	if rep.Uploaded != 10 || len(rep.Rejected) != 0 {
		t.Fatalf("report: %+v", rep)
	}
	for _, r := range f.requests {
		if len(r.Files) > 3 {
			t.Fatalf("accepted batch of %d", len(r.Files))
		}
	}
	if len(f.files) != 10 {
		t.Errorf("server has %d files", len(f.files))
	}
}

func TestSingleFileTooLargeIsRejected(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			_, _ = w.Write([]byte(`{"files":[]}`))
			return
		}
		http.Error(w, "x", http.StatusRequestEntityTooLarge)
	}))
	defer srv.Close()
	root := t.TempDir()
	write(t, root, "a.go", "package a\n")
	rep := sync1(t, cloud.NewClient(srv.URL, "lf_live_test"), root, Options{})
	if len(rep.Rejected) != 1 || rep.Uploaded != 0 {
		t.Fatalf("report: %+v", rep)
	}
}

func TestBatchesRespectFileLimit(t *testing.T) {
	f, c := newFake(t)
	root := t.TempDir()
	for i := 0; i < MaxBatchFiles+30; i++ {
		write(t, root, fmt.Sprintf("f%03d.txt", i), fmt.Sprintf("n%d\n", i))
	}
	sync1(t, c, root, Options{})
	if f.posts != 2 || len(f.requests[0].Files) != MaxBatchFiles {
		t.Fatalf("posts=%d first=%d", f.posts, len(f.requests[0].Files))
	}
}

func TestUploadCap(t *testing.T) {
	f, c := newFake(t)
	root := t.TempDir()
	write(t, root, "a.txt", strings.Repeat("a", 600)+"\n")
	write(t, root, "b.txt", strings.Repeat("b", 600)+"\n")
	write(t, root, "c.txt", "tiny\n")
	rep := sync1(t, c, root, Options{MaxUploadBytes: 1000})
	if rep.Uploaded != 2 || rep.Skipped[ReasonUploadCap] != 1 {
		t.Fatalf("report: %+v", rep)
	}
	if _, ok := f.files["b.txt"]; ok {
		t.Error("b.txt should have been capped")
	}
	// A capped file is not deleted on the next run.
	rep = sync1(t, c, root, Options{MaxUploadBytes: 1000})
	if rep.Deleted != 0 {
		t.Errorf("deleted %d", rep.Deleted)
	}
}

func TestPreviewSendsNothing(t *testing.T) {
	f, c := newFake(t)
	root := t.TempDir()
	write(t, root, "a.go", "package a\n")
	scan, _ := Scan(context.Background(), root)
	rep, err := Sync(context.Background(), c, scan, Options{ProjectID: "p1", DryRun: true})
	if err != nil {
		t.Fatal(err)
	}
	if f.posts != 0 || len(rep.ToUpload) != 1 {
		t.Fatalf("posts=%d plan=%+v", f.posts, rep.ToUpload)
	}
}

func TestSafeRemotePathFilteredFromDeletes(t *testing.T) {
	scan := &ScanResult{Skipped: map[string]int{}}
	_, _, del := Plan(scan, []cloud.IndexManifestEntry{{Path: "../x"}, {Path: "/abs"}, {Path: "ok.go"}})
	if len(del) != 1 || del[0] != "ok.go" {
		t.Errorf("deletes: %v", del)
	}
}

func TestConsentStore(t *testing.T) {
	c := &Consent{Path: filepath.Join(t.TempDir(), "sub", "consent.json")}
	if c.Has("p1") {
		t.Fatal("unexpected consent")
	}
	if err := c.Grant("p1", "/tmp/x"); err != nil {
		t.Fatal(err)
	}
	if !c.Has("p1") || c.Has("p2") {
		t.Fatal("consent is per project")
	}
	_ = c.Revoke("p1")
	if c.Has("p1") {
		t.Fatal("revoke failed")
	}
}
