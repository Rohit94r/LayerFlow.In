"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "@/components/ui/icons";
import { requestPasswordReset, resetPassword } from "@/lib/auth-client";
import { AuthField, AuthMessage } from "./AuthShell";

const NETWORK = "Could not reach LayerFlow. Check your connection and try again.";

function SubmitButton({ busy, children }: { busy: boolean; children: React.ReactNode }) {
  return (
    <button
      type="submit"
      disabled={busy}
      className="btn-primary flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-medium disabled:opacity-60"
    >
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
      {children}
    </button>
  );
}

/** Asks Better Auth to email a reset link that lands on /reset-password. */
export function ForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError("Please enter a valid email address.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await requestPasswordReset({
        email: address,
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (res?.error) {
        setError(res.error.message || "Could not send the reset email. Try again in a minute.");
      } else {
        setSentTo(address);
      }
    } catch {
      setError(NETWORK);
    } finally {
      setBusy(false);
    }
  }

  if (sentTo) {
    return (
      <AuthMessage tone="success">
        If an account exists for {sentTo}, a reset link is on its way. Check your inbox and spam folder.
      </AuthMessage>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3" noValidate>
      <AuthField
        id="forgot-email"
        label="Email"
        type="email"
        autoComplete="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="you@example.com"
        disabled={busy}
      />
      <SubmitButton busy={busy}>Send reset link</SubmitButton>
      {error ? <AuthMessage tone="error">{error}</AuthMessage> : null}
    </form>
  );
}

/** Sets the new password with the token from the emailed link. */
export function ResetPasswordForm({ token }: { token: string }) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await resetPassword({ newPassword: password, token });
      if (res?.error) {
        setError(
          /token/i.test(res.error.message ?? "") || res.error.code === "INVALID_TOKEN"
            ? "This reset link is invalid or has expired. Request a new one."
            : res.error.message || "Could not update the password. Try again.",
        );
        setBusy(false);
        return;
      }
      router.push("/sign-in?reset=1");
    } catch {
      setError(NETWORK);
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3" noValidate>
      <AuthField
        id="new-password"
        label="New password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="At least 8 characters"
        disabled={busy}
      />
      <AuthField
        id="confirm-password"
        label="Confirm new password"
        type="password"
        autoComplete="new-password"
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        placeholder="Re-enter the password"
        disabled={busy}
      />
      <SubmitButton busy={busy}>Update password</SubmitButton>
      {error ? <AuthMessage tone="error">{error}</AuthMessage> : null}
    </form>
  );
}
