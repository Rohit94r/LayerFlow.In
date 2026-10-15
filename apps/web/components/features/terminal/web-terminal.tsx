"use client";

/**
 * Web Virtual Terminal — the browser half of the "driver / car" protocol.
 *
 * What this does:
 * A real terminal-style console that drives the `lf` daemon on the user's own
 * machine. You type a shell command here; it is enqueued, your daemon claims
 * it, runs it locally, and streams the output back — so you can work on your
 * project from a phone or any browser while away from your laptop.
 *
 * Two ways to land a change without touching your laptop's git by accident:
 *   • Shell mode    — run commands live (the daemon executes them).
 *   • Generate mode — describe a change in English, get a reviewable git diff,
 *                     then either "Download patch" (apply locally when home) or
 *                     "Apply & push to git" (explicit, opt-in).
 *
 * Nothing here auto-pushes. Every git action is an explicit button press.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  Check,
  CircleDashed,
  Copy,
  FileDown,
  GitBranch,
  Play,
  RefreshCw,
  Send,
  Sparkles,
  TerminalSquare,
  Trash2,
  Wand2,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input, Textarea, Select } from "@/components/ui/input";
import { terminalService, type DeviceCommand, type SyncDevice } from "@/lib/services/terminal";
import { extractPatch, looksLikePatch } from "@/lib/terminal/command";
import {
  clearConsoleStorage,
  loadConsole,
  saveConsole,
} from "@/lib/terminal/console-store";
import { PatchInbox } from "./patch-inbox";
import { ProjectFiles, type AttachedFile } from "./project-files";
import { formatMoney } from "@/lib/data/providers";
import { cn } from "@/lib/utils";

// ── Types ─────────────────────────────────────────────────────────────

type TermLineKind = "prompt" | "output" | "system" | "error" | "success";

interface TermLine {
  id: string;
  kind: TermLineKind;
  text: string;
  at: number;
}

interface GeneratedPatch {
  patch: string;
  summary: string;
  model: string;
  provider: string;
  costMicro: number;
  /** The saved row. Without this the diff dies with this tab. */
  savedPatchId: string;
}

type Mode = "shell" | "generate" | "patches";

let lineSeq = 0;
function nextLineId(): string {
  lineSeq += 1;
  return `tln_${lineSeq}_${Math.random().toString(36).slice(2, 7)}`;
}

const ACTIVE_STATUSES = new Set(["pending", "running"]);

/** A device counts as "online" if its daemon checked in within this window. */
const DEVICE_ONLINE_MS = 90_000;

