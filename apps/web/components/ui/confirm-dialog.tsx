"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

/**
 * Yes/no confirmation for actions that are hard to undo (revoke a key,
 * pause all AI, suspend a user). Focus starts on Cancel so Enter never
 * confirms by accident; Escape and the backdrop close it.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel = "Confirm",
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  children?: ReactNode;
  confirmLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal open={open} onClose={busy ? () => undefined : onCancel} title={title}>
      {children ? <div className="text-sm leading-relaxed text-muted">{children}</div> : null}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onCancel} disabled={busy} autoFocus>
          Cancel
        </Button>
        <Button variant={destructive ? "danger" : "primary"} size="sm" onClick={onConfirm} loading={busy}>
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}
