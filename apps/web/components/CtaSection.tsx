import { ArrowRight } from "@/components/ui/icons";
import { ButtonLink } from "@/components/marketing/Button";
import { Section } from "@/components/marketing/Section";
import { InstallCommand } from "@/components/marketing/InstallCommand";

export default function CtaSection() {
  return (
    <Section aria-labelledby="cta-title">
      <div className="rounded-2xl border border-border bg-bg-soft px-6 py-12 text-center sm:px-12 sm:py-16">
        <h2 id="cta-title" className="text-3xl font-semibold tracking-tight text-ink sm:text-4xl">
          Start anywhere. Continue anywhere.
        </h2>
        <p className="mx-auto mt-4 max-w-xl text-lg leading-relaxed text-muted">
          Create a free account, connect a project, and pick up the same work from the browser or
          the terminal.
        </p>
        <div className="mt-8 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center">
          <ButtonLink href="/sign-up" size="lg">
            Get started <ArrowRight size={16} />
          </ButtonLink>
          <div className="w-full min-w-0 sm:max-w-md">
            <InstallCommand onSurface />
          </div>
        </div>
      </div>
    </Section>
  );
}
