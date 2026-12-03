import type { Metadata } from "next";
import Link from "next/link";
import { AuthMessage, AuthShell } from "@/components/auth/AuthShell";
import { ResendVerification } from "@/components/auth/ResendVerification";
import { safeNextPath } from "@/lib/auth/next-path";

export const metadata: Metadata = {
  title: "Verify your email",
  robots: { index: false, follow: false },
};

type Params = { error?: string | string[]; next?: string | string[] };

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** Better Auth error codes appended to the callback URL as `error=`. */
function describeError(code: string): string {
  switch (code.toUpperCase()) {
    case "TOKEN_EXPIRED":
      return "This verification link has expired. Send yourself a new one below.";
    case "INVALID_TOKEN":
      return "This verification link is not valid. It may have been used already — try signing in, or send a new link.";
    case "USER_NOT_FOUND":
      return "We could not find an account for this link. Sign up again to get a new one.";
    default:
      return "We could not verify your email with this link. Send yourself a new one below.";
  }
}

/**
 * Where the emailed verification link lands (Better Auth verifies the token,
 * then redirects here — with `error=` when it failed).
 */
export default async function VerifyEmailPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const error = first(params.error);
  const next = safeNextPath(first(params.next), "/onboarding");

  if (error) {
    return (
      <AuthShell title="This link didn't work">
        <div className="space-y-4">
          <AuthMessage tone="error">{describeError(error)}</AuthMessage>
          <ResendVerification next={next} label="Send a new link" />
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Email verified" description="Your account is ready. Let's set up your first project.">
      <Link
        href={next}
        className="btn-primary flex w-full items-center justify-center rounded-xl px-4 py-3 text-sm font-medium"
      >
        Continue
      </Link>
    </AuthShell>
  );
}
