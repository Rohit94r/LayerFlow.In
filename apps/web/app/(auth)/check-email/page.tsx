import type { Metadata } from "next";
import Link from "next/link";
import { AuthShell } from "@/components/auth/AuthShell";
import { ResendVerification } from "@/components/auth/ResendVerification";
import { safeNextPath, withNext } from "@/lib/auth/next-path";

export const metadata: Metadata = {
  title: "Check your email",
  robots: { index: false, follow: false },
};

type Params = { email?: string | string[]; next?: string | string[] };

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** After sign-up when the account must verify its email before using the app. */
export default async function CheckEmailPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const email = first(params.email)?.slice(0, 320) ?? null;
  const next = safeNextPath(first(params.next), "/onboarding");

  return (
    <AuthShell
      title="Check your email"
      description={
        email ? (
          <>
            We sent a verification link to <strong className="text-ink">{email}</strong>. Open it to
            finish creating your account.
          </>
        ) : (
          "We sent you a verification link. Open it to finish creating your account."
        )
      }
    >
      <div className="space-y-4">
        <p className="text-xs leading-5 text-faint">
          No email after a minute? Check your spam folder, or send a new link.
        </p>
        <ResendVerification email={email} next={next} />
        <p className="text-center text-xs text-muted">
          Wrong address?{" "}
          <Link href={withNext("/sign-up", next, "/onboarding")} className="text-brand hover:underline">
            Sign up again
          </Link>
        </p>
      </div>
    </AuthShell>
  );
}
