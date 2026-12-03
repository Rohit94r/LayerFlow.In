import type { Metadata } from "next";
import { renderAuthPage } from "@/components/auth/auth-page";

export const metadata: Metadata = {
  title: "Create your account",
  description: "Create a free LayerFlow account. No credit card required.",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

/** Deep link for "Start free" — opens the form in sign-up mode. */
export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  return renderAuthPage(await searchParams, "signup");
}
