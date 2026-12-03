import { Check } from "@/components/ui/icons";
import { PLANS } from "@/lib/data/marketing";
import { ButtonLink } from "@/components/marketing/Button";
import { cardClass, strongCardClass } from "@/components/marketing/Section";
import { cn } from "@/lib/utils";

/**
 * Plan cards for the landing page and /pricing. Names, prices, features and
 * CTAs all come from PLANS, which is built from @layerflow/contracts
 * (plans.ts) — the module the API gates and checks out with. Never write a
 * price here.
 */
export function PlanCards() {
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      {PLANS.map((plan) => (
        <article
          key={plan.id}
          className={cn(
            plan.highlighted ? strongCardClass : cardClass,
            "relative flex flex-col p-6 sm:p-8",
          )}
        >
          <div className="flex h-7 items-center justify-between gap-3">
            <h3 className="text-lg font-semibold text-ink">{plan.name}</h3>
            {plan.badge ? (
              <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs font-medium text-ink">
                {plan.badge}
              </span>
            ) : null}
          </div>
          <p className="mt-2 min-h-[3rem] text-sm leading-relaxed text-muted">{plan.description}</p>

          <p className="mt-6 flex items-baseline gap-1.5">
            <span className="text-4xl font-semibold tracking-tight text-ink">{plan.price}</span>
            {plan.period ? <span className="text-sm text-muted">{plan.period}</span> : null}
          </p>

          <ButtonLink
            href={plan.href}
            variant={plan.highlighted ? "primary" : "secondary"}
            size="lg"
            className="mt-6 w-full"
          >
            {plan.cta}
          </ButtonLink>

          <ul className="mt-8 space-y-3 border-t border-border pt-6">
            {plan.features.map((f) => (
              <li key={f} className="flex gap-2.5 text-sm leading-relaxed text-muted">
                <Check size={16} className="mt-0.5 shrink-0 text-brand" />
                {f}
              </li>
            ))}
          </ul>
        </article>
      ))}
    </div>
  );
}
