package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/link"
)

func projectServer(t *testing.T) (*cloud.Client, *map[string]any) {
	t.Helper()
	created := map[string]any{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/projects":
			fmt.Fprint(w, `{"projects":[
				{"id":"proj_a","workspaceId":"ws_1","name":"Alpha","status":"active"},
				{"id":"proj_b","workspaceId":"ws_1","name":"Beta","status":"active"}]}`)
		case "POST /api/projects/quick":
			_ = json.NewDecoder(r.Body).Decode(&created)
			fmt.Fprintf(w, `{"project":{"id":"proj_new","workspaceId":"ws_1","name":%q,"status":"active"}}`, created["name"])
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return cloud.NewClient(srv.URL, "lf_live_test"), &created
}

func TestLinkProjectByID(t *testing.T) {
	c, _ := projectServer(t)
	dir := t.TempDir()
	l, err := linkProject(context.Background(), c, dir, "proj_b", strings.NewReader(""), &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if l.ProjectID != "proj_b" || l.WorkspaceID != "ws_1" || l.Name != "Beta" || l.LinkedAt == "" {
		t.Errorf("link = %+v", l)
	}
	if got, err := link.Read(dir); err != nil || got.ProjectID != "proj_b" {
		t.Errorf("project.json = %+v, %v", got, err)
	}
}

func TestLinkProjectInteractivePick(t *testing.T) {
	c, _ := projectServer(t)
	dir := t.TempDir()
	var out bytes.Buffer
	l, err := linkProject(context.Background(), c, dir, "", strings.NewReader("1\n"), &out)
	if err != nil {
		t.Fatal(err)
	}
	if l.ProjectID != "proj_a" {
		t.Errorf("picked %+v, want proj_a", l)
	}
	if !strings.Contains(out.String(), "Alpha") || !strings.Contains(out.String(), "Beta") {
		t.Errorf("picker did not list projects: %q", out.String())
	}
	if _, err := linkProject(context.Background(), c, t.TempDir(), "", strings.NewReader("9\n"), &bytes.Buffer{}); err == nil {
		t.Error("out-of-range choice accepted")
	}
}

func TestLinkProjectUnknownID(t *testing.T) {
	c, _ := projectServer(t)
	dir := t.TempDir()
	if _, err := linkProject(context.Background(), c, dir, "proj_missing", strings.NewReader(""), &bytes.Buffer{}); err == nil {
		t.Fatal("unknown project id accepted")
	}
	if _, err := link.Read(dir); err == nil {
		t.Error("a failed link still wrote project.json")
	}
}

func TestInitProjectCreatesAndLinks(t *testing.T) {
	c, created := projectServer(t)
	dir := t.TempDir()
	l, err := initProject(context.Background(), c, dir, "My App", "", "Build a todo app", false)
	if err != nil {
		t.Fatal(err)
	}
	if l.ProjectID != "proj_new" || l.Name != "My App" {
		t.Errorf("link = %+v", l)
	}
	if (*created)["brief"] != "Build a todo app" {
		t.Errorf("quick-create body = %v", *created)
	}
	if _, err := initProject(context.Background(), c, dir, "Again", "", "", false); err == nil {
		t.Error("init over an existing link should need --force")
	}
	if _, err := initProject(context.Background(), c, dir, "Again", "", "", true); err != nil {
		t.Errorf("init --force: %v", err)
	}
}
