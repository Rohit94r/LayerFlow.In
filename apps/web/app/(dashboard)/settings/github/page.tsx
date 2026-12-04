"use client";

import { useEffect, useState } from "react";
import type { GithubIntegrationStatus } from "@layerflow/contracts";
import { AlertTriangle, Check, Github, Loader2, ShieldCheck, Trash2, X } from "@/components/ui/icons";
import { SectionIntro } from "@/components/shared/page-header";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { agentsService } from "@/lib/services/agents";

/**
 * Settings → GitHub: the workspace's read-only token for cloud agents.
 *
 * The token field is write-only. It is sent once, validated by the API
 * against GitHub, encrypted, and never shown again: this page only ever
 * renders the login, the last four characters and the permissions the API
 * measured. Owners and admins can connect or remove it; the API refuses
 * everyone else.
 */
export default function GithubSettingsPage() {
  const [status, setStatus] = useState<GithubIntegrationStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [testRepo, setTestRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    agentsService
      .githubStatus()
      .then((s) => setStatus(s))
      .catch((err) => setLoadError(err instanceof Error ? err.message : "Could not load the GitHub status."));
  }, []);

  async function connect() {
    if (busy || !token.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const next = await agentsService.saveGithubToken({
        token: token.trim(),
        testRepo: testRepo.trim() || null,
      });
      setStatus(next);
      setToken("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the token.");
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setStatus(await agentsService.disconnectGithub());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the token.");
    } finally {
      setBusy(false);
    }
  }

  const required = status?.requiredPermissions ?? [];

  return (
    <div className="max-w-3xl space-y-6">
      <SectionIntro
        title="GitHub"
        description="Read-only access for cloud agents: issues, pull requests, CI runs, files and Dependabot alerts of the repository bound to each project. Agents never write to GitHub."
      />

      {loadError ? (
        <p className="flex items-center gap-2 text-sm text-danger" role="alert">
          <AlertTriangle className="h-3.5 w-3.5" /> {loadError}
        </p>
      ) : null}

      <Panel>
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <Github className="h-4 w-4 text-brand" />
              Connection
            </span>
          }
          description="One token per workspace. Bind a repository to a project from the agent form."
        />
        <PanelBody>
          {status === null && !loadError ? (
            <p className="flex items-center gap-2 text-sm text-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
            </p>
          ) : status?.connected ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-semibold text-ink">
                    Connected as {status.login}
                    <Badge tone="mint">Read-only</Badge>
                  </p>
                  <p className="mt-1 text-xs text-muted">
                    Token ending …{status.tokenHint}
                    {status.testedRepo ? <> · tested on {status.testedRepo}</> : null}
                    {status.tokenExpiresAt ? <> · expires {new Date(status.tokenExpiresAt).toLocaleDateString()}</> : null}
                  </p>
                </div>
                <Button
                  variant="danger"
                  size="sm"
                  onClick={disconnect}
                  disabled={busy}
                  icon={busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                >
                  Disconnect
                </Button>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {required.map((p) => {
                  const ok = status.permissions[p.key];
                  return (
                    <div key={p.key} className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs">
                      {ok ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <X className="h-3.5 w-3.5 text-amber-400" />}
                      <span className={ok ? "text-ink" : "text-muted"}>{p.label}</span>
                    </div>
                  );
                })}
              </div>
              <p className="text-[11px] text-faint">
                Measured against {status.testedRepo ?? "the test repository"} when the token was saved. A missing
                permission only disables the tool that needs it. To change the token, paste a new one below.
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted">Not connected. Repository and Dependency monitors need a token.</p>
          )}

          <div className="mt-5 space-y-3 border-t border-border pt-5">
            <Field
              label={status?.connected ? "Replace the token" : "Fine-grained personal access token"}
              hint="Starts with github_pat_. Stored encrypted; it is never shown again or sent to the browser."
            >
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                aria-label="GitHub token"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="github_pat_…"
                className="font-mono"
              />
            </Field>
            <Field label="Repository to test against" hint='Optional, "owner/name". Defaults to the first repository the token can see.'>
              <Input
                aria-label="Test repository"
                value={testRepo}
                onChange={(e) => setTestRepo(e.target.value)}
                placeholder="acme/web"
              />
            </Field>
            <Button
              onClick={connect}
              disabled={busy || !token.trim()}
              icon={busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Github className="h-4 w-4" />}
            >
              {busy ? "Checking with GitHub…" : status?.connected ? "Replace token" : "Connect"}
            </Button>
            {error ? (
              <p className="flex items-center gap-2 text-sm text-danger" role="alert">
                <AlertTriangle className="h-3.5 w-3.5" /> {error}
              </p>
            ) : null}
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-brand" />
              Creating the token
            </span>
          }
          description="GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token."
        />
        <PanelBody>
          <ol className="list-decimal space-y-1.5 pl-5 text-sm text-muted">
            <li>Resource owner: the account or organisation that owns the repositories.</li>
            <li>Repository access: “Only select repositories”, and pick the ones your agents should read.</li>
            <li>
              Repository permissions, all <span className="font-semibold text-ink">Read-only</span>:
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {(required.length
                  ? required.map((p) => p.label)
                  : [
                      "Metadata: Read-only (required)",
                      "Contents: Read-only",
                      "Issues: Read-only",
                      "Pull requests: Read-only",
                      "Actions: Read-only",
                      "Dependabot alerts: Read-only",
                    ]
                ).map((label) => (
                  <li key={label}>{label}</li>
                ))}
              </ul>
            </li>
            <li>Leave every other permission at “No access”. Never grant write.</li>
          </ol>
        </PanelBody>
      </Panel>
    </div>
  );
}
