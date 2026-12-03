"use client";

import { useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Loader2,
  Refresh,
  TerminalSquare,
} from "@/components/ui/icons";
import { formatMoney } from "@/lib/data/providers";
import { REMOTE_TERMINAL_ENABLED } from "@/lib/config/flags";
import { cn } from "@/lib/utils";
import { providerLabel } from "./chat-models";
import { renderMessage } from "./simple-md";

export interface UiMessage {
  id: string;
  role: "system" | "user" | "assistant";
  content: string;
  model?: string | null;
  provider?: string | null;
  keyHint?: string | null;
  cost?: number;
  createdAt?: number;
  streaming?: boolean;
  error?: string | null;
  /** A quiet remark under a reply that did not finish (stopped, cut off). */
  note?: string | null;
  switchedFrom?: { fromModel: string; toModel: string; reason: string } | null;
}

/**
 * Who wrote this message, as a mark rather than a paragraph.
 *
 * An assistant reply used to be naked text with a small grey line above it
 * (`OpenAI · gpt-4o-mini · $0.004`), which meant every turn began with a run of
 * six data points to read before you got to the answer — and nothing to tell
 * the eye where one turn ended and the next began. A fixed 28px mark gives the
 * column a left edge to hang off, and the provider is legible at a glance
 * without a label.
 */
function ProviderMark({ provider, isAgent }: { provider?: string | null; isAgent: boolean }) {
  const label = providerLabel(provider);
  const initial = label.trim().charAt(0).toUpperCase() || "A";
  return (
    <span
      aria-hidden
      className={cn(
        "mt-0.5 flex h-7 w-7 shrink-0 select-none items-center justify-center rounded-lg border text-[11px] font-bold",
        isAgent
          ? "border-brand-2/25 bg-brand-2/10 text-brand-2"
          : "border-border bg-surface-2 text-muted",
      )}
    >
      {isAgent ? <Bot className="h-3.5 w-3.5" /> : initial}
    </span>
  );
}

function Meta({ message, isAgent }: { message: UiMessage; isAgent: boolean }) {
  // While a reply is starting the provider is not known yet; a stand-in label
  // keeps the line's height so it does not appear a moment later and push
  // the text down.
  const label = isAgent ? "Agent" : providerLabel(message.provider) || (message.streaming ? "Assistant" : "");
  if (!label) return null;
  return (
    <p className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-medium text-faint">
      <span className="text-muted">{label}</span>
      {/* An agent run stores model as "agent:<agentId>" so a message can be
          traced back to its author. That id is an implementation detail and
          must never reach the screen. */}
      {!isAgent && message.model && message.model !== "auto" ? (
        <span className="font-mono text-[10.5px]">{message.model}</span>
      ) : null}
      {typeof message.cost === "number" && message.cost > 0 ? (
        <span className="tabular-nums">{formatMoney(message.cost)}</span>
      ) : null}
    </p>
  );
}

/** Per-message actions. Hover-revealed on pointers, always shown on touch. */
function Actions({ message }: { message: UiMessage }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard blocked — the button simply does not confirm */
    }
  };

  /**
   * The chat → terminal handoff.
   *
   * Research the problem in chat, confirm it, then go write the change. Those
   * were two disconnected screens, so the answer had to be retyped. This puts
   * it straight into the terminal's Generate box.
   */
  const sendToTerminal = () => {
    window.location.assign(
      `/terminal?mode=generate&prompt=${encodeURIComponent(message.content.trim())}`,
    );
  };

  return (
    <div
      className={cn(
        "mt-1.5 flex h-6 items-center gap-0.5",
        "opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100",
        "[@media(hover:none)]:opacity-100",
      )}
    >
      <button
        type="button"
        onClick={() => void copy()}
        aria-label="Copy message"
        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] font-medium text-faint transition-colors hover:bg-surface-2 hover:text-ink"
      >
        {copied ? <Check className="h-3 w-3 text-brand-2" /> : <Copy className="h-3 w-3" />}
        {copied ? "Copied" : "Copy"}
      </button>
      {REMOTE_TERMINAL_ENABLED ? (
        <button
          type="button"
          onClick={sendToTerminal}
          // Short on screen — it sits beside "Copy" — but the accessible name
          // stays the sentence that explains where the text is going, since
          // "Terminal" alone is ambiguous next to a nav item of the same name.
          aria-label="Take this to the terminal"
          className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] font-medium text-faint transition-colors hover:bg-surface-2 hover:text-brand"
        >
          <TerminalSquare className="h-3 w-3" />
          Terminal
        </button>
      ) : null}
    </div>
  );
}

export function MessageBubble({
  message,
  showMeta = true,
}: {
  message: UiMessage;
  /** False when the previous message came from the same author — repeating the
   *  provider and cost on every turn is noise, not provenance. */
  showMeta?: boolean;
}) {
  if (message.role === "system") {
    if (message.switchedFrom) {
      return (
        <div className="flex flex-col items-center gap-1 py-1 text-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-border bg-surface px-3.5 py-1.5 text-[11px] text-muted">
            <Refresh className="h-3 w-3 text-brand" />
            Switched to {message.switchedFrom.toModel} to keep this thread going
          </div>
          {message.content ? <p className="text-[10.5px] text-faint">{message.content}</p> : null}
        </div>
      );
    }
    return (
      <div className="flex items-center gap-2 py-1 text-[11px] text-faint">
        <Refresh className="h-3 w-3" />
        <span>{message.content}</span>
      </div>
    );
  }

  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-surface-2 px-4 py-2.5 text-[14.5px] text-ink">
          {renderMessage(message.content)}
        </div>
      </div>
    );
  }

  const isAgent = message.provider === "agent";
  const failed = Boolean(message.error);

  return (
    <div className="group/msg flex gap-3">
      <ProviderMark provider={message.provider} isAgent={isAgent} />

      <div className="min-w-0 flex-1">
        {showMeta ? <Meta message={message} isAgent={isAgent} /> : null}

        <div className={cn("text-[14.5px] leading-relaxed text-ink/90")}>
          {failed ? (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] px-3.5 py-3">
              {message.content.length > 0 ? (
                <div className="text-ink/90">{renderMessage(message.content)}</div>
              ) : null}
              <div className="flex items-start gap-2 text-[13px] text-rose-500">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="space-y-2">
                  <span>{message.error}</span>
                  {/key|provider|token|credit|quota/i.test(message.error || "") ? (
                    <a
                      href="/settings/keys"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-semibold text-rose-500 transition hover:bg-rose-500/20"
                    >
                      Manage API keys →
                    </a>
                  ) : null}
                </div>
              </div>
            </div>
          ) : message.streaming && message.content.length === 0 ? (
            // Waiting for the first token: one line, in the bubble the reply
            // will fill — not a separate row that disappears when text arrives.
            <p className="flex h-[1.625em] items-center gap-1.5 text-[13px] text-faint">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              Thinking…
            </p>
          ) : (
            <div>
              {renderMessage(message.content)}
              {message.streaming ? (
                <span className="ml-0.5 inline-block h-4 w-[3px] animate-pulse rounded-full bg-brand align-middle" />
              ) : null}
              {message.note ? <p className="mt-1.5 text-[11.5px] italic text-faint">{message.note}</p> : null}
            </div>
          )}
        </div>

        {/* The actions row keeps its height while the reply streams, so the
            finished reply does not grow by a row (and nudge the list) when
            Copy appears. */}
        {failed ? null : message.streaming || message.content.trim().length === 0 ? (
          <div aria-hidden className="mt-1.5 h-6" />
        ) : (
          <Actions message={message} />
        )}
      </div>
    </div>
  );
}
