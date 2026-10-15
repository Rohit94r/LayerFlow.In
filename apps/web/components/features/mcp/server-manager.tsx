"use client";

import { useCallback, useEffect, useState } from "react";
import type { McpServer } from "@layerflow/contracts";
import {
  AlertTriangle,
  ChevronDown,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  TerminalSquare,
  Trash2,
  X,
  Zap,
} from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  mcpClientService,
  type KeyValueRow,
} from "@/lib/services/mcp";
import { cn } from "@/lib/utils";

/**
 * Connected MCP servers.
 *
 * The page this replaces could only print a config snippet. You could not add a
 * server, see what tools it offered, or call one — so "connect an MCP server"
 * was something you did in a config file on your laptop, which is exactly the
 * step that makes the feature unusable away from one.
 *
 * Every tool name and description on screen comes from `tools/list` on the
 * server itself. Nothing here is hardcoded, so a server that adds a tool shows
 * it without a deploy.
 */

type TestResult = {
  ok: boolean;
  serverInfo?: { name: string; version?: string };
  toolCount?: number;
  error?: string;
  latencyMs: number;
};

type ToolEntry = { name: string; title?: string; description?: string };

const TRANSPORTS = [
  { value: "http", label: "HTTP (streamable) — most servers", hint: "A single endpoint URL." },
  { value: "sse", label: "SSE (legacy)", hint: "The older HTTP + SSE pair." },
  { value: "stdio", label: "stdio — runs on the server", hint: "Only works if the process runs beside the API." },
] as const;

const emptyRow = (): KeyValueRow => ({ key: "", value: "" });

