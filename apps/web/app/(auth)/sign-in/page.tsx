import type { Metadata } from "next";
import { renderAuthPage, type AuthSearchParams } from "@/components/auth/auth-page";

export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in to LayerFlow with email and password or Google to open your AI workspace.",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function SignInPage({ searchParams }: { searchParams: Promise<AuthSearchParams> }) {
  return renderAuthPage(await searchParams);
}
