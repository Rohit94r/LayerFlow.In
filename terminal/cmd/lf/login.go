package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/layerflow/terminal/internal/auth"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
)

// performLogin authenticates the CLI. By default it asks for a pasted
// platform key (lf_live_...), which works on any terminal. --browser runs the
// device-code flow: approve the device in the web app and the CLI receives a
// key minted for it.
//
// There are two kinds of LayerFlow keys:
//   - Platform keys (lf_live_...) — LayerFlow-hosted, billed through your
//     plan. This is what the CLI uses.
//   - Private own keys (BYOK) — your own provider accounts, managed in the
//     dashboard (API Keys → Private own keys).
func performLogin(browser bool) error {
	cfg, err := config.Load("")
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}

	if browser && strings.TrimSpace(os.Getenv("LF_API_KEY")) == "" {
		ctx, stop := context.WithTimeout(context.Background(), 10*time.Minute)
		defer stop()
		key, err := deviceLogin(ctx, &auth.DeviceFlow{BaseURL: cloud.ResolveBaseURL(cfg)}, os.Stderr)
		if err != nil {
			return fmt.Errorf("browser login: %w (or run `lf login` and paste a platform key)", err)
		}
		return finishLogin(cfg, key)
	}

	key := strings.TrimSpace(os.Getenv("LF_API_KEY"))
	if key == "" {
		key = strings.TrimSpace(cfg.APIKey)
	}
	if key == "" {
		fmt.Print("Paste your LayerFlow platform key (lf_live_...): ")
		scanner := bufio.NewScanner(os.Stdin)
		if !scanner.Scan() {
			return errors.New("no API key entered")
		}
		key = strings.TrimSpace(scanner.Text())
	}
	return finishLogin(cfg, key)
}

// deviceLogin runs the device-code flow and returns the minted API key.
func deviceLogin(ctx context.Context, flow *auth.DeviceFlow, out io.Writer) (string, error) {
	dc, err := flow.Start(ctx)
	if err != nil {
		return "", err
	}
	link := dc.VerificationURIComplete
	if link == "" {
		link = dc.VerificationURI
	}
	fmt.Fprintf(out, "\nOpen this link and approve the device:\n  %s\n", link)
	fmt.Fprintf(out, "Code: %s\n\nWaiting for approval…\n", dc.UserCode)
	return flow.Wait(ctx, dc)
}

// finishLogin validates the platform key against the cloud and persists it to
// the OS keyring, falling back to the config file when the keyring is
// unavailable (headless shells, locked keychain, sandboxes).
func finishLogin(cfg *config.Config, key string) error {
	if !strings.HasPrefix(key, "lf_live_") {
		return errors.New("that does not look like a LayerFlow platform key (expected lf_live_…). Create one in the dashboard: API Keys → Platform keys")
	}
	baseURL := cloud.ResolveBaseURL(cfg)
	client := cloud.NewClient(baseURL, key)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	fmt.Printf("Checking key against %s…\n", baseURL)
	if err := client.Validate(ctx); err != nil {
		if errors.Is(err, cloud.ErrInvalidKey) {
			return errors.New("that platform key was rejected. Generate one in the dashboard: API Keys → Platform keys")
		}
		return fmt.Errorf("could not reach LayerFlow: %w", err)
	}

	if err := auth.SetAPIKey(key); err != nil {
		if ferr := storeAPIKeyInConfig(cfg, key); ferr != nil {
			return fmt.Errorf("store API key (keyring and config both failed): %v; keyring error: %w", ferr, err)
		}
		fmt.Println("Authenticated. Platform key stored in config file (OS keyring unavailable).")
	} else {
		fmt.Println("Authenticated. Platform key stored securely in your OS keyring.")
	}
	fmt.Println("Get started: lf link (or lf init) in a project folder, then lf")
	return nil
}

// storeAPIKeyInConfig persists the API key into the user config file so it
// survives restart when the OS keyring is not available.
func storeAPIKeyInConfig(cfg *config.Config, key string) error {
	if err := cfg.SetAPIKey(key); err != nil {
		return err
	}
	return cfg.Save()
}

// performLogout revokes the stored key on the server, then deletes it from
// the keyring and the config file. The local copy is deleted even when the
// server cannot revoke it.
func performLogout() error {
	cfg, err := config.Load("")
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	key := storedAPIKey(cfg)
	if key != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		fmt.Println(revokeMessage(cloud.NewClient(cloud.ResolveBaseURL(cfg), key).RevokeKey(ctx)))
	}
	if err := auth.ClearAPIKey(); err != nil {
		return fmt.Errorf("logout: %w", err)
	}
	if err := config.ClearAPIKey(); err != nil {
		return fmt.Errorf("logout: %w", err)
	}
	if strings.TrimSpace(os.Getenv("LF_API_KEY")) != "" {
		fmt.Println("LF_API_KEY is set in this shell and was not touched; unset it to stop using that key.")
	}
	fmt.Println("Logged out.")
	return nil
}

// storedAPIKey is the key `lf login` saved (keyring, else config file) — not
// LF_API_KEY, which logout does not own.
func storedAPIKey(cfg *config.Config) string {
	if k, err := auth.GetAPIKey(); err == nil && strings.TrimSpace(k) != "" {
		return strings.TrimSpace(k)
	}
	return strings.TrimSpace(cfg.APIKey)
}

func revokeMessage(err error) string {
	switch {
	case err == nil:
		return "Revoked the key on the server."
	case errors.Is(err, cloud.ErrRevokeUnsupported):
		return "This server cannot revoke keys from the CLI yet — revoke it in the dashboard (API Keys). Deleting the local copy."
	default:
		return fmt.Sprintf("Could not revoke the key on the server (%v) — revoke it in the dashboard (API Keys). Deleting the local copy.", err)
	}
}
