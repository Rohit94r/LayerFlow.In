import Link from "next/link";
import type { Metadata } from "next";
import { PLAN_IDS, PLAN_LABELS, PLAN_PRICES } from "@layerflow/contracts";
import { Container, PageHeader, Section, SectionHeader, cardClass } from "@/components/marketing/Section";
import { PlanCards } from "@/components/marketing/PlanCards";
import { cn } from "@/lib/utils";
import { appConfig } from "@/lib/config/site";

export const metadata: Metadata = {
  title: "Pricing",
  description: `LayerFlow pricing — ${PLAN_IDS.map((id) =>
    PLAN_PRICES[id] > 0
      ? `${PLAN_LABELS[id]} $${PLAN_PRICES[id]}/mo`
      : id === "free"
        ? `${PLAN_LABELS[id]} free`
        : PLAN_LABELS[id],
  ).join(", ")}. Clear usage limits on every plan, no surprise charges.`,
  alternates: { canonical: "/pricing" },
  openGraph: { url: "/pricing" },
};

const NOTES = [
  {
    title: "Clear limits, no surprise bills",
    body: "Every plan has a usage limit. When you reach it, requests stop. We never charge more without your consent.",
  },
  {
    title: "Your data stays yours",
    body: "We do not train models on your prompts or code, and we do not sell your data.",
  },
  {
    title: "Cancel any time",
    body: "Cancellation takes effect at the end of the billing period. You keep access until then.",
  },
];

export default function PricingPage() {
  return (
    <>
      <PageHeader
        eyebrow="Pricing"
        title="Simple plans for building with AI"
        lede="Start free with the CLI and chat. Upgrade when LayerFlow is part of how you ship."
      />

      <section className="pb-16 sm:pb-24">
        <Container>
          <PlanCards />
          <p className="mt-8 text-sm text-faint">
            Prices in USD, billed monthly. Model list prices are on the{" "}
            <Link href="/pricing/models" className="text-brand hover:underline">
              model prices
            </Link>{" "}
            page.
          </p>
        </Container>
      </section>

      <Section aria-labelledby="pricing-notes-title">
        <SectionHeader id="pricing-notes-title" title="What every plan includes" />
        <div className="mt-10 grid gap-6 md:grid-cols-3">
          {NOTES.map((n) => (
            <div key={n.title} className={cn(cardClass, "p-6")}>
              <h3 className="text-lg font-semibold text-ink">{n.title}</h3>
              <p className="mt-2 text-[15px] leading-relaxed text-muted">{n.body}</p>
            </div>
          ))}
        </div>
        <p className="mt-10 text-[15px] text-muted">
          Questions about a plan or a team setup?{" "}
          <a href={`mailto:${appConfig.supportEmail}`} className="text-brand hover:underline">
            {appConfig.supportEmail}
          </a>
        </p>
      </Section>
    </>
  );
}
