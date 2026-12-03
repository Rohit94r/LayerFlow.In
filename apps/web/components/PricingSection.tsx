import Link from "next/link";
import { PLANS } from "@/lib/data/marketing";

/**
 * Landing-page pricing. Names, prices and features come from PLANS, which is
 * built from @layerflow/contracts (plans.ts) — the module the API gates and
 * checks out with. Never hand-write a price here.
 */
const TAGLINES: Record<string, string> = {
  free: "Free forever",
  pro: "For engineers & builders",
  team: "For engineering squads",
};

export default function PricingSection() {
  return (
    <section className="v2s" id="pricing">
      <div className="wrap">
        <div className="wrap-narrow">
          <h2 className="rv rv-d1">
            Transparent pricing.{" "}
            <span className="serif" style={{ color: "#ea580c" }}>
              Zero token markup.
            </span>
          </h2>
          <p className="lede rv rv-d2">
            Start free with your own API keys. Upgrade when you need unlimited gateway
            requests, a shared key vault, and team-wide budget control.
          </p>
        </div>

        <div className="plans">
          {PLANS.map((plan, i) => (
            <div
              key={plan.id}
              className={["plan", "rv", plan.highlighted ? "hot mid" : "", i > 0 ? `rv-d${i}` : ""]
                .filter(Boolean)
                .join(" ")}
            >
              {plan.badge ? (
                <div
                  className="flag"
                  style={{ backgroundColor: "#f97316", boxShadow: "0 2px 10px rgba(249,115,22,0.4)" }}
                >
                  {plan.badge}
                </div>
              ) : null}
              <h3>{plan.name}</h3>
              <div className="macs">{TAGLINES[plan.id] ?? plan.description}</div>
              <div className="price">
                <span className="n" style={plan.highlighted ? { color: "#ea580c" } : undefined}>
                  {plan.price}
                </span>
                <span className="once">
                  {plan.price === "$0" ? "no card needed" : plan.period ? "per month" : "per contract"}
                </span>
              </div>
              <ul>
                {plan.features.slice(0, 4).map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
              <Link
                href={plan.href}
                className="cta-pill"
                style={
                  plan.highlighted
                    ? { backgroundColor: "#f97316", color: "#fff", boxShadow: "0 4px 18px rgba(249,115,22,0.4)" }
                    : undefined
                }
              >
                {plan.cta}
              </Link>
            </div>
          ))}
        </div>

        <div className="pricing-foot">
          Prices in USD. All plans support 100% Bring-Your-Own-Key (BYOK) with 0% token margin.{" "}
          <Link style={{ color: "#ea580c", fontWeight: 600 }} href="/pricing">
            Compare plans in full.
          </Link>
        </div>
      </div>
    </section>
  );
}