export function McpServerManager() {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const [tools, setTools] = useState<ToolEntry[]>([]);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsError, setToolsError] = useState<string | null>(null);

  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const [testing, setTesting] = useState<string | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [selectedTool, setSelectedTool] = useState<string | null>(null);
  const [toolArgs, setToolArgs] = useState("{}");
  const [result, setResult] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      setServers(await mcpClientService.list());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load servers.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const runTest = useCallback(async (server: McpServer) => {
    setTesting(server.id);
    setTests((prev) => ({ ...prev, [server.id]: { ok: false, error: "Testing…", latencyMs: 0 } }));
    try {
      const result = await mcpClientService.test(server.id);
      setTests((prev) => ({ ...prev, [server.id]: result }));
    } catch (err) {
      setTests((prev) => ({
        ...prev,
        [server.id]: {
          ok: false,
          error: err instanceof Error ? err.message : "Test failed.",
          latencyMs: 0,
        },
      }));
    } finally {
      setTesting(null);
      void load();
    }
  }, [load]);

  const openTools = useCallback(async (server: McpServer) => {
    if (openId === server.id) {
      setOpenId(null);
      return;
    }
    setOpenId(server.id);
    setSelectedTool(null);
    setResult(null);
    setTools([]);
    setToolsError(null);
    setToolsLoading(true);
    try {
      const res = await mcpClientService.listTools(server.id);
      setTools(res.tools);
      if (res.tools.length === 1) {
        setSelectedTool(res.tools[0].name);
        setToolArgs(defaultArgs(res.tools[0]));
      }
    } catch (err) {
      setToolsError(err instanceof Error ? err.message : "Could not list tools.");
    } finally {
      setToolsLoading(false);
    }
  }, [openId]);

  /**
   * Pre-fill the arguments box from the tool's schema.
   *
   * An empty box means an empty object, and most tools then reject the call
   * for a missing required field — which reads as "the tool is broken" when it
   * is actually "nobody filled in the form". Seeding the shape from the schema
   * makes the first call close to correct.
   */
  function defaultArgs(tool: ToolEntry): string {
    const schema = (tool as { inputSchema?: Record<string, unknown> }).inputSchema;
    const properties = schema?.properties;
    if (!properties || typeof properties !== "object") return "{}";
    const seed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(properties as Record<string, { type?: string }>)) {
      if (key.startsWith("_")) continue;
      seed[key] =
        value?.type === "number" ? 0
        : value?.type === "boolean" ? false
        : value?.type === "array" ? []
        : value?.type === "object" ? {}
        : "";
    }
    return JSON.stringify(seed, null, 2);
  }

  const callTool = useCallback(async () => {
    const server = servers.find((s) => s.id === openId);
    if (!server || !selectedTool) return;
    setBusy(server.id);
    setResult(null);
    try {
      const res = await mcpClientService.callTool(server.id, selectedTool, toolArgs);
      const rendered = res.content
        .map((part) => {
          if (part.type === "text" && typeof part.text === "string") return part.text;
          return JSON.stringify(part, null, 2);
        })
        .join("\n");
      setResult(res.isError ? `Tool reported an error:\n\n${rendered}` : rendered || "(no output)");
    } catch (err) {
      setResult(err instanceof Error ? err.message : "The call failed.");
    } finally {
      setBusy(null);
    }
  }, [openId, selectedTool, servers, toolArgs]);

  const remove = useCallback(
    async (server: McpServer) => {
      if (!window.confirm(`Remove "${server.name}"? Stored credentials are deleted with it.`)) return;
      try {
        await mcpClientService.remove(server.id);
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not remove the server.");
      }
    },
    [load],
  );

  const toggleEnabled = useCallback(
    async (server: McpServer) => {
      setServers((prev) =>
        prev.map((s) => (s.id === server.id ? { ...s, enabled: !s.enabled } : s)),
      );
      try {
        await mcpClientService.update(server.id, { enabled: !server.enabled });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not update the server.");
        void load();
      }
    },
    [load],
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading connected servers…
      </div>
    );
  }

  return (
    <div>
      {error ? (
        <div className="mb-3 flex items-start gap-2 rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2.5 text-[11.5px] text-rose-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => void load()} className="shrink-0 underline">
            retry
          </button>
        </div>
      ) : null}

      {servers.length === 0 && !adding ? (
        <div className="px-4 py-10 text-center">
          <TerminalSquare className="mx-auto h-7 w-7 text-faint" />
          <p className="mt-3 text-sm font-medium text-ink">No MCP servers connected</p>
          <p className="mx-auto mt-1 max-w-md text-xs leading-5 text-muted">
            Add one to use its tools from LayerFlow — a file system, a database,
            a browser automation server, anything that speaks MCP.
          </p>
          <Button className="mt-4" onClick={() => setAdding(true)} icon={<Plus className="h-4 w-4" />}>
            Add a server
          </Button>
        </div>
      ) : (
        <ul className="divide-y divide-border">
          {servers.map((server) => {
            const test = tests[server.id];
            const isOpen = openId === server.id;
            return (
              <li key={server.id} className="px-4 py-3.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-ink">
                        {server.name}
                      </span>
                      <Badge tone="neutral">{server.transport}</Badge>
                      {!server.enabled ? <Badge tone="amber">disabled</Badge> : null}
                      {test?.ok ? <Badge tone="mint">reachable</Badge> : null}
                      {test && !test.ok ? <Badge tone="red">unreachable</Badge> : null}
                    </div>
                    <p className="mt-1 truncate font-mono text-[10.5px] text-faint">
                      {server.transport === "stdio"
                        ? `${server.command} ${(server.args ?? []).join(" ")}`
                        : server.url}
                    </p>
                    {server.lastError ? (
                      <p className="mt-1 text-[10.5px] text-amber-600 dark:text-amber-400">
                        {server.lastError}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Switch
                      checked={server.enabled}
                      onCheckedChange={() => void toggleEnabled(server)}
                      label={`Enable ${server.name}`}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void runTest(server)}
                      disabled={testing === server.id || !server.enabled}
                      icon={
                        testing === server.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Zap className="h-3.5 w-3.5" />
                        )
                      }
                    >
                      Test
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void openTools(server)}
                      disabled={!server.enabled}
                      aria-expanded={isOpen}
                      aria-label={`Tools on ${server.name}`}
                      icon={
                        <ChevronDown
                          className={cn("h-3.5 w-3.5 transition-transform", isOpen && "rotate-180")}
                        />
                      }
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void remove(server)}
                      aria-label={`Remove ${server.name}`}
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                    />
                  </div>
                </div>

                {test?.ok ? (
                  <p className="mt-1.5 text-[10.5px] text-faint">
                    {test.serverInfo?.name}
                    {test.serverInfo?.version ? ` v${test.serverInfo.version}` : ""} ·{" "}
                    {test.toolCount} tool{test.toolCount === 1 ? "" : "s"} ·{" "}
                    {test.latencyMs}ms
                  </p>
                ) : null}

                {isOpen ? (
                  <div className="mt-3 space-y-3 rounded-xl border border-border bg-surface-2/40 p-3">
                    {toolsLoading ? (
                      <p className="flex items-center gap-2 py-4 text-xs text-muted">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Asking the server what it can do…
                      </p>
                    ) : toolsError ? (
                      <div className="py-2">
                        <p className="text-[11.5px] text-rose-400">{toolsError}</p>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="mt-2"
                          onClick={() => void openTools({ ...server })}
                          icon={<RefreshCw className="h-3.5 w-3.5" />}
                        >
                          Try again
                        </Button>
                      </div>
                    ) : tools.length === 0 ? (
                      <p className="py-3 text-xs text-muted">
                        This server reports no tools. That is what it returned — not a
                        cached answer.
                      </p>
                    ) : (
                      <>
                        <ul className="space-y-1.5">
                          {tools.map((tool) => (
                            <li key={tool.name}>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedTool(tool.name);
                                  setToolArgs(defaultArgs(tool));
                                  setResult(null);
                                }}
                                className={cn(
                                  "w-full rounded-lg border px-3 py-2 text-left transition",
                                  selectedTool === tool.name
                                    ? "border-brand/50 bg-brand/5"
                                    : "border-border hover:border-brand/30",
                                )}
                              >
                                <span className="font-mono text-[11.5px] text-ink">{tool.name}</span>
                                {tool.description ? (
                                  <span className="mt-0.5 block text-[10.5px] leading-4 text-muted">
                                    {tool.description}
                                  </span>
                                ) : null}
                              </button>
                            </li>
                          ))}
                        </ul>

                        {selectedTool ? (
                          <div className="space-y-2 border-t border-border pt-3">
                            <Field
                              label="Arguments (JSON)"
                              hint="Seeded from the tool's schema. Required fields are the ones worth filling in."
                            >
                              <Textarea
                                aria-label="Arguments"
                                value={toolArgs}
                                onChange={(e) => setToolArgs(e.target.value)}
                                rows={5}
                                className="font-mono text-[11.5px]"
                              />
                            </Field>
                            <div className="flex items-center gap-2">
                              <Button
                                size="sm"
                                onClick={() => void callTool()}
                                disabled={busy === server.id}
                                icon={
                                  busy === server.id ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <Play className="h-3.5 w-3.5" />
                                  )
                                }
                              >
                                Run {selectedTool}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setSelectedTool(null);
                                  setResult(null);
                                }}
                                icon={<X className="h-3.5 w-3.5" />}
                              >
                                Clear
                              </Button>
                            </div>
                            {result !== null ? (
                              <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-[#0b0f14] p-3 font-mono text-[11.5px] leading-5 text-zinc-200">
                                {result}
                              </pre>
                            ) : null}
                          </div>
                        ) : (
                          <p className="text-[11px] text-faint">
                            Pick a tool to see its arguments and run it.
                          </p>
                        )}
                      </>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {adding ? (
        <AddServerForm
          onCancel={() => setAdding(false)}
          onCreated={async () => {
            setAdding(false);
            await load();
          }}
        />
      ) : servers.length > 0 ? (
        <div className="border-t border-border px-4 py-3">
          <Button variant="outline" size="sm" onClick={() => setAdding(true)} icon={<Plus className="h-3.5 w-3.5" />}>
            Add a server
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function AddServerForm({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: () => void | Promise<void>;
}) {
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"http" | "sse" | "stdio">("http");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [headerRows, setHeaderRows] = useState<KeyValueRow[]>([emptyRow()]);
  const [envRows, setEnvRows] = useState<KeyValueRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hint = TRANSPORTS.find((t) => t.value === transport)?.hint;

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await mcpClientService.create({
        name: name.trim(),
        transport,
        url: transport === "stdio" ? null : url.trim(),
        command: transport === "stdio" ? command.trim() : null,
        args: transport === "stdio" ? args.split(/\s+/).filter(Boolean) : [],
        headers: transport === "stdio" ? undefined : headerRows,
        env: transport === "stdio" ? envRows : undefined,
      });
      await onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the server.");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 border-t border-border bg-surface-2/30 p-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" hint="Tools are namespaced by it, so keep it short.">
          <Input
            aria-label="Server name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="github"
          />
        </Field>
        <Field label="Transport" hint={hint}>
          <Select
            aria-label="Transport"
            value={transport}
            onChange={(e) => setTransport(e.target.value as typeof transport)}
          >
            {TRANSPORTS.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      {transport === "stdio" ? (
        <>
          <Field label="Command" hint="Run on the machine the API is on.">
            <Input
              aria-label="Command"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="npx"
              className="font-mono"
            />
          </Field>
          <Field label="Arguments" hint="Space separated.">
            <Input
              aria-label="Arguments"
              value={args}
              onChange={(e) => setArgs(e.target.value)}
              placeholder="-y @modelcontextprotocol/server-filesystem /srv"
              className="font-mono"
            />
          </Field>
          <PairEditor
            label="Environment"
            hint="Seeded from the schema on most stdio servers."
            rows={envRows}
            onChange={setEnvRows}
          />
        </>
      ) : (
        <>
          <Field label="URL" hint="The MCP endpoint, not the page you visit to read about it.">
            <Input
              aria-label="URL"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/mcp"
              className="font-mono"
            />
          </Field>
          <PairEditor
            label="Headers"
            hint="Most servers need an Authorization: Bearer … header."
            rows={headerRows}
            onChange={setHeaderRows}
          />
        </>
      )}

      <p className="text-[10.5px] leading-4 text-faint">
        Credentials are stored encrypted and never sent back to this page — you will
        only ever see whether one is set.
      </p>

      {error ? (
        <p className="rounded-lg border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-[11.5px] text-rose-400">
          {error}
        </p>
      ) : null}

      <div className="flex items-center gap-2">
        <Button
          onClick={() => void submit()}
          disabled={busy || !name.trim()}
          icon={busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
        >
          {busy ? "Saving…" : "Add server"}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function PairEditor({
  label,
  hint,
  rows,
  onChange,
}: {
  label: string;
  hint?: string;
  rows: KeyValueRow[];
  onChange: (rows: KeyValueRow[]) => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-ink">{label}</span>
        <button
          type="button"
          onClick={() => onChange([...rows, emptyRow()])}
          className="text-[11px] font-medium text-brand hover:underline"
        >
          + Add
        </button>
      </div>
      {hint ? <p className="mt-0.5 text-[10.5px] text-faint">{hint}</p> : null}
      <div className="mt-2 space-y-1.5">
        {rows.map((row, i) => (
          <div key={i} className="flex items-center gap-2">
            <Input
              aria-label={`${label} key ${i + 1}`}
              value={row.key}
              onChange={(e) => {
                const next = [...rows];
                next[i] = { ...row, key: e.target.value };
                onChange(next);
              }}
              placeholder="Authorization"
              className="h-8 w-40 font-mono text-[11.5px]"
            />
            <Input
              aria-label={`${label} value ${i + 1}`}
              value={row.value}
              onChange={(e) => {
                const next = [...rows];
                next[i] = { ...row, value: e.target.value };
                onChange(next);
              }}
              placeholder="Bearer …"
              type="password"
              autoComplete="off"
              className="h-8 flex-1 font-mono text-[11.5px]"
            />
            <button
              type="button"
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
              aria-label={`Remove ${label} row ${i + 1}`}
              className="shrink-0 text-faint transition hover:text-ink"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
