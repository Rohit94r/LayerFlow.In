"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { CreditCard } from "@/components/ui/icons";
import { appConfig } from "@/lib/config/site";
import { billingService } from "@/lib/services/billing";

/**
 * Opens the payment provider's customer portal (POST /api/billing/portal →
 * { url }) to change the card, cancel or download invoices. When the portal
 * is not available, says how to reach a person instead of failing silently.
 */
export function ManageSubscriptionButton() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function open() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const { url } = await billingService.portal();
      window.location.assign(url);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button
        variant="outline"
        size="sm"
        loading={busy}
        icon={<CreditCard className="h-3.5 w-3.5" />}
        onClick={() => void open()}
      >
        Manage subscription
      </Button>
      {failed ? (
        <p role="alert" className="text-xs text-muted">
          The billing portal could not be opened. To change or cancel your plan, email{" "}
          <a className="text-brand hover:underline" href={`mailto:${appConfig.supportEmail}?subject=Manage%20subscription`}>
            {appConfig.supportEmail}
          </a>
          .
        </p>
      ) : null}
    </div>
  );
}
