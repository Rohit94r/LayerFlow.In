"use client";

import { useState } from "react";
import type { Task } from "@layerflow/contracts";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { tasksService } from "@/lib/services/tasks";
import { LfCommands } from "@/components/features/projects/lf-commands";
import { parsePlan } from "./plan";

function filesToText(files: Array<{ path: string; reason?: string }>): string {
  return files.map((f) => (f.reason ? `${f.path} — ${f.reason}` : f.path)).join("\n");
}

function textToFiles(text: string): Array<{ path: string; reason?: string }> {
  const out: Array<{ path: string; reason?: string }> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [path, ...rest] = trimmed.split(/\s+[—–-]\s+/);
    const reason = rest.join(" — ").trim();
    if (path) out.push({ path: path.slice(0, 500), ...(reason ? { reason: reason.slice(0, 500) } : {}) });
  }
  return out.slice(0, 200);
}

/**
 * "Create task" from a Plan-mode reply: the parsed plan is editable before it
 * is saved; by default the task is offered to the project's lf devices right
 * away, and the commands to pick it up are shown.
 */
export function CreateTaskDialog({
  open,
  onClose,
  projectId,
  sessionId,
  reply,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  sessionId: string | null;
  reply: string;
}) {
  const [initial] = useState(() => parsePlan(reply));
  const [title, setTitle] = useState(initial.title);
  const [requirements, setRequirements] = useState(initial.requirements);
  const [files, setFiles] = useState(filesToText(initial.proposedFiles));
  const [tests, setTests] = useState(initial.acceptanceTests.join("\n"));
  const [offer, setOffer] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Task | null>(null);

  async function save() {
    if (busy) return;
    if (!title.trim()) {
      setError("Give the task a title.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const task = await tasksService.create(projectId, {
        title: title.trim(),
        requirements,
        proposedFiles: textToFiles(files),
        acceptanceTests: tests
          .split("\n")
          .map((t) => t.trim())
          .filter(Boolean),
        ...(sessionId ? { sourceChatSessionId: sessionId } : {}),
        offer,
      });
      setCreated(task);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the task.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={created ? "Task created" : "Create a task from this plan"}
      description={created ? undefined : "Edit anything before saving. The lf CLI in this project picks it up."}
    >
      {created ? (
        <div className="space-y-4">
          <p className="text-sm text-ink">
            <span className="font-medium">{created.title}</span> is{" "}
            {created.status === "offered" ? "offered to your terminal" : "saved as a draft (offer it from the project page)"}.
          </p>
          <LfCommands taskId={created.id} />
          <div className="flex justify-end">
            <Button size="sm" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Field label="Title">
            <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Requirements">
            <Textarea rows={6} value={requirements} maxLength={20_000} onChange={(e) => setRequirements(e.target.value)} />
          </Field>
          <Field label="Affected files" hint="One per line: path — reason">
            <Textarea rows={3} value={files} onChange={(e) => setFiles(e.target.value)} className="font-mono text-[12.5px]" />
          </Field>
          <Field label="Acceptance tests" hint="One command or check per line">
            <Textarea rows={3} value={tests} onChange={(e) => setTests(e.target.value)} className="font-mono text-[12.5px]" />
          </Field>
          <label className="flex items-center gap-2 text-sm text-ink">
            <input type="checkbox" checked={offer} onChange={(e) => setOffer(e.target.checked)} />
            Offer it to the terminal now
          </label>
          {error ? (
            <p role="alert" className="text-xs text-rose-500">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" type="button" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" type="submit" loading={busy}>
              Create task
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
