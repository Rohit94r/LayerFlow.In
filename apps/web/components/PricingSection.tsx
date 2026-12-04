import Link from "next/link";
import { Section, SectionHeader } from "@/components/marketing/Section";
import { PlanCards } from "@/components/marketing/PlanCards";

/** Landing-page pricing. Plan data comes from PLANS via PlanCards. */
export default function PricingSection() {
  return (
    <Section id="pricing" aria-labelledby="pricing-title">
      <SectionHeader
        id="pricing-title"
        eyebrow="Pricing"
        title="Start free. Upgrade when it earns its place."
        lede="Every plan has clear usage limits. When you reach one, requests stop. You are never billed for usage you did not agree to."
      />
      <div className="mt-12">
        <PlanCards />
      </div>
      <p className="mt-8 text-sm text-faint">
        Prices in Indian rupees (₹), billed monthly.{" "}
        <Link href="/pricing" className="text-brand hover:underline">
          Compare plans in full
        </Link>
      </p>
    </Section>
  );
}
