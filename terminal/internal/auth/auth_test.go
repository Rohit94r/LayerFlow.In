package auth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

// deviceServer mimics apps/api/src/routes/auth/device.ts: form bodies,
// 400 {error: authorization_pending} while waiting, then the scripted answer.
func deviceServer(t *testing.T, answers ...func(w http.ResponseWriter)) *httptest.Server {
	t.Helper()
	var mu sync.Mutex
	polls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Errorf("parse form: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/auth/device":
			if r.PostForm.Get("client_id") != ClientID {
				t.Errorf("client_id = %q", r.PostForm.Get("client_id"))
			}
			// No Origin header from the CLI, so the server's links are relative.
			fmt.Fprint(w, `{"device_code":"dev123","user_code":"ABC123","verification_uri":"/settings/devices",
				"verification_uri_complete":"/settings/devices?code=ABC123","expires_in":300,"interval":5}`)
		case "/api/v1/auth/token":
			if r.PostForm.Get("device_code") != "dev123" {
				t.Errorf("device_code = %q", r.PostForm.Get("device_code"))
			}
			mu.Lock()
			n := polls
			polls++
			mu.Unlock()
			if n < len(answers) {
				answers[n](w)
				return
			}
			t.Errorf("unexpected poll #%d", n+1)
			w.WriteHeader(http.StatusInternalServerError)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func reply(status int, body string) func(w http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		w.WriteHeader(status)
		fmt.Fprint(w, body)
	}
}

var pending = reply(http.StatusBadRequest, `{"error":"authorization_pending","error_description":"User has not yet approved"}`)

func instant(waits *[]time.Duration) func(context.Context, time.Duration) error {
	return func(ctx context.Context, d time.Duration) error {
		*waits = append(*waits, d)
		return ctx.Err()
	}
}

func TestDeviceFlowWaitsForApproval(t *testing.T) {
	srv := deviceServer(t,
		pending,
		reply(http.StatusBadRequest, `{"error":"slow_down"}`),
		pending,
		reply(http.StatusOK, `{"access_token":"lf_live_minted","token_type":"Bearer","expires_in":0}`),
	)
	var waits []time.Duration
	flow := &DeviceFlow{BaseURL: srv.URL, Sleep: instant(&waits)}

	dc, err := flow.Start(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if dc.VerificationURIComplete != srv.URL+"/settings/devices?code=ABC123" || dc.UserCode != "ABC123" {
		t.Errorf("device code = %+v (links must be absolute)", dc)
	}
	key, err := flow.Wait(context.Background(), dc)
	if err != nil || key != "lf_live_minted" {
		t.Fatalf("Wait = %q, %v", key, err)
	}
	want := []time.Duration{5 * time.Second, 5 * time.Second, 10 * time.Second, 10 * time.Second}
	if fmt.Sprint(waits) != fmt.Sprint(want) {
		t.Errorf("poll waits = %v, want %v (slow_down adds 5s)", waits, want)
	}
}

func TestDeviceFlowDeniedAndExpired(t *testing.T) {
	cases := []struct {
		name   string
		answer func(http.ResponseWriter)
		want   error
	}{
		{"denied", reply(http.StatusForbidden, `{"error":"access_denied"}`), ErrDenied},
		{"expired", reply(http.StatusBadRequest, `{"error":"expired","error_description":"Device code expired or not found"}`), ErrExpired},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv := deviceServer(t, pending, c.answer)
			var waits []time.Duration
			flow := &DeviceFlow{BaseURL: srv.URL, Sleep: instant(&waits)}
			dc, err := flow.Start(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if _, err := flow.Wait(context.Background(), dc); !errors.Is(err, c.want) {
				t.Errorf("Wait error = %v, want %v", err, c.want)
			}
		})
	}
}

func TestDeviceFlowGivesUpAtExpiry(t *testing.T) {
	flow := &DeviceFlow{BaseURL: "http://127.0.0.1:0"}
	dc := &DeviceCode{DeviceCode: "x", ExpiresIn: 1, Interval: 5}
	start := time.Now()
	if _, err := flow.Wait(context.Background(), dc); !errors.Is(err, ErrExpired) {
		t.Errorf("Wait error = %v, want ErrExpired", err)
	}
	if time.Since(start) > 3*time.Second {
		t.Error("Wait slept past the code's expiry")
	}
}

func TestClearAPIKeyWithoutUsableKeyring(t *testing.T) {
	// Headless Linux: the keyring backend is missing (no D-Bus). Logout must
	// still succeed; the key lived in the config file.
	keyring.MockInitWithError(errors.New(`exec: "dbus-launch": executable file not found in $PATH`))
	defer keyring.MockInit()
	if err := ClearAPIKey(); err != nil {
		t.Fatalf("ClearAPIKey with no keyring: %v", err)
	}
}

func TestLFNoKeyringNeverTouchesTheKeyring(t *testing.T) {
	keyring.MockInit()
	t.Setenv("LF_NO_KEYRING", "1")
	if err := SetAPIKey("lf_live_x"); !errors.Is(err, errKeyringDisabled) {
		t.Fatalf("SetAPIKey = %v, want errKeyringDisabled so login falls back to the config file", err)
	}
	if _, err := GetAPIKey(); err == nil {
		t.Fatal("GetAPIKey must not read the keyring when disabled")
	}
	if err := ClearAPIKey(); err != nil {
		t.Fatalf("ClearAPIKey = %v", err)
	}
	t.Setenv("LF_NO_KEYRING", "")
	if err := SetAPIKey("lf_live_x"); err != nil {
		t.Fatalf("keyring works again when unset: %v", err)
	}
}

func TestClearAPIKeyRemovesStoredKey(t *testing.T) {
	keyring.MockInit()
	if err := SetAPIKey("lf_live_test"); err != nil {
		t.Fatal(err)
	}
	if err := ClearAPIKey(); err != nil {
		t.Fatal(err)
	}
	if _, err := GetAPIKey(); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("key still stored: %v", err)
	}
}
