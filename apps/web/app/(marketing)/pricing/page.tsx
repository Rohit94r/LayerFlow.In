import Link from "next/link";
import type { Metadata } from "next";
import {
  PLAN_COMPARISON,
  PLAN_LABELS,
  PLAN_PRICES,
  PUBLIC_PLAN_IDS,
  formatPlanPrice,
} from "@layerflow/contracts";
import { Container, PageHeader, Section, SectionHeader, cardClass } from "@/components/marketing/Section";
import { PlanCards } from "@/components/marketing/PlanCards";
import { Check, Minus } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import { appConfig } from "@/lib/config/site";

export const metadata: Metadata = {
  title: "Pricing",
  description: `LayerFlow pricing — ${PUBLIC_PLAN_IDS.map((id) =>
    PLAN_PRICES[id] > 0 ? `${PLAN_LABELS[id]} ${formatPlanPrice(id)}/month` : `${PLAN_LABELS[id]} trial`,
  ).join(", ")}. Clear usage limits on every plan, no surprise charges.`,
  alternates: { canonical: "/pricing" },
  openGraph: { url: "/pricing" },
};

const NOTES = [
  {
    title: "Clear limits, no surprise bills",
    body: "Every plan has a managed AI allowance. When you reach it, managed requests stop. We never charge more without your consent.",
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

function Cell({ value }: { value: string | boolean }) {
  if (value === true) {
    return (
      <>
        <Check size={16} className="mx-auto text-brand" aria-hidden />
        <span className="sr-only">Included</span>
      </>
    );
  }
  if (value === false) {
    return (
      <>
        <Minus size={16} className="mx-auto text-faint" aria-hidden />
        <span className="sr-only">Not included</span>
      </>
    );
  }
  return <span className="text-ink">{value}</span>;
}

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
            Prices in Indian rupees (₹), billed monthly. Model list prices are on the{" "}
            <Link href="/pricing/models" className="text-brand hover:underline">
              model prices
            </Link>{" "}
            page.
          </p>
        </Container>
      </section>

      <Section aria-labelledby="compare-plans-title">
        <SectionHeader id="compare-plans-title" title="Compare plans" />
        <div className={cn(cardClass, "mt-10 overflow-x-auto")}>
          <table className="w-full min-w-[36rem] text-left text-sm">
            <caption className="sr-only">Features included in each LayerFlow plan</caption>
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className="px-5 py-4 font-medium text-muted">
                  Feature
                </th>
                {PUBLIC_PLAN_IDS.map((id) => (
                  <th key={id} scope="col" className="px-5 py-4 text-center font-semibold text-ink">
                    {PLAN_LABELS[id]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PLAN_COMPARISON.map((row) => (
                <tr key={row.label} className="border-b border-border last:border-0">
                  <th scope="row" className="px-5 py-3.5 font-normal text-muted">
                    {row.label}
                  </th>
                  {PUBLIC_PLAN_IDS.map((id) => (
                    <td key={id} className="px-5 py-3.5 text-center">
                      <Cell value={row.values[id]} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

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
          Questions about a plan?{" "}
          <a href={`mailto:${appConfig.supportEmail}`} className="text-brand hover:underline">
            {appConfig.supportEmail}
          </a>
        </p>
      </Section>
    </>
  );
}
