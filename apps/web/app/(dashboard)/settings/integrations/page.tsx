"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, KeyRound, Loader2, Plus, TerminalSquare, Zap } from "@/components/ui/icons";
import { SectionIntro } from "@/components/shared/page-header";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { McpServerManager } from "@/components/features/mcp/server-manager";
import { getApiBaseUrl } from "@/lib/api/config";
import { modelService } from "@/lib/services/models";
import { mcpClientService } from "@/lib/services/mcp";
import type { McpServerInfoResponse } from "@layerflow/contracts";

/**
 * MCP, both directions.
 *
 *   LayerFlow as a server  → the tools below, for Claude Code / Cursor.
 *   LayerFlow as a client  → the manager, for connecting to other people's
 *                            servers.
 *
 * Both used to be called "MCP" with only one of them actually existing, so
 * this page printed a config snippet and stopped. The tool list is fetched
 * from /api/mcp/info rather than written out here — a hand-maintained copy of
 * the server's own list drifts the moment a tool is added.
 */
export default function McpPage() {
  const [mcpUrl] = useState(() => `${getApiBaseUrl()}/api/mcp`);
  const [name, setName] = useState("mcp");
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [info, setInfo] = useState<McpServerInfoResponse | null>(null);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(t);
  }, [copied]);

  useEffect(() => {
    mcpClientService
      .serverInfo()
      .then(setInfo)
      .catch(() => setInfo(null));
  }, []);

  async function createKey() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await modelService.createPlatformKey(name.trim() || "mcp");
      setSecret(res.secret);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the API key.");
    } finally {
      setBusy(false);
    }
  }

  function copyConfig() {
    if (!secret) return;
    navigator.clipboard
      ?.writeText(
        JSON.stringify(
          {
            mcpServers: {
              layerflow: {
                type: "http",
                url: mcpUrl,
                headers: { Authorization: `Bearer ${secret}` },
              },
            },
          },
          null,
          2,
        ),
      )
      .catch(() => undefined);
    setCopied(true);
  }

  const snippet = `{
  "mcpServers": {
    "layerflow": {
      "type": "http",
      "url": "${mcpUrl}",
      "headers": { "Authorization": "Bearer ${secret ?? "<lf_live_...>"}" }
    }
  }
}`;

  return (
    <div className="max-w-3xl space-y-6">
      <SectionIntro
        title="MCP"
        description="Use LayerFlow's spend tools from Claude Code or Cursor — and connect other MCP servers so their tools are usable here."
      />

      {/* ── Direction 1: LayerFlow as a client ─────────────────────── */}
      <Panel>
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <TerminalSquare className="h-4 w-4 text-brand" />
              Connect an MCP server
            </span>
          }
          description="Add a server, see the tools it actually offers, and run one."
        />
        <PanelBody className="p-0">
          <McpServerManager />
        </PanelBody>
      </Panel>

      <div className="flex items-center gap-3" aria-hidden>
        <span className="h-px flex-1 bg-border" />
        <span className="text-[11px] uppercase tracking-wider text-faint">
          the other direction
        </span>
        <span className="h-px flex-1 bg-border" />
      </div>

      {/* ── Direction 2: LayerFlow as a server ────────────────────── */}
      <Panel>
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <Zap className="h-4 w-4 text-brand" />
              LayerFlow as an MCP server
            </span>
          }
          description="Let an agent read this month's spend and raise the cap from the chat."
        />
        <PanelBody>
          {info === null ? (
            <p className="flex items-center gap-2 text-sm text-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading tools…
            </p>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-faint">
                {info.tools.length} tool{info.tools.length === 1 ? "" : "s"} served by{" "}
                <span className="font-mono text-muted">
                  {info.name} v{info.version}
                </span>
              </p>
              {info.tools.map((tool) => (
                <div
                  key={tool.name}
                  className="flex items-start justify-between gap-4 rounded-lg border border-line/70 p-3"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-sm text-ink">{tool.name}</div>
                    {tool.description ? (
                      <div className="mt-0.5 text-sm text-faint">{tool.description}</div>
                    ) : null}
                  </div>
                  <Badge tone="neutral">tool</Badge>
                </div>
              ))}
            </div>
          )}
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-brand" />
              1. Create an API key
            </span>
          }
          description="An MCP client authenticates with a LayerFlow platform key (lf_live_…)."
        />
        <PanelBody>
          <div className="flex items-end gap-3">
            <Field label="Key name" hint="Optional">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="mcp" />
            </Field>
            <Button onClick={createKey} disabled={busy} icon={<Plus className="h-4 w-4" />}>
              {busy ? "Creating…" : "Generate key"}
            </Button>
          </div>
          {secret ? (
            <div className="mt-3 rounded-lg border border-brand/30 bg-brand/5 p-3">
              <div className="mb-1 text-xs font-medium text-brand">
                Key created — copy it now, it won&apos;t be shown again
              </div>
              <code className="break-all font-mono text-sm text-ink">{secret}</code>
            </div>
          ) : null}
          {error ? (
            <div className="mt-3 flex items-center gap-2 text-sm text-danger">
              <AlertTriangle className="h-3.5 w-3.5" /> {error}
            </div>
          ) : null}
          <div className="mt-3 text-sm text-faint">
            Need an existing key? Manage them on the{" "}
            <Link href="/settings/keys" className="text-brand underline underline-offset-2">
              API keys
            </Link>{" "}
            page.
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <Zap className="h-4 w-4 text-brand" />
              2. Add the server
            </span>
          }
          description="Paste into Claude Code (~/.claude.json) or Cursor as an HTTP MCP server."
        />
        <PanelBody>
          <pre className="scrollbar-thin overflow-x-auto rounded-lg border border-line/80 bg-bg-muted p-4 font-mono text-xs leading-relaxed text-ink">
            {snippet}
          </pre>
          <div className="mt-4 flex items-center justify-between gap-3">
            <p className="text-sm text-faint">
              Endpoint <span className="font-mono">{mcpUrl}</span> · same-origin,
              cookie-free (Bearer auth).
            </p>
            <Button variant="outline" onClick={copyConfig} disabled={!secret}>
              {copied ? "Copied" : "Copy config"}
            </Button>
          </div>
        </PanelBody>
      </Panel>

      <p className="text-center text-sm text-faint">
        Or from the terminal:{" "}
        <code className="font-mono text-xs">lf mcp layerflow --api-key=&lt;key&gt;</code>
      </p>
    </div>
  );
}
