package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestToolCallAccumulatorKeepsParallelCallsApart(t *testing.T) {
	var a toolCallAccumulator
	// Proper OpenAI stream: id+name first, arguments later, keyed by index.
	a.add(0, "c1", "read_file", "")
	a.add(1, "c2", "grep", "")
	a.add(0, "", "", `{"path":`)
	a.add(1, "", "", `{"pattern":"x"}`)
	a.add(0, "", "", `"a.go"}`)
	// A gateway that drops `index` (decodes as 0) but sends a new id.
	a.add(0, "c3", "list_dir", `{}`)
	got := a.done()
	if len(got) != 3 {
		t.Fatalf("calls = %+v", got)
	}
	if got[0].ID != "c1" || got[0].Function.Arguments != `{"path":"a.go"}` {
		t.Errorf("call 0 = %+v", got[0])
	}
	if got[1].ID != "c2" || got[1].Function.Arguments != `{"pattern":"x"}` {
		t.Errorf("call 1 = %+v", got[1])
	}
	if got[2].ID != "c3" || got[2].Function.Name != "list_dir" {
		t.Errorf("call 2 = %+v", got[2])
	}
}

func TestProjectEndpoints(t *testing.T) {
	var quickBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer lf_live_k" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /api/projects":
			fmt.Fprint(w, `{"projects":[{"id":"proj_1","workspaceId":"ws_1","name":"Demo","description":null,"status":"active"}]}`)
		case "POST /api/projects/quick":
			_ = json.NewDecoder(r.Body).Decode(&quickBody)
			w.WriteHeader(http.StatusCreated)
			fmt.Fprint(w, `{"project":{"id":"proj_2","workspaceId":"ws_1","name":"New","status":"active"}}`)
		case "GET /api/projects/proj_1/context":
			fmt.Fprint(w, `{"project":{"id":"proj_1","workspaceId":"ws_1","name":"Demo","brief":"Build it"},"memories":[],"chats":[],"agentRuns":[],"agents":[],"usage":{"monthSpendMicro":1500000},"contextText":"# Demo\nBuild it"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "lf_live_k")
	ctx := context.Background()

	projects, err := c.ListProjects(ctx)
	if err != nil || len(projects) != 1 || projects[0].ID != "proj_1" || projects[0].WorkspaceID != "ws_1" {
		t.Fatalf("ListProjects = %+v, %v", projects, err)
	}
	p, err := c.QuickCreateProject(ctx, "New", "", "the brief")
	if err != nil || p.ID != "proj_2" {
		t.Fatalf("QuickCreateProject = %+v, %v", p, err)
	}
	if quickBody["name"] != "New" || quickBody["brief"] != "the brief" {
		t.Errorf("quick body = %v", quickBody)
	}
	if _, ok := quickBody["description"]; ok {
		t.Errorf("empty description should be omitted: %v", quickBody)
	}
	pc, err := c.GetProjectContext(ctx, "proj_1")
	if err != nil || pc.ContextText != "# Demo\nBuild it" || pc.Project.Name != "Demo" || pc.Usage.MonthSpendMicro != 1500000 {
		t.Fatalf("GetProjectContext = %+v, %v", pc, err)
	}
	if _, err := c.GetProjectContext(ctx, "proj_missing"); !errors.Is(err, ErrNotFound) {
		t.Errorf("missing project err = %v", err)
	}
	if _, err := NewClient(srv.URL, "bad").ListProjects(ctx); !errors.Is(err, ErrInvalidKey) {
		t.Errorf("bad key err = %v", err)
	}
}

func TestRevokeKey(t *testing.T) {
	var revoked string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/auth/revoke" {
			revoked = r.Header.Get("Authorization")
			fmt.Fprint(w, `{"revoked":true}`)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	if err := NewClient(srv.URL, "lf_live_k").RevokeKey(context.Background()); err != nil {
		t.Fatal(err)
	}
	if revoked != "Bearer lf_live_k" {
		t.Errorf("revoke sent %q", revoked)
	}

	old := httptest.NewServer(http.NotFoundHandler())
	defer old.Close()
	if err := NewClient(old.URL, "k").RevokeKey(context.Background()); !errors.Is(err, ErrRevokeUnsupported) {
		t.Errorf("err = %v, want ErrRevokeUnsupported", err)
	}
}