function isDeviceOnline(device: SyncDevice, now: number): boolean {
  const seen = new Date(device.last_seen_at).getTime();
  return Number.isFinite(seen) && now - seen < DEVICE_ONLINE_MS;
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

// ── Component ───────────────────────────────────────────────────────

export function WebTerminal() {
  // Restored from localStorage. The terminal is used away from a desk, where
  // a locked screen or a killed tab is routine rather than exceptional — and a
  // reload used to wipe everything typed since the last visit.
  const [lines, setLines] = useState<TermLine[]>([]);
  const [restored, setRestored] = useState(false);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);

  const [busy, setBusy] = useState(false);
  const [activeCommand, setActiveCommand] = useState<DeviceCommand | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  /** How many output chars we've already appended for the active command. */
  const streamedRef = useRef(0);

  const [devices, setDevices] = useState<SyncDevice[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string>("any");
  const [cwd, setCwd] = useState<string>("");
  // Wall-clock snapshot refreshed on the device-poll cadence so "online" stays
  // fresh without calling an impure Date.now() during render.
  const [now, setNow] = useState<number>(() => Date.now());

  const [mode, setMode] = useState<Mode>("shell");
  const [instruction, setInstruction] = useState("");
  const [attached, setAttached] = useState<AttachedFile[]>([]);

  /**
   * The chat handoff lands here.
   *
   * `?mode=` and `?prompt=` are how "take this to the terminal" carries an
   * answer across. The prompt is only seeded, never submitted: arriving with a
   * paid model call already fired would be a surprise, and the whole point of
   * arriving is to attach the right project files before spending anything.
   */
  const searchParams = useSearchParams();
  useEffect(() => {
    const wanted = searchParams.get("mode");
    if (wanted === "shell" || wanted === "generate" || wanted === "patches") {
      setMode(wanted);
    }
    const prompt = searchParams.get("prompt");
    if (prompt) {
      setInstruction(prompt);
      setMode("generate");
    }
  }, [searchParams]);
  const [context, setContext] = useState("");
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [generated, setGenerated] = useState<GeneratedPatch | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [copied, setCopied] = useState(false);

  const outputRef = useRef<HTMLDivElement>(null);

  const push = useCallback((kind: TermLineKind, text: string) => {
    setLines((prev) => [...prev, { id: nextLineId(), kind, text, at: Date.now() }]);
  }, []);

  // Hydrate once, on the client only. Reading localStorage during render would
  // produce different markup on server and client and trip a hydration error.
  useEffect(() => {
    const saved = loadConsole();
    if (saved.length > 0) {
      setLines(
        saved.map((line) => ({
          id: `restored_${line.at}_${Math.random().toString(36).slice(2, 7)}`,
          kind: line.kind,
          text: line.text,
          at: line.at,
        })),
      );
      push("system", `restored ${saved.length} line${saved.length === 1 ? "" : "s"} from your last session`);
    }
    setRestored(true);
  }, [push]);

  useEffect(() => {
    // Don't write an empty console over a stored one before hydration runs.
    if (!restored) return;
    saveConsole(lines.map((l) => ({ kind: l.kind, text: l.text, at: l.at })));
  }, [lines, restored]);

  useEffect(() => {
    const el = outputRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, activeCommand?.output]);

  const loadDevices = useCallback(async () => {
    try {
      const res = await terminalService.listDevices();
      setDevices(res.devices);
    } catch {
      /* non-fatal: the terminal still works against "any" device */
    }
  }, []);

  useEffect(() => {
    let ignore = false;
    void (async () => {
      try {
        const res = await terminalService.listDevices();
        if (!ignore) setDevices(res.devices);
      } catch {
        /* non-fatal: the terminal still works against "any" device */
      }
    })();

    const t = setInterval(() => {
      void loadDevices();
      setNow(Date.now());
    }, 10_000);
    return () => {
      ignore = true;
      clearInterval(t);
    };
  }, [loadDevices]);

  const onlineDevices = useMemo(
    () => devices.filter((d) => isDeviceOnline(d, now)),
    [devices, now],
  );

  // ── Command execution: enqueue → poll → stream ────────────────────

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const flushNewOutput = useCallback(
    (cmd: DeviceCommand) => {
      setActiveCommand(cmd);
      const full = cmd.output ?? "";
      if (full.length > streamedRef.current) {
        push("output", full.slice(streamedRef.current));
        streamedRef.current = full.length;
      }
    },
    [push],
  );

  const finishCommand = useCallback(
    (cmd: DeviceCommand) => {
      stopPolling();
      setActiveCommand(null);
      streamedRef.current = 0;
      setBusy(false);
      if (cmd.error_message && cmd.status !== "succeeded") push("error", cmd.error_message);
      if (cmd.exit_code != null) {
        const ok = cmd.status === "succeeded" && cmd.exit_code === 0;
        push(ok ? "success" : "error", `exit ${cmd.exit_code}`);
      }
    },
    [push, stopPolling],
  );

  /** Start polling a command id until it leaves an active state. */
  const watchCommand = useCallback(
    (id: string) => {
      pollTimer.current = setInterval(async () => {
        try {
          const res = await terminalService.getCommand(id);
          flushNewOutput(res.command);
          if (!ACTIVE_STATUSES.has(res.command.status)) finishCommand(res.command);
        } catch {
          /* a transient poll failure shouldn't kill the session */
        }
      }, 1200);
    },
    [finishCommand, flushNewOutput],
  );

  const runCommand = useCallback(
    async (raw: string) => {
      const command = raw.trim();
      if (!command || busy) return;

      push("prompt", command);
      setHistory((prev) => [...prev, command]);
      setHistoryIndex(null);
      setInput("");
      setBusy(true);
      streamedRef.current = 0;

      try {
        const created = await terminalService.createCommand({
          command,
          device_id: selectedDevice === "any" ? null : selectedDevice,
          cwd: cwd || null,
        });

        const cdMatch = command.match(/^cd\s+(.+)$/);
        if (cdMatch) setCwd(cdMatch[1].replace(/^["']|["']$/g, ""));

        // Local-exec (dev) returns the command already finished — flush its
        // output immediately instead of waiting for a poll tick.
        if (!ACTIVE_STATUSES.has(created.command.status)) {
          setActiveCommand(created.command);
          flushNewOutput(created.command);
          finishCommand(created.command);
          return;
        }

        push(
          "system",
          created.command.device_id
            ? `queued → ${shortId(created.command.device_id)}`
            : "queued → waiting for an available device…",
        );
        setActiveCommand(created.command);
        watchCommand(created.command.id);
      } catch (err) {
        setBusy(false);
        setActiveCommand(null);
        push("error", err instanceof Error ? err.message : "Failed to queue the command.");
      }
    },
    [busy, cwd, finishCommand, flushNewOutput, push, selectedDevice, watchCommand],
  );

  const cancelActive = useCallback(async () => {
    if (!activeCommand) return;
    try {
      await terminalService.cancelCommand(activeCommand.id);
    } catch {
      /* best effort */
    }
    stopPolling();
    setActiveCommand(null);
    streamedRef.current = 0;
    setBusy(false);
    push("system", "cancelled");
  }, [activeCommand, push, stopPolling]);

  const clearConsole = useCallback(() => {
    setLines([]);
    setActiveCommand(null);
    streamedRef.current = 0;
    clearConsoleStorage();
  }, []);


  // ── Generate mode ─────────────────────────────────────────────────

  /**
   * Context the model actually sees: attached project files first, then
   * anything pasted by hand.
   *
   * Attached files come first and are labelled with their paths, because a
   * diff is only correct if it names the same paths the repository does —
   * that is the entire reason for reading them off the device rather than
   * hoping the prose context is enough.
   */
  const generateContext = useMemo(() => {
    const fromFiles = attached
      .map((file) => `--- ${file.path} ---\n${file.content}`)
      .join("\n\n");
    const pasted = context.trim();
    if (fromFiles && pasted) return `${fromFiles}\n\n${pasted}`;
    return fromFiles || pasted || "";
  }, [attached, context]);

  const runGenerate = useCallback(async () => {
    const text = instruction.trim();
    if (!text || generating) return;
    setGenerating(true);
    setGenError(null);
    setGenerated(null);
    setCopied(false);
    try {
      const res = await terminalService.generate({
        instruction: text,
        ...(generateContext ? { context: generateContext } : {}),
      });
      setGenerated({
        patch: res.patch,
        summary: res.summary,
        model: res.model,
        provider: res.provider,
        costMicro: res.costMicro,
        savedPatchId: res.savedPatchId,
      });
      setCommitMessage(res.summary || "chore: apply LayerFlow-generated change");
    } catch (err) {
      setGenError(err instanceof Error ? err.message : "Generation failed.");
    } finally {
      setGenerating(false);
    }
  }, [generateContext, generating, instruction]);

  const patchText = generated ? extractPatch(generated.patch) : "";
  const patchLooksValid = patchText ? looksLikePatch(patchText) : false;

  const downloadPatch = useCallback(() => {
    if (!patchText) return;
    const blob = new Blob([patchText], { type: "text/x-patch;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "layerflow-change.patch";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    push("system", "patch downloaded — apply it with: git apply layerflow-change.patch");
  }, [patchText, push]);

  /**
   * Apply the saved patch on a device.
   *
   * The shell command is built server-side now. It used to be assembled in the
   * browser and shipped as a device command, which meant the quoting rules —
   * the part that keeps a diff's backticks and quotes from escaping into a
   * shell — lived in the client. The server is what executes it, so that is
   * where they live.
   *
   * `push` is an explicit argument rather than a mode. Applying and pushing
   * are different amounts of irreversible, and the caller picks.
   */
  const applyPatchOnDevice = useCallback(
    async (doPush: boolean) => {
      if (!generated || busy) return;
      push(
        "prompt",
        `${doPush ? "apply + commit + push" : "apply + commit"} (saved patch)`,
      );
      setBusy(true);
      streamedRef.current = 0;
      try {
        const res = await terminalService.applyPatch(generated.savedPatchId, {
          push: doPush,
          ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
          ...(commitMessage.trim() ? { commitMessage: commitMessage.trim() } : {}),
          ...(selectedDevice !== "any" ? { deviceId: selectedDevice } : {}),
        });
        push("system", "queued on your device — watch it run in Shell");
        setActiveCommand({
          id: res.commandId,
          status: "pending",
          output: "",
          error_message: null,
          exit_code: null,
          device_id: res.patch.deviceId ?? null,
        } as DeviceCommand);
        watchCommand(res.commandId);
      } catch (err) {
        setBusy(false);
        setActiveCommand(null);
        push("error", err instanceof Error ? err.message : "Could not queue the apply.");
      }
    },
    [busy, commitMessage, generated, push, repoPath, selectedDevice, watchCommand],
  );

  const copyPatch = useCallback(async () => {
    if (!patchText) return;
    try {
      await navigator.clipboard.writeText(patchText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard may be unavailable */
    }
  }, [patchText]);

  // ── Keyboard: history + enter ─────────────────────────────────────

  function onInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      void runCommand(input);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (history.length === 0) return;
      const next = historyIndex == null ? history.length - 1 : Math.max(0, historyIndex - 1);
      setHistoryIndex(next);
      setInput(history[next]);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (historyIndex == null) return;
      const next = historyIndex + 1;
      if (next >= history.length) {
        setHistoryIndex(null);
        setInput("");
      } else {
        setHistoryIndex(next);
        setInput(history[next]);
      }
    } else if (e.key === "l" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      clearConsole();
    }
  }


  // ── Render ────────────────────────────────────────────────────────

  const statusTone = busy ? "amber" : onlineDevices.length > 0 ? "mint" : "neutral";
  const statusLabel = busy
    ? "running"
    : onlineDevices.length > 0
      ? `${onlineDevices.length} device online`
      : "no device online";

  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-4 md:p-5">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-400">
            <TerminalSquare className="h-5 w-5" />
          </span>
          <div>
            <h2 className="text-base font-semibold tracking-tight text-ink">Web Terminal</h2>
            <p className="text-xs text-muted">
              Runs on your machine via the <code className="font-mono text-brand">lf</code> daemon.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={statusTone}>{statusLabel}</Badge>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void loadDevices()}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
          >
            Devices
          </Button>
        </div>
      </div>

      {/* Mode tabs + device picker */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-surface-2/40 px-4 py-2.5 md:px-5">
        <div className="inline-flex rounded-lg border border-border bg-surface p-0.5">
          {(
            [
              { id: "shell", label: "Shell", icon: <TerminalSquare className="h-3.5 w-3.5" /> },
              { id: "generate", label: "Generate code", icon: <Wand2 className="h-3.5 w-3.5" /> },
              { id: "patches", label: "Patches", icon: <FileDown className="h-3.5 w-3.5" /> },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setMode(tab.id)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors",
                mode === tab.id ? "bg-brand/10 text-brand" : "text-muted hover:text-ink",
              )}
            >
              {tab.icon}
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <GitBranch className="h-3.5 w-3.5 text-faint" />
          <Select
            aria-label="Target device"
            value={selectedDevice}
            onChange={(e) => setSelectedDevice(e.target.value)}
            className="h-8 w-auto py-0 text-xs"
          >
            <option value="any">Any available device</option>
            {devices.map((d) => (
              <option key={d.id} value={d.device_id}>
                {d.name || shortId(d.device_id)}
              </option>
            ))}
          </Select>
        </div>
      </div>


      {/* ── Shell mode ─────────────────────────────────────────────── */}
      {mode === "shell" && (
        <div className="p-4 md:p-5">
          <div
            ref={outputRef}
            className="h-80 overflow-y-auto rounded-xl border border-border bg-[#0b0f14] p-3 font-mono text-[12.5px] leading-5"
          >
            {lines.length === 0 && !activeCommand && (
              <p className="text-zinc-500">
                Type a command and press Enter. It runs on your selected device.
                <br />
                Try <span className="text-emerald-400">pwd</span>,{" "}
                <span className="text-emerald-400">git status</span>, or{" "}
                <span className="text-emerald-400">ls</span>.
              </p>
            )}
            {lines.map((line) => (
              <div
                key={line.id}
                className={cn(
                  "whitespace-pre-wrap break-words",
                  line.kind === "prompt" && "text-emerald-300",
                  line.kind === "output" && "text-zinc-200",
                  line.kind === "system" && "text-sky-300/80",
                  line.kind === "error" && "text-rose-300",
                  line.kind === "success" && "text-emerald-400/80",
                )}
              >
                {line.kind === "prompt" ? <span className="text-emerald-500">$ </span> : null}
                {line.text}
              </div>
            ))}
            {busy && (
              <span className="ml-0.5 inline-block h-4 w-2 translate-y-0.5 animate-pulse bg-emerald-400/70" />
            )}
          </div>

          <div className="mt-3 flex items-center gap-2">
            <span className="font-mono text-sm text-emerald-500">$</span>
            <Input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onInputKeyDown}
              placeholder={busy ? "running…" : cwd ? `in ${cwd}` : "run a command on your device"}
              disabled={busy}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
            {busy ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void cancelActive()}
                icon={<CircleDashed className="h-3.5 w-3.5" />}
              >
                Cancel
              </Button>
            ) : (
              <Button
                size="sm"
                onClick={() => void runCommand(input)}
                disabled={!input.trim()}
                icon={<Play className="h-3.5 w-3.5" />}
              >
                Run
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={clearConsole}
              icon={<Trash2 className="h-3.5 w-3.5" />}
              aria-label="Clear console"
            />
          </div>

          {onlineDevices.length === 0 && !busy && (
            <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 p-3 text-[11.5px] text-amber-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="space-y-1">
                <p>
                  No executor is connected, so commands will stay <span className="font-mono">pending</span> and
                  you won&apos;t see output. Run one of these, then try again:
                </p>
                <p className="text-amber-200/90">
                  • <span className="font-semibold">This machine (dev):</span> restart the API with{" "}
                  <code className="font-mono">LF_TERMINAL_EXEC=local</code> — commands run here instantly.
                </p>
                <p className="text-amber-200/90">
                  • <span className="font-semibold">A remote machine:</span> run{" "}
                  <code className="font-mono">LF_API_KEY=lf_live_… pnpm terminal:agent</code> there — it executes
                  your commands on that machine.
                </p>
              </div>
            </div>
          )}
        </div>
      )}


      {/* ── Generate mode ──────────────────────────────────────────── */}
      {mode === "generate" && (
        <div className="space-y-4 p-4 md:p-5">
          <Field
            label="What should change?"
            hint="Plain English. e.g. “add a logout button to the navbar”."
          >
            <Textarea
              aria-label="What should change?"
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder="Describe the change you want…"
              rows={3}
            />
          </Field>

          {/* This is what makes the terminal know the project rather than
              guess at it. Files are read off your own machine, so a diff is
              written against the code that is actually there. */}
          <ProjectFiles
            deviceId={selectedDevice === "any" ? undefined : selectedDevice}
            cwd={cwd || undefined}
            files={attached}
            onChange={setAttached}
          />

          <details className="rounded-xl border border-border bg-surface-2/40 p-3">
            <summary className="cursor-pointer text-xs font-semibold text-muted">
              Paste context instead
            </summary>
            <div className="mt-3">
              <Textarea
                aria-label="Pasted context"
                value={context}
                onChange={(e) => setContext(e.target.value)}
                placeholder="Paste file contents / code here…"
                rows={4}
              />
            </div>
          </details>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => void runGenerate()}
              disabled={generating || !instruction.trim()}
              loading={generating}
              icon={<Sparkles className="h-4 w-4" />}
            >
              {generating ? "Generating…" : "Generate patch"}
            </Button>
            {attached.length > 0 ? (
              <span className="text-[11px] text-faint">
                using {attached.length} file{attached.length === 1 ? "" : "s"} from
                your project
              </span>
            ) : (
              <span className="text-[11px] text-faint">
                no files attached — the model is working from the description alone
              </span>
            )}
            {genError && (
              <span className="inline-flex items-center gap-1.5 text-xs text-rose-400">
                <AlertTriangle className="h-3.5 w-3.5" /> {genError}
              </span>
            )}
          </div>

          {generated && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={patchLooksValid ? "mint" : "amber"}>
                  {patchLooksValid ? "diff ready" : "review — may not be a clean diff"}
                </Badge>
                <span className="text-[11px] text-faint">
                  {generated.model} · {generated.provider} · {formatMoney(generated.costMicro / 1_000_000)}
                </span>
              </div>

              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-[#0b0f14] p-3 font-mono text-[12px] leading-5 text-zinc-200">
                {patchText || generated.patch}
              </pre>


              {/* Two deliberate outcomes. Apply stops at a commit on your
                  machine; push sends it to the remote. Both are explicit, and
                  the saved patch means neither has to happen right now. */}
              <div className="rounded-xl border border-border bg-surface-2/40 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-ink">
                    Saved — it survives this tab
                  </p>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setMode("patches")}
                  >
                    Open in Patches
                  </Button>
                </div>
                <p className="mt-1 text-[11px] leading-4 text-muted">
                  You can close this page, come back on another device, and apply it
                  from Patches later.
                </p>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-2 rounded-xl border border-border bg-surface-2/40 p-3">
                  <p className="text-xs font-semibold text-ink">Take it with you</p>
                  <p className="text-[11px] leading-4 text-muted">
                    Download the patch and run{" "}
                    <code className="font-mono text-brand">git apply</code> on any
                    machine, whenever.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={downloadPatch}
                      icon={<FileDown className="h-3.5 w-3.5" />}
                    >
                      Download patch
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void copyPatch()}
                      icon={copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    >
                      {copied ? "Copied" : "Copy diff"}
                    </Button>
                  </div>
                </div>

                <div className="space-y-2 rounded-xl border border-border bg-surface-2/40 p-3">
                  <p className="text-xs font-semibold text-ink">Apply on a device</p>
                  <p className="text-[11px] leading-4 text-muted">
                    Your <code className="font-mono text-brand">lf</code> daemon runs
                    it on your own machine. Your git keys never leave it.
                  </p>
                  <Input
                    aria-label="Commit message"
                    value={commitMessage}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    className="text-xs"
                  />
                  <Input
                    aria-label="Repo path"
                    value={repoPath}
                    onChange={(e) => setRepoPath(e.target.value)}
                    placeholder="Repo path on that machine (optional)"
                    className="text-xs"
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      onClick={() => void applyPatchOnDevice(false)}
                      disabled={busy || !patchText}
                      loading={busy}
                      icon={<TerminalSquare className="h-3.5 w-3.5" />}
                    >
                      Apply &amp; commit
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void applyPatchOnDevice(true)}
                      disabled={busy || !patchText}
                      icon={<Send className="h-3.5 w-3.5" />}
                    >
                      Apply &amp; push
                    </Button>
                  </div>
                  <p className="text-[10.5px] leading-4 text-faint">
                    Commit leaves the change on the branch for you to review. Push
                    sends it to the remote.
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Patches: what you come back to ───────────────────────── */}
      {mode === "patches" && (
        <div>
          <PatchInbox
            onCommandSettled={(commandId, ok) => {
              push(
                ok ? "success" : "error",
                ok
                  ? "patch applied and committed on your device"
                  : "patch failed to apply — see Shell for the output",
              );
              setBusy(false);
              setActiveCommand((cur) => (cur?.id === commandId ? null : cur));
            }}
          />
        </div>
      )}
    </section>
  );
}

