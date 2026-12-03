"use client";

import { useState, type FormEvent } from "react";
import type { Project } from "@layerflow/contracts";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { ApiClientError } from "@/lib/api/client";
import { projectsService } from "@/lib/services/projects";

/** Create a project (POST /api/projects/quick) with an optional brief. */
export function ProjectFormModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (project: Project) => void;
}) {
  const [name, setName] = useState("");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const project = await projectsService.quickCreate({
        name: name.trim(),
        ...(brief.trim() ? { brief: brief.trim() } : {}),
      });
      setName("");
      setBrief("");
      onCreated(project);
      onClose();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : "Could not create the project. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New project"
      description="A project is the shared context for your chats, the lf CLI and agents."
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Name" hint="e.g. Checkout redesign">
          <Input
            id="project-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Project name"
            maxLength={120}
            autoFocus
            required
          />
        </Field>
        <Field label="Brief (optional)" hint="What you're building, the stack, constraints. You can edit it later.">
          <Textarea
            id="project-brief"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            rows={4}
            maxLength={20_000}
          />
        </Field>
        {error ? (
          <p role="alert" className="text-xs font-medium text-rose-500">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!name.trim()} loading={busy}>
            Create project
          </Button>
        </div>
      </form>
    </Modal>
  );
}
