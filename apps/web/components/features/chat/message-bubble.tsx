import { AlertTriangle, Loader2, Refresh, TerminalSquare } from "@/components/ui/icons";
import { formatMoney } from "@/lib/data/providers";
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
  switchedFrom?: { fromModel: string; toModel: string; reason: string } | null;
}

function ModelLabel({ message }: { message: UiMessage }) {
  if (!message.provider) return null;
  // An agent run stores model as "agent:<agentId>" so the message can be
  // traced back to the agent that produced it. That id must never reach the
  // screen — the provider label already says who wrote it.
  const isAgent = message.provider === "agent";
  return (
    <p className="mb-1.5 flex items-center gap-2 text-[10.5px] font-medium text-faint">
      <span>{providerLabel(message.provider)}</span>
      {!isAgent && message.model && message.model !== "auto" ? (
        <span>· {message.model}</span>
      ) : null}
      {typeof message.cost === "number" && message.cost > 0 ? (
        <span>· {formatMoney(message.cost)}</span>
      ) : null}
    </p>
  );
}

export function MessageBubble({ message }: { message: UiMessage }) {
  if (message.role === "system") {
    if (message.switchedFrom) {
      return (
        <div className="my-3 flex flex-col items-center gap-1 text-center">
          <div className="flex items-center gap-2 rounded-full border border-border bg-surface px-4 py-1.5 text-[11px] text-muted">
            <Loader2 className="h-3 w-3 animate-spin" />
            {message.switchedFrom.toModel} is now answering this conversation
          </div>
          {message.content ? <p className="px-4 text-[10.5px] text-faint">{message.content}</p> : null}
        </div>
      );
    }
    return (
      <div className="my-2 flex items-center gap-2 text-[11px] text-faint">
        <Refresh className="h-3 w-3" />
        <span>{message.content}</span>
      </div>
    );
  }

  const isUser = message.role === "user";

  if (isUser) {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] rounded-2xl rounded-br-md bg-surface-2 px-4 py-2.5 text-sm leading-relaxed text-ink">
          {renderMessage(message.content, "")}
        </div>
      </div>
    );
  }

  const failed = Boolean(message.error);

  // The chat -> terminal handoff.
  //
  // The intended workflow is: research the project in chat, confirm you have
  // it right, then go and write the change. Those were two disconnected screens
  // with no way to carry the answer across, so you either retyped the research
  // or gave up on the flow and did it by hand. One button puts the answer in
  // the terminal's Generate box, which is where it was going next.
  const canSendToTerminal =
    !message.streaming && !failed && message.content.trim().length > 0;

  const sendToTerminal = () => {
    window.location.assign(
      `/terminal?mode=generate&prompt=${encodeURIComponent(message.content.trim())}`,
    );
  };

  return (
    <div className="flex flex-col">
      <ModelLabel message={message} />
      <div
        className={cn(
          "max-w-full text-sm leading-relaxed text-ink/90",
          failed ? "rounded-2xl border border-rose-500/25 bg-rose-500/[0.05] px-4 py-2.5" : "px-0.5",
        )}
      >
        {failed ? (
          <div className="space-y-1.5">
            {message.content.length > 0 ? <div>{renderMessage(message.content)}</div> : null}
            <div className="flex flex-col gap-2 text-[13px] text-rose-400">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{message.error}</span>
              </div>
              {/key|provider|token|credit|quota/i.test(message.error || "") && (
                <div className="pt-1">
                  <a
                    href="/keys"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/20"
                  >
                    Manage API Keys →
                  </a>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div>
            {renderMessage(message.content)}
            {message.streaming ? (
              <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-ink align-middle" />
            ) : null}
          </div>
        )}
      </div>

      {canSendToTerminal ? (
        <div className="mt-1.5">
          <button
            type="button"
            onClick={sendToTerminal}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-faint transition hover:text-brand"
          >
            <TerminalSquare className="h-3 w-3" />
            Take this to the terminal
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function TypingIndicator() {
  return (
    <div className="flex items-center gap-2 text-sm text-faint">
      <Loader2 className="h-3.5 w-3.5 animate-spin" />
      <span>Thinking…</span>
    </div>
  );
}
