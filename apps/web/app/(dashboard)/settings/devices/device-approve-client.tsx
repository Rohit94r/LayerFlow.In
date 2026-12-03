"use client";

import Link from "next/link";
import { useState } from "react";
import { PageHeader } from "@/components/shared/page-header";
import { Panel, PanelBody } from "@/components/ui/panel";
import { Button, buttonClassName } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { useSession } from "@/lib/auth-client";
import { apiFetch, ApiClientError } from "@/lib/api/client";
import { normalizeUserCode } from "@/lib/auth/device-code";

type Outcome = { kind: "approved" | "denied" } | { kind: "error"; message: string } | null;

export default function DeviceApproveClient({ initialCode }: { initialCode: string }) {
  const session = useSession();
  const [code, setCode] = useState(normalizeUserCode(initialCode));
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);

  async function decide(action: "approve" | "deny") {
    setBusy(action);
    setOutcome(null);
    try {
      await apiFetch("/api/v1/auth/approve", { method: "POST", body: { user_code: normalizeUserCode(code), action } });
      setOutcome({ kind: action === "approve" ? "approved" : "denied" });
    } catch (err) {
      const message =
        err instanceof ApiClientError && err.status === 404
          ? "That code is wrong or has expired. Run `lf login --browser` again to get a new one."
          : err instanceof Error
            ? err.message
            : "Something went wrong.";
      setOutcome({ kind: "error", message });
    } finally {
      setBusy(null);
    }
  }

  const next = `/settings/devices${code ? `?code=${encodeURIComponent(code)}` : ""}`;

  return (
    <div className="mx-auto flex max-w-xl flex-col gap-6">
      <PageHeader
        title="Approve CLI sign-in"
        description="Your terminal is asking to sign in to LayerFlow. Only approve a code you see in your own terminal right now."
      />
      <Panel>
        <PanelBody className="flex flex-col gap-4">
          {!session.data && !session.isPending ? (
            <p className="text-sm">
              <Link className={buttonClassName("primary", "md")} href={`/sign-in?next=${encodeURIComponent(next)}`}>
                Sign in to continue
              </Link>
            </p>
          ) : outcome?.kind === "approved" ? (
            <p role="status" className="text-sm">
              Approved. Go back to your terminal — <code>lf</code> is signed in to this workspace.
            </p>
          ) : outcome?.kind === "denied" ? (
            <p role="status" className="text-sm">
              Denied. The terminal will not be signed in.
            </p>
          ) : (
            <>
              <Field label="Code shown in your terminal" hint="Format XXXX-XXXX">
                <Input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="ABCD-EFGH"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Device code"
                  className="font-mono tracking-widest"
                />
              </Field>
              {outcome?.kind === "error" ? (
                <p role="alert" className="text-sm text-crimson">
                  {outcome.message}
                </p>
              ) : null}
              <div className="flex gap-3">
                <Button onClick={() => decide("approve")} loading={busy === "approve"} disabled={!code || busy !== null}>
                  Approve
                </Button>
                <Button variant="outline" onClick={() => decide("deny")} loading={busy === "deny"} disabled={!code || busy !== null}>
                  Deny
                </Button>
              </div>
            </>
          )}
        </PanelBody>
      </Panel>
    </div>
  );
}
