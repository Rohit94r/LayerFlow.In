import type { Metadata } from "next";
import Link from "next/link";
import { AuthMessage, AuthShell } from "@/components/auth/AuthShell";
import { ResetPasswordForm } from "@/components/auth/PasswordForms";

export const metadata: Metadata = {
  title: "Choose a new password",
  robots: { index: false, follow: false },
};

type Params = { token?: string | string[]; error?: string | string[] };

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** Better Auth redirects the emailed link here as `?token=…` or `?error=INVALID_TOKEN`. */
export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const token = first(params.token);

  if (first(params.error) || !token) {
    return (
      <AuthShell title="This reset link didn't work">
        <div className="space-y-4">
          <AuthMessage tone="error">
            The link is invalid or has expired. Reset links work once and only for a short time.
          </AuthMessage>
          <Link
            href="/forgot-password"
            className="btn-primary flex w-full items-center justify-center rounded-xl px-4 py-3 text-sm font-medium"
          >
            Send a new link
          </Link>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Choose a new password">
      <ResetPasswordForm token={token} />
    </AuthShell>
  );
}
