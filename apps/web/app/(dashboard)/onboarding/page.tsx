import type { Metadata } from "next";
import { OnboardingFlow, type OnboardingStep } from "@/components/features/onboarding/onboarding-flow";

export const metadata: Metadata = { title: "Set up LayerFlow" };

const STEPS: OnboardingStep[] = ["project", "chat", "cli"];

/** First-run setup: project → first chat → connect the CLI. */
export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const rawStep = typeof params.step === "string" ? params.step : "project";
  const step = STEPS.includes(rawStep as OnboardingStep) ? (rawStep as OnboardingStep) : "project";
  const projectId = typeof params.project === "string" && params.project ? params.project : null;
  return <OnboardingFlow step={step} projectId={projectId} />;
}
