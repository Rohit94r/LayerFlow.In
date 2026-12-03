import { ArrowRight } from "@/components/ui/icons";
import { ButtonLink } from "@/components/marketing/Button";
import { softCardClass } from "@/components/marketing/Section";
import { cn } from "@/lib/utils";

/** Closing call to action under blog posts and category listings. */
export default function BlogCta({ className }: { className?: string }) {
  return (
    <div className={cn(softCardClass, "px-6 py-10 text-center sm:px-10", className)}>
      <h2 className="text-2xl font-semibold tracking-tight text-ink">
        Try LayerFlow on your next project
      </h2>
      <p className="mx-auto mt-3 max-w-md text-[15px] leading-relaxed text-muted">
        Plan in chat, build from the terminal, and keep the context between them.
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-3">
        <ButtonLink href="/sign-up">
          Get started <ArrowRight size={16} />
        </ButtonLink>
        <ButtonLink href="/pricing" variant="secondary">
          Pricing
        </ButtonLink>
      </div>
    </div>
  );
}
