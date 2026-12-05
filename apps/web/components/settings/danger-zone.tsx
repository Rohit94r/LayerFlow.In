"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Download, Trash2 } from "@/components/ui/icons";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { ApiClientError } from "@/lib/api/client";
import { accountService } from "@/lib/services/account";

/**
 * Settings → General → Danger zone: download your data, delete your account
 * (PRODUCT-V1 §5.1). The server enforces every rule (recent sign-in, typed
 * email, no active paid subscription); this only explains them.
 */
export function DangerZone({ email }: { email: string }) {
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  async function download() {
    setExporting(true);
    setExportError(null);
    try {
      const data = await accountService.exportData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `layerflow-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setExportError("Could not prepare your export. Try again.");
    } finally {
      setExporting(false);
    }
  }

  return (
    <Panel className="border-rose-500/30">
      <PanelHeader
        title="Danger zone"
        description="Take your data with you, or delete your account"
        action={<AlertTriangle className="h-4 w-4 text-rose-400" />}
      />
      <PanelBody className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-ink">Export your data</p>
            <p className="mt-0.5 text-[12px] text-muted">
              A JSON file with your profile, workspaces, projects, chats, memories, agents and usage. No keys or
              passwords.
            </p>
            {exportError ? <p className="mt-1 text-[11px] text-rose-400">{exportError}</p> : null}
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={exporting}
            icon={<Download className="h-3.5 w-3.5" />}
            onClick={() => void download()}
          >
            Export data
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border pt-5">
          <div>
            <p className="text-sm font-medium text-ink">Delete account</p>
            <p className="mt-0.5 text-[12px] text-muted">
              Permanently deletes your account and the workspaces you own, with their projects, chats, memories,
              agents and API keys. This cannot be undone.
            </p>
          </div>
          <Button variant="danger" size="sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setOpen(true)}>
            Delete account
          </Button>
        </div>
      </PanelBody>
      {open ? <DeleteAccountDialog email={email} onClose={() => setOpen(false)} /> : null}
    </Panel>
  );
}

function deleteErrorMessage(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.code === "reauthentication_required") {
      return "For your security, sign out and sign in again, then delete your account within 15 minutes.";
    }
    if (err.code === "subscription_active") {
      return "You have an active paid subscription. Cancel it under Plan & billing → Manage subscription first.";
    }
    return err.message;
  }
  return "Could not delete your account. Try again.";
}

function DeleteAccountDialog({ email, onClose }: { email: string; onClose: () => void }) {
  const router = useRouter();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim().toLowerCase() === email.toLowerCase() && email.length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setError(null);
    try {
      await accountService.deleteAccount(typed.trim());
      // The session is gone: leave the dashboard and drop cached server data.
      router.replace("/");
      router.refresh();
    } catch (err) {
      setError(deleteErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={busy ? () => undefined : onClose}
      title="Delete your account?"
      description="Your account, the workspaces you own and everything in them are deleted. This cannot be undone."
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label={`Type ${email} to confirm`}>
          <Input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            aria-invalid={typed.length > 0 && !matches}
          />
        </Field>
        {error ? (
          <p role="alert" className="text-xs text-rose-400">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" size="sm" disabled={!matches} loading={busy}>
            Delete my account
          </Button>
        </div>
      </form>
    </Modal>
  );
}
