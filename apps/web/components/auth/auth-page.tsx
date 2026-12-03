import { Suspense } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import SignInForm from "@/components/auth/SignInForm";
import { safeNextPath } from "@/lib/auth/next-path";
import { getServerSession } from "@/lib/server/auth-loader";

export type AuthSearchParams = { next?: string | string[]; mode?: string | string[]; reset?: string | string[] };

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Shared by /sign-in and /sign-up. `next` keeps its query string (team
 * invites are /team?invite=…) and is validated to stay on this site.
 */
export async function renderAuthPage(
  params: AuthSearchParams,
  forcedMode?: "signin" | "signup",
) {
  const rawNext = first(params.next);
  const explicitNext = rawNext ? safeNextPath(rawNext, "") || null : null;
  const mode = forcedMode ?? (first(params.mode) === "signup" ? "signup" : "signin");

  // Already signed in? Skip the form. A DB failure must not crash the page —
  // the form's own calls surface a readable error if the backend is down.
  let session = null;
  try {
    session = await getServerSession(await headers());
  } catch {
    session = null;
  }
  if (session) {
    redirect(explicitNext ?? "/home");
  }

  const notice = first(params.reset) === "1" ? "Your password was updated. Sign in with the new one." : null;

  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-bg">
          <p className="text-sm text-muted">Loading…</p>
        </div>
      }
    >
      <SignInForm initialMode={mode} next={explicitNext} notice={notice} />
    </Suspense>
  );
}
