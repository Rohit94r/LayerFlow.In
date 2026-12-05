// Package auth stores the workspace API key in the OS keyring and runs the
// browser device-code login against the LayerFlow API.
package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/zalando/go-keyring"
)

const (
	keyringService = "layerflow-lf"
	keyringAPIKey  = "api-key"
	// keyringLegacy held the refresh token of an older login flow; logout
	// still clears it.
	keyringLegacy = "default"

	// ClientID identifies the CLI to the device flow.
	ClientID = "layerflow-lf-cli"

	defaultInterval = 5 * time.Second
	slowDownStep    = 5 * time.Second
)

// errKeyringDisabled is what the keyring calls return when LF_NO_KEYRING is
// set; callers treat it like any unusable keyring and use the config file.
var errKeyringDisabled = errors.New("OS keyring disabled by LF_NO_KEYRING")

// keyringDisabled reports LF_NO_KEYRING=1 (CI, containers, tests): never touch
// the OS keyring, keep the key in the config file instead.
func keyringDisabled() bool {
	v := strings.TrimSpace(os.Getenv("LF_NO_KEYRING"))
	return v != "" && v != "0" && !strings.EqualFold(v, "false")
}

// GetAPIKey returns the stored workspace API key (lf_live_...), if any.
func GetAPIKey() (string, error) {
	if keyringDisabled() {
		return "", errKeyringDisabled
	}
	return keyring.Get(keyringService, keyringAPIKey)
}

// SetAPIKey stores the workspace API key in the OS keyring.
func SetAPIKey(key string) error {
	if keyringDisabled() {
		return errKeyringDisabled
	}
	return keyring.Set(keyringService, keyringAPIKey, key)
}

// ClearAPIKey removes the stored API key (and any legacy refresh token).
// A key that was never stored is not an error, and neither is a machine with
// no usable keyring (headless Linux without D-Bus): `lf login` stored the key
// in the config file there, so there is nothing in a keyring to remove.
func ClearAPIKey() error {
	if keyringDisabled() {
		return nil
	}
	if _, err := keyring.Get(keyringService, keyringAPIKey); err != nil && !errors.Is(err, keyring.ErrNotFound) {
		return nil
	}
	_ = keyring.Delete(keyringService, keyringLegacy)
	if err := keyring.Delete(keyringService, keyringAPIKey); err != nil && !errors.Is(err, keyring.ErrNotFound) {
		return err
	}
	return nil
}

// Device-flow outcomes the caller may want to tell apart.
var (
	ErrDenied  = errors.New("the login request was denied in the browser")
	ErrExpired = errors.New("the login code expired before it was approved")
)

// DeviceCode is the server's answer to POST /api/v1/auth/device.
type DeviceCode struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

// DeviceFlow runs the device-code login of apps/api/src/routes/auth/device.ts:
// request a code, show the approval link, poll /token until the user approves
// in the browser, and return the workspace API key the server mints.
type DeviceFlow struct {
	BaseURL string       // LayerFlow API base, e.g. https://layerflow.dev
	HTTP    *http.Client // nil: a client with a 30s timeout
	// Sleep waits between polls; nil uses a timer. Tests make it instant.
	Sleep func(ctx context.Context, d time.Duration) error
}

// Start requests a device code. Relative verification links (the server
// builds them from the request's Origin, which the CLI does not send) are
// resolved against BaseURL.
func (f *DeviceFlow) Start(ctx context.Context) (*DeviceCode, error) {
	var dc DeviceCode
	status, body, err := f.post(ctx, "/api/v1/auth/device", url.Values{"client_id": {ClientID}})
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("device login returned %d: %s", status, body)
	}
	if err := json.Unmarshal(body, &dc); err != nil || dc.DeviceCode == "" {
		return nil, fmt.Errorf("unexpected device login response: %s", body)
	}
	dc.VerificationURI = f.absolute(dc.VerificationURI)
	dc.VerificationURIComplete = f.absolute(dc.VerificationURIComplete)
	return &dc, nil
}

// Wait polls until the code is approved, denied or expired, and returns the
// API key.
func (f *DeviceFlow) Wait(ctx context.Context, dc *DeviceCode) (string, error) {
	interval := time.Duration(dc.Interval) * time.Second
	if interval <= 0 {
		interval = defaultInterval
	}
	expiresIn := time.Duration(dc.ExpiresIn) * time.Second
	if expiresIn <= 0 {
		expiresIn = 5 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, expiresIn)
	defer cancel()

	form := url.Values{
		"grant_type":  {"urn:ietf:params:oauth:grant-type:device_code"},
		"device_code": {dc.DeviceCode},
		"client_id":   {ClientID},
	}
	for {
		if err := f.sleep(ctx, interval); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return "", ErrExpired
			}
			return "", err
		}
		status, body, err := f.post(ctx, "/api/v1/auth/token", form)
		if err != nil {
			if ctx.Err() != nil {
				continue // the next sleep reports expiry/cancel
			}
			return "", err
		}
		var tok struct {
			AccessToken string `json:"access_token"`
			Error       string `json:"error"`
		}
		_ = json.Unmarshal(body, &tok)

		switch {
		case status == http.StatusOK && tok.AccessToken != "":
			return tok.AccessToken, nil
		case tok.Error == "authorization_pending":
		case tok.Error == "slow_down":
			interval += slowDownStep
		case tok.Error == "access_denied" || status == http.StatusForbidden:
			return "", ErrDenied
		case tok.Error == "expired" || tok.Error == "expired_token":
			return "", ErrExpired
		default:
			return "", fmt.Errorf("device login poll returned %d: %s", status, body)
		}
	}
}

func (f *DeviceFlow) post(ctx context.Context, path string, form url.Values) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(f.BaseURL, "/")+path, strings.NewReader(form.Encode()))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	client := f.HTTP
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, body, err
}

func (f *DeviceFlow) absolute(link string) string {
	if link == "" {
		return ""
	}
	u, err := url.Parse(link)
	if err != nil || u.IsAbs() {
		return link
	}
	base, err := url.Parse(strings.TrimRight(f.BaseURL, "/") + "/")
	if err != nil {
		return link
	}
	return base.ResolveReference(u).String()
}

func (f *DeviceFlow) sleep(ctx context.Context, d time.Duration) error {
	if f.Sleep != nil {
		return f.Sleep(ctx, d)
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
