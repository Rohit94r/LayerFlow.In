"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Bot, Check, FileDown, Loader2, X } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";

/**
 * The question an agent stopped to ask.
 *
 * This exists because of a specific failure. An agent with no skills, rates or
 * location in its brief wrote "insufficient information about the freelancer's
 * skills, experience, and target locations" into its output, finished, and was
 * recorded as `succeeded` — so the operator got an email saying "Completed"
 * and a result they had to notice was unusable.
 *
 * Nothing was broken. That is what made it worth fixing. Now the agent stops,
 * the run sits in `waiting_input`, and the question appears here.
 *
 * Answers are submitted per question rather than as one blob because the
 * mapping matters: the agent is handed "Q: … A: …" pairs, and a single blob
 * makes it guess which answer belongs to which question.
 */

type Question = { id: string; question: string; hint?: string; example?: string };

type Pending = {
  id: string;
  agentId: string;
  agentName: string;
  runId: string;
  reason: string;
  createdAt: string;
  questions: Question[];
};

export function ClarificationCard({
  onAnswered,
}: {
  onAnswered?: (runId: string) => void;
}) {
  const [pending, setPending] = useState<Pending[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await import("@/lib/services/agents").then((m) =>
        m.agentsService.listPendingClarifications(),
      );
      setPending(res.clarifications);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load questions.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = useCallback(
    async (item: Pending) => {
      const payload = item.questions
        .map((q) => ({ id: q.id, answer: (answers[q.id] ?? "").trim() }))
        .filter((a) => a.answer.length > 0);

      if (payload.length === 0) {
        setError("Answer at least one question — an empty answer is the same as no answer.");
        return;
      }

      setBusy(item.id);
      setError(null);
      try {
        const { agentsService } = await import("@/lib/services/agents");
        const res = await agentsService.answerClarification(item.runId, item.id, payload);
        setPending((prev) => prev.filter((p) => p.id !== item.id));
        setAnswers({});
        onAnswered?.(res.resumed.runId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not send your answers.");
      } finally {
        setBusy(null);
      }
    },
    [answers, onAnswered],
  );

  const dismiss = useCallback(async (item: Pending) => {
    setBusy(item.id);
    try {
      const { agentsService } = await import("@/lib/services/agents");
      await agentsService.dismissClarification(item.runId, item.id);
      setPending((prev) => prev.filter((p) => p.id !== item.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not dismiss.");
    } finally {
      setBusy(null);
    }
  }, []);

  if (loading) return null;
  if (pending.length === 0 && !error) return null;

  return (
    <div className="space-y-3">
      {pending.map((item) => {
        const answered = item.questions.filter((q) => (answers[q.id] ?? "").trim().length > 0);
        const allAnswered = answered.length === item.questions.length;
        return (
          <div
            key={item.id}
            className="rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] p-4 shadow-sm"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Bot className="h-4 w-4 shrink-0 text-amber-500" />
              <span className="text-[13px] font-semibold text-ink">
                {item.agentName} needs your input
              </span>
              <Badge tone="amber">run paused</Badge>
            </div>

            <p className="mt-2 text-[12px] leading-5 text-muted">{item.reason}</p>

            <div className="mt-3 space-y-3">
              {item.questions.map((question) => (
                <div key={question.id}>
                  <label className="block text-[12px] font-medium text-ink">
                    {question.question}
                  </label>
                  {question.hint ? (
                    <p className="mt-0.5 text-[11px] text-faint">{question.hint}</p>
                  ) : null}
                  <Textarea
                    aria-label={question.question}
                    value={answers[question.id] ?? ""}
                    onChange={(e) =>
                      setAnswers((prev) => ({ ...prev, [question.id]: e.target.value }))
                    }
                    placeholder={question.example ?? "Type your answer…"}
                    rows={2}
                    className="mt-1.5 text-[12.5px]"
                  />
                </div>
              ))}
            </div>

            {error ? (
              <p className="mt-2 text-[11.5px] text-rose-400">{error}</p>
            ) : null}

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                onClick={() => void submit(item)}
                disabled={busy === item.id || answered.length === 0}
                loading={busy === item.id}
                icon={<Check className="h-3.5 w-3.5" />}
              >
                {allAnswered ? "Send answers and continue" : `Answer ${answered.length}/${item.questions.length}`}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void dismiss(item)}
                disabled={busy === item.id}
                icon={<X className="h-3.5 w-3.5" />}
              >
                Cancel this run
              </Button>
            </div>

            <p className="mt-2 text-[10.5px] text-faint">
              Nothing is lost — cancelling ends the run, and you can start a new one
              at any time.
            </p>
          </div>
        );
      })}

      {pending.length === 0 && error ? (
        <p className="text-[11.5px] text-muted">{error}</p>
      ) : null}
    </div>
  );
}

/**
 * A run's result, with exports.
 *
 * The output used to live inside a collapsed <details> on the agent page with
 * no way to take it anywhere. The work product — three shortlisted roles, a
 * cover letter, an audit — is the entire point of the run, and it needed to be
 * readable, sendable and downloadable rather than one click from buried.
 */
export function ResultPanel({
  runId,
  agentName,
  output,
  summary,
  model,
  costMicro,
  createdAt,
}: {
  runId: string;
  agentName: string;
  output?: string | null;
  summary?: string | null;
  model?: string | null;
  costMicro?: number | null;
  createdAt?: string;
}) {
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);

  const slug = useCallback(
    () =>
      `${agentName}-${createdAt ? new Date(createdAt).toISOString().slice(0, 10) : "result"}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, ""),
    [agentName, createdAt],
  );

  /**
   * Fetch then save rather than pointing an <a> at the URL.
   *
   * A plain link would let the browser stream the PDF straight to disk, but it
   * gives no feedback and no error surface — a server with no chromium would
   * produce a JSON error body saved as "result.pdf", which is worse than
   * nothing. Fetching lets us say what actually went wrong.
   */
  const download = useCallback(
    async (ext: "pdf" | "txt") => {
      if (ext === "pdf") {
        setPdfBusy(true);
        setPdfError(null);
      }
      try {
        const res = await fetch(`/api/agents/runs/${runId}/export.${ext}`);
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as
            | { error?: { message?: string } }
            | null;
          throw new Error(body?.error?.message ?? `Export failed (${res.status})`);
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${slug()}.${ext}`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } catch (err) {
        if (ext === "pdf") {
          setPdfError(err instanceof Error ? err.message : "Could not build the PDF.");
        }
      } finally {
        if (ext === "pdf") setPdfBusy(false);
      }
    },
    [runId, slug],
  );

  if (!output?.trim()) return null;

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-faint">
          {model ? <span>{model}</span> : null}
          {typeof costMicro === "number" && costMicro > 0 ? (
            <span>· ${(costMicro / 1_000_000).toFixed(4)}</span>
          ) : null}
          {createdAt ? <span>· {new Date(createdAt).toLocaleString()}</span> : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void download("txt")}
            icon={<FileDown className="h-3.5 w-3.5" />}
          >
            .txt
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void download("pdf")}
            disabled={pdfBusy}
            icon={
              pdfBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileDown className="h-3.5 w-3.5" />
              )
            }
          >
            PDF
          </Button>
        </div>
      </div>

      {pdfError ? (
        <p className="flex items-start gap-1.5 rounded-lg border border-amber-500/20 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-600 dark:text-amber-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {pdfError} The .txt export has the same content and always works.
        </p>
      ) : null}

      {summary ? (
        <p className="rounded-xl border border-border bg-surface-2/50 px-3 py-2.5 text-[12px] leading-5 text-ink">
          {summary}
        </p>
      ) : null}

      {/* The result itself, rendered as pre-wrapped text. Markdown is not parsed
          here on purpose: agent output frequently contains code, diffs and
          pipes, and a half-correct Markdown renderer mangles them. Plain text is
          always faithful. */}
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-[#0b0f14] p-3.5 font-mono text-[11.5px] leading-5 text-zinc-200">
        {output}
      </pre>
    </div>
  );
}
