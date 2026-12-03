import type { Metadata } from "next";
import { ArrowRight } from "@/components/ui/icons";
import { ButtonLink } from "@/components/marketing/Button";
import { PageHeader, Section, SectionHeader, cardClass } from "@/components/marketing/Section";
import { cn } from "@/lib/utils";

const jsonLd = {
  "@context": "https://schema.org",
  "@type": "AboutPage",
  "@id": "https://layerflow.dev/about#page",
  name: "About LayerFlow",
  url: "https://layerflow.dev/about",
  description:
    "LayerFlow is a persistent AI development workspace that connects chat, a terminal CLI and developer agents through shared project context.",
  about: { "@id": "https://layerflow.dev/#org" },
};

export const metadata: Metadata = {
  title: "About",
  description:
    "LayerFlow is a persistent AI development workspace: chat, the lf terminal CLI and developer agents, connected by one project context.",
  alternates: { canonical: "/about" },
  openGraph: { url: "/about", type: "website" },
};

const PRINCIPLES = [
  {
    title: "The project is the unit",
    body: "Sessions, tasks, decisions, memory and agent runs belong to a project, not to a single conversation. That is what lets work continue across surfaces.",
  },
  {
    title: "You approve what changes",
    body: "The terminal agent shows every diff and asks before every command. Agent steps that change code wait for your approval.",
  },
  {
    title: "Clear limits, not unlimited promises",
    body: "Every plan has a usage limit you can see. When it is reached, requests stop rather than running up a bill.",
  },
  {
    title: "Your code is not training data",
    body: "We do not train models on your prompts, completions or code, and we do not sell your data.",
  },
];

export default function AboutPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <PageHeader
        eyebrow="About"
        title="Built so you never re-explain your project"
        lede="LayerFlow is a persistent AI development workspace for independent developers, indie hackers and small agencies. Chat, the lf terminal CLI and developer agents share one project context, so work started in one continues in the others."
      />

      <Section aria-labelledby="about-why-title">
        <div className="grid gap-10 lg:grid-cols-[1fr_1.4fr] lg:gap-16">
          <SectionHeader id="about-why-title" eyebrow="Why it exists" title="Context should outlive the chat" />
          <div className="space-y-5 text-[17px] leading-relaxed text-muted">
            <p>
              Most AI coding work is spread across a browser chat, a terminal tool and a handful of
              scripts. Each one starts from nothing, so you spend the first minutes of every session
              explaining the same codebase, the same constraints and the same decisions again.
            </p>
            <p>
              LayerFlow keeps that context with the project. A plan made in chat is there when you
              open the terminal. What the terminal agent learned is there when an agent runs
              overnight. And you can see what every one of them did.
            </p>
          </div>
        </div>
      </Section>

      <Section aria-labelledby="about-principles-title">
        <SectionHeader id="about-principles-title" eyebrow="Principles" title="What we hold ourselves to" />
        <div className="mt-12 grid gap-6 sm:grid-cols-2">
          {PRINCIPLES.map((p) => (
            <div key={p.title} className={cn(cardClass, "p-6")}>
              <h3 className="text-lg font-semibold text-ink">{p.title}</h3>
              <p className="mt-2 text-[15px] leading-relaxed text-muted">{p.body}</p>
            </div>
          ))}
        </div>
        <div className="mt-12 flex flex-wrap gap-3">
          <ButtonLink href="/sign-up" size="lg">
            Get started <ArrowRight size={16} />
          </ButtonLink>
          <ButtonLink href="/docs" variant="secondary" size="lg">
            Read the docs
          </ButtonLink>
        </div>
      </Section>
    </>
  );
}
