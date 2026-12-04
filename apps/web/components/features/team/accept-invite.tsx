"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Loader2, AlertTriangle } from "@/components/ui/icons";
import { teamService } from "@/lib/services/team";

/**
 * Accepts a workspace invitation while team management is turned off
 * (FEATURE_TEAM). Invitations sent before the switch keep working; nothing
 * else of the team UI is shown.
 */
export function AcceptInvite({ token }: { token: string }) {
  const started = useRef(false);
  const [state, setState] = useState<
    { kind: "busy" } | { kind: "done"; workspace: string } | { kind: "error"; message: string }
  >({ kind: "busy" });

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    teamService
      .accept(token)
      .then((res) => setState({ kind: "done", workspace: res.workspaceName }))
      .catch((e: unknown) =>
        setState({ kind: "error", message: e instanceof Error ? e.message : "Could not accept the invitation" }),
      );
  }, [token]);

  if (state.kind === "busy") {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Accepting your invitation…
      </p>
    );
  }
  if (state.kind === "error") {
    return (
      <p role="alert" className="flex items-center gap-2 text-sm text-crimson">
        <AlertTriangle className="h-4 w-4" aria-hidden /> {state.message}
      </p>
    );
  }
  return (
    <div role="status" className="space-y-2 text-sm text-ink">
      <p className="flex items-center gap-2">
        <CheckCircle2 className="h-4 w-4 text-emerald-500" aria-hidden /> You joined {state.workspace}.
      </p>
      <Link href="/home" className="text-brand hover:underline">
        Go to your workspace
      </Link>
    </div>
  );
}
