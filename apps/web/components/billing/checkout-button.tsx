"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { PaidPlanId } from "@layerflow/contracts";
import { Button } from "@/components/ui/button";
import type { ButtonProps } from "@/components/ui/button";
import { billingService } from "@/lib/services/billing";

/**
 * Buys or switches to a paid plan.
 *
 * mode "checkout" (no subscription yet): the server creates a Dodo hosted
 * checkout session (`/api/billing/checkout`) and we redirect to it.
 * mode "change" (already paying): `/api/billing/change-plan` asks Dodo to
 * switch the existing subscription; if Dodo needs a payment for the
 * difference we redirect to its page, otherwise we refresh and wait for the
 * webhook. Plan access only changes after the verified webhook — never from
 * this button or a redirect.
 */
export function CheckoutButton({
  plan,
  label,
  mode = "checkout",
  variant = "primary",
  size = "md",
  className,
}: {
  plan: PaidPlanId;
  label?: string;
  mode?: "checkout" | "change";
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  className?: string;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function startCheckout() {
    const res = await fetch("/api/billing/checkout", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan }),
    });
    const data = (await res.json()) as {
      checkout_url?: string;
      error?: { message?: string };
    };
    if (!res.ok || !data.checkout_url) {
      throw new Error(data.error?.message ?? "Could not start checkout. Please try again.");
    }
    window.location.assign(data.checkout_url);
  }

  async function changePlan() {
    const result = await billingService.changePlan(plan);
    if (result.payment_url) {
      window.location.assign(result.payment_url);
      return;
    }
    setNotice(
      result.effective_at === "next_billing_date"
        ? "Plan change scheduled for your next billing date."
        : "Plan change requested. Your plan updates once the payment provider confirms it.",
    );
    setLoading(false);
    router.refresh();
  }

  async function run() {
    if (loading) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === "change") await changePlan();
      else await startCheckout();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change your plan. Please try again.");
      setLoading(false);
    }
  }

  return (
    <div className="w-full">
      <Button variant={variant} size={size} className={className} loading={loading} onClick={() => void run()}>
        {label ?? "Upgrade"}
      </Button>
      {error ? <p className="mt-2 text-xs text-crimson">{error}</p> : null}
      {notice ? (
        <p role="status" className="mt-2 text-xs text-muted">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
