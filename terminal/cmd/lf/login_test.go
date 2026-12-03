package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

	"github.com/layerflow/terminal/internal/auth"
)

func logoutServer(t *testing.T, status int) (*[]string, string) {
	t.Helper()
	var auths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/auth/revoke" {
			auths = append(auths, r.Header.Get("Authorization"))
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{}`))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	return &auths, srv.URL
}

func logoutHome(t *testing.T, apiURL string) string {
	t.Helper()
	keyring.MockInit()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("LF_API_KEY", "")
	t.Setenv("LF_API_URL", apiURL)
	return home
}

func TestLogoutRevokesThenDeletesKey(t *testing.T) {
	auths, url := logoutServer(t, http.StatusOK)
	logoutHome(t, url)
	if err := auth.SetAPIKey("lf_live_stored"); err != nil {
		t.Fatal(err)
	}

	if err := performLogout(); err != nil {
		t.Fatal(err)
	}
	if len(*auths) != 1 || (*auths)[0] != "Bearer lf_live_stored" {
		t.Errorf("revoke calls = %v, want one with the stored key", *auths)
	}
	if k, err := auth.GetAPIKey(); err == nil && k != "" {
		t.Errorf("key still in keyring: %q", k)
	}
}

// Without a server-side revoke endpoint the local key is still deleted, both
// from the keyring and from the config-file fallback.
func TestLogoutDeletesLocalKeyWhenServerCannotRevoke(t *testing.T) {
	auths, url := logoutServer(t, http.StatusNotFound)
	home := logoutHome(t, url)
	cfgPath := filepath.Join(home, ".config", "layerflow", "config.yaml")
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, []byte("api_key: lf_live_infile\nmodel: m1\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := performLogout(); err != nil {
		t.Fatal(err)
	}
	if len(*auths) != 1 || (*auths)[0] != "Bearer lf_live_infile" {
		t.Errorf("revoke calls = %v", *auths)
	}
	data, _ := os.ReadFile(cfgPath)
	if strings.Contains(string(data), "lf_live_infile") || !strings.Contains(string(data), "m1") {
		t.Errorf("config after logout = %q", data)
	}
}

func TestDeviceLoginPrintsAbsoluteLink(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/auth/device":
			_, _ = w.Write([]byte(`{"device_code":"d","user_code":"XYZ","verification_uri":"/settings/devices","verification_uri_complete":"/settings/devices?code=XYZ","expires_in":300,"interval":1}`))
		case "/api/v1/auth/token":
			_, _ = w.Write([]byte(`{"access_token":"lf_live_new","token_type":"Bearer","expires_in":0}`))
		}
	}))
	defer srv.Close()
	var out bytes.Buffer
	flow := &auth.DeviceFlow{BaseURL: srv.URL, Sleep: func(context.Context, time.Duration) error { return nil }}
	key, err := deviceLogin(context.Background(), flow, &out)
	if err != nil || key != "lf_live_new" {
		t.Fatalf("deviceLogin = %q, %v", key, err)
	}
	if !strings.Contains(out.String(), srv.URL+"/settings/devices?code=XYZ") || !strings.Contains(out.String(), "XYZ") {
		t.Errorf("output = %q", out.String())
	}
}
