package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/repoindex"
)

type indexFake struct {
	posts, gets, deletes atomic.Int32
	uploaded             []string
}

func indexServer(t *testing.T) (*indexFake, *cloud.Client) {
	t.Helper()
	f := &indexFake{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/projects/p1/index/manifest":
			f.gets.Add(1)
			_, _ = w.Write([]byte(`{"files":[]}`))
		case "POST /api/projects/p1/index/files":
			f.posts.Add(1)
			var req cloud.IndexUploadRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			for _, file := range req.Files {
				f.uploaded = append(f.uploaded, file.Path)
			}
			_ = json.NewEncoder(w).Encode(cloud.IndexUploadResponse{Accepted: len(req.Files), Rejected: []cloud.IndexRejection{}})
		case "GET /api/projects/p1/index/status":
			_, _ = w.Write([]byte(`{"local":{"files":3,"chunks":7,"lastIndexedAt":"2026-01-01T00:00:00Z","revision":"abcdef1234567890"},"github":{"files":0,"chunks":0},"embeddingPending":0}`))
		case "DELETE /api/projects/p1/index":
			if r.URL.Query().Get("source") != "local" {
				http.Error(w, "source", 400)
				return
			}
			f.deletes.Add(1)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return f, cloud.NewClient(srv.URL, "lf_live_test")
}

func indexProject(t *testing.T) string {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.go"), []byte("package a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("K=v\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return root
}

func newParams(t *testing.T, c *cloud.Client, root, stdin string) (indexParams, *bytes.Buffer, *repoindex.Consent) {
	out := &bytes.Buffer{}
	consent := &repoindex.Consent{Path: filepath.Join(t.TempDir(), "consent.json")}
	return indexParams{
		root: root, projectID: "p1", api: c, consent: consent,
		in: strings.NewReader(stdin), out: out,
	}, out, consent
}

func TestIndexRequiresConsent(t *testing.T) {
	f, c := indexServer(t)
	p, out, consent := newParams(t, c, indexProject(t), "")
	err := runIndex(context.Background(), p)
	if err == nil || f.posts.Load() != 0 || consent.Has("p1") {
		t.Fatalf("no consent must send nothing: err=%v posts=%d", err, f.posts.Load())
	}
	if !strings.Contains(out.String(), "1 files") || !strings.Contains(out.String(), "secret-file") {
		t.Errorf("preview missing counts/categories:\n%s", out)
	}

	// Answering "n" declines.
	p, _, consent = newParams(t, c, indexProject(t), "n\n")
	if err := runIndex(context.Background(), p); !errors.Is(err, errIndexDeclined) || f.posts.Load() != 0 || consent.Has("p1") {
		t.Fatalf("decline: err=%v posts=%d", err, f.posts.Load())
	}
}

func TestIndexConsentYesThenRemembered(t *testing.T) {
	f, c := indexServer(t)
	root := indexProject(t)
	p, out, consent := newParams(t, c, root, "y\n")
	if err := runIndex(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	if f.posts.Load() != 1 || len(f.uploaded) != 1 || f.uploaded[0] != "a.go" || !consent.Has("p1") {
		t.Fatalf("posts=%d uploaded=%v", f.posts.Load(), f.uploaded)
	}
	if !strings.Contains(out.String(), "scanned 2 · uploaded 1 · skipped 1 · unchanged 0 · deleted 0 · rejected 0") {
		t.Errorf("counts line missing:\n%s", out)
	}

	// Second run needs no prompt (stdin empty).
	p.in = strings.NewReader("")
	if err := runIndex(context.Background(), p); err != nil {
		t.Fatal(err)
	}
}

func TestIndexYesFlagSkipsPrompt(t *testing.T) {
	f, c := indexServer(t)
	p, _, consent := newParams(t, c, indexProject(t), "")
	p.yes = true
	if err := runIndex(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	if f.posts.Load() != 1 || !consent.Has("p1") {
		t.Fatalf("posts=%d", f.posts.Load())
	}
}

func TestIndexDryRunSendsNothing(t *testing.T) {
	f, c := indexServer(t)
	p, out, consent := newParams(t, c, indexProject(t), "")
	p.dryRun = true
	if err := runIndex(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	if f.posts.Load() != 0 || consent.Has("p1") {
		t.Fatalf("dry run uploaded or stored consent: posts=%d", f.posts.Load())
	}
	s := out.String()
	if !strings.Contains(s, "send") || !strings.Contains(s, "a.go") || strings.Contains(s, "send    4 B      .env") {
		t.Errorf("dry-run listing:\n%s", s)
	}
}

func TestIndexStatusAndClear(t *testing.T) {
	f, c := indexServer(t)
	p, out, _ := newParams(t, c, t.TempDir(), "")
	if err := runIndexStatus(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "3 files, 7 chunks") || !strings.Contains(out.String(), "abcdef123456") {
		t.Errorf("status:\n%s", out)
	}
	if err := runIndexClear(context.Background(), p); err != nil || f.deletes.Load() != 1 {
		t.Fatalf("clear: %v deletes=%d", err, f.deletes.Load())
	}
}

func TestIndexAutoConfigFlag(t *testing.T) {
	var cfg config.Config
	if !cfg.AutoIndex() {
		t.Error("auto defaults to on")
	}
	off := false
	cfg.Index.Auto = &off
	if cfg.AutoIndex() {
		t.Error("index.auto: false must disable")
	}
}

func TestOfferIndexRespectsAutoFalse(t *testing.T) {
	f, c := indexServer(t)
	off := false
	cfg := &config.Config{Index: config.IndexConfig{Auto: &off}}
	var out bytes.Buffer
	offerIndex(context.Background(), c, cfg, indexProject(t), "p1", strings.NewReader("y\n"), &out)
	if f.posts.Load() != 0 || f.gets.Load() != 0 || out.Len() != 0 {
		t.Fatalf("auto=false must not scan or prompt: %q", out.String())
	}
}
