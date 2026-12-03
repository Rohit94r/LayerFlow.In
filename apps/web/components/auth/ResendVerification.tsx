"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "@/components/ui/icons";
import { sendVerificationEmail } from "@/lib/auth-client";
import { withNext } from "@/lib/auth/next-path";
import { AuthField, AuthMessage } from "./AuthShell";

const COOLDOWN_S = 30;

/** Where the emailed verification link lands. Defaults to onboarding. */
export function verificationCallbackUrl(next: string | null | undefined): string {
  return `${window.location.origin}${withNext("/verify-email", next, "/onboarding")}`;
}

/**
 * "Resend the verification email" — used on the check-email page, the
 * verify-email error page and the sign-in form when the account is not
 * verified yet. Shows an email field only when it does not know the address.
 */
export function ResendVerification({
  email: knownEmail,
  next,
  label = "Resend verification email",
}: {
  email?: string | null;
  next?: string | null;
  label?: string;
}) {
  const [email, setEmail] = useState(knownEmail ?? "");
  const [busy, setBusy] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [result, setResult] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = window.setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => window.clearTimeout(t);
  }, [cooldown]);

  async function resend() {
    const address = email.trim();
    if (!address || busy || cooldown > 0) return;
    setBusy(true);
    setResult(null);
    try {
      const res = await sendVerificationEmail({ email: address, callbackURL: verificationCallbackUrl(next) });
      if (res?.error) {
        setResult({ tone: "error", text: res.error.message || "Could not send the email. Try again in a minute." });
      } else {
        setResult({ tone: "success", text: `Sent. Check ${address} (and your spam folder).` });
        setCooldown(COOLDOWN_S);
      }
    } catch {
      setResult({ tone: "error", text: "Could not reach LayerFlow. Check your connection and try again." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      {knownEmail ? null : (
        <AuthField
          id="resend-email"
          label="Email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
        />
      )}
      <button
        type="button"
        onClick={() => void resend()}
        disabled={busy || cooldown > 0 || !email.trim()}
        className="flex w-full items-center justify-center gap-2 rounded-xl border border-border bg-surface px-4 py-2.5 text-sm font-medium text-ink transition hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-60"
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        {cooldown > 0 ? `${label} (${cooldown}s)` : label}
      </button>
      {result ? <AuthMessage tone={result.tone}>{result.text}</AuthMessage> : null}
    </div>
  );
}
