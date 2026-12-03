package remote

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

type result struct {
	ID       string
	Output   string `json:"output"`
	Finished bool   `json:"finished"`
	ExitCode *int   `json:"exit_code"`
	Error    string `json:"error"`
}

// commandServer hands out one command on poll and records results.
func commandServer(t *testing.T, cmd Command) (*Client, func() []result) {
	t.Helper()
	var mu sync.Mutex
	var results []result
	claimed := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer lf_live_test" {
			t.Errorf("Authorization = %q", r.Header.Get("Authorization"))
		}
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.URL.Path == "/api/v1/terminal/commands/poll":
			if claimed {
				_, _ = w.Write([]byte(`{"command":null}`))
				return
			}
			claimed = true
			_ = json.NewEncoder(w).Encode(map[string]any{"command": cmd})
		case strings.HasSuffix(r.URL.Path, "/result"):
			var res result
			_ = json.NewDecoder(r.Body).Decode(&res)
			res.ID = strings.Split(r.URL.Path, "/")[5]
			results = append(results, res)
			_, _ = w.Write([]byte(`{}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return NewClient(srv.URL, "lf_live_test"), func() []result {
		mu.Lock()
		defer mu.Unlock()
		return append([]result(nil), results...)
	}
}

func finalResult(t *testing.T, results []result) result {
	t.Helper()
	for _, r := range results {
		if r.Finished {
			return r
		}
	}
	t.Fatalf("no final result in %+v", results)
	return result{}
}

func TestRemoteCommandRunsOnlyAfterLocalConfirmation(t *testing.T) {
	dir := t.TempDir()
	cases := []struct {
		name    string
		confirm func(context.Context, *Command) bool
		runs    bool
	}{
		{"no confirm hook refuses", nil, false},
		{"user says no", func(context.Context, *Command) bool { return false }, false},
		{"user says yes", func(context.Context, *Command) bool { return true }, true},
	}
	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			marker := filepath.Join(dir, "marker"+string(rune('a'+i)))
			cmd := Command{ID: "cmd_1", Command: "echo hi > " + filepath.Base(marker), Cwd: dir, RequiresConfirmation: true}
			client, results := commandServer(t, cmd)

			var asked []*Command
			w := NewWorker(client, "dev_1")
			if c.confirm != nil {
				w.Confirm = func(ctx context.Context, got *Command) bool {
					asked = append(asked, got)
					return c.confirm(ctx, got)
				}
			}
			claimed, err := client.Claim(context.Background(), "dev_1")
			if err != nil || claimed == nil {
				t.Fatalf("Claim = %+v, %v", claimed, err)
			}
			w.handle(context.Background(), claimed)

			_, statErr := os.Stat(marker)
			if ran := statErr == nil; ran != c.runs {
				t.Fatalf("command ran = %v, want %v", ran, c.runs)
			}
			if c.confirm != nil && (len(asked) != 1 || asked[0].Command != cmd.Command || !asked[0].RequiresConfirmation) {
				t.Errorf("confirmation saw %+v", asked)
			}
			final := finalResult(t, results())
			if final.ID != "cmd_1" || final.ExitCode == nil {
				t.Fatalf("final result = %+v", final)
			}
			if c.runs && *final.ExitCode != 0 {
				t.Errorf("exit = %d, error %q", *final.ExitCode, final.Error)
			}
			if !c.runs && (*final.ExitCode != ExitDenied || !strings.Contains(final.Error, "denied")) {
				t.Errorf("refusal reported as %+v", final)
			}
		})
	}
}
