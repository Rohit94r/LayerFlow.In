import type { Metadata } from "next";
import { ArrowRight } from "@/components/ui/icons";
import { ButtonLink } from "@/components/marketing/Button";
import { Container, PageHeader } from "@/components/marketing/Section";
import { ModelPriceTable } from "@/components/marketing/model-price-table";
import { PRICE_ROWS, sortByInputCost } from "@/lib/data/model-comparison";

export const metadata: Metadata = {
  title: "AI model prices 2026 — GPT, Claude, Gemini, DeepSeek per 1M tokens",
  description:
    "Live AI model price comparison: GPT-4o, GPT-4.1, Claude Sonnet 4 / Opus 4, Gemini 3.1 Pro, DeepSeek, Groq Llama and more — input and output price per 1M tokens, context window, tool/vision support.",
  alternates: { canonical: "/pricing/models" },
  openGraph: { url: "/pricing/models" },
};

export default function ModelsPage() {
  const rows = sortByInputCost(PRICE_ROWS);

  return (
    <>
      <PageHeader
        eyebrow="Model prices"
        title="AI model prices, side by side"
        lede="List prices per 1M tokens from the major providers — OpenAI, Anthropic, Google, DeepSeek, Groq, xAI, Moonshot and OpenRouter. Sorted cheapest first."
      />

      <section className="pb-16 sm:pb-24">
        <Container>
          <ModelPriceTable rows={rows} markCheapest markBestContext />
          <p className="mt-4 text-sm text-faint">
            Provider list prices in USD per 1&nbsp;M tokens, read from the LayerFlow model registry
            (the same catalog the gateway prices against). Cached-input discounts aren&apos;t shown.
            Always check the provider for the final rate.
          </p>

          <div className="mt-12 flex flex-col items-start gap-4 rounded-xl border border-border bg-bg-soft p-6 sm:flex-row sm:items-center sm:justify-between sm:p-8">
            <div>
              <h2 className="text-xl font-semibold text-ink">Not sure which model to use?</h2>
              <p className="mt-1 text-[15px] text-muted">
                See the cheapest option for everyday, balanced and flagship work.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <ButtonLink href="/pricing/models/compare">
                Cheapest by class <ArrowRight size={16} />
              </ButtonLink>
              <ButtonLink href="/pricing" variant="secondary">
                LayerFlow plans
              </ButtonLink>
            </div>
          </div>
        </Container>
      </section>
    </>
  );
}
