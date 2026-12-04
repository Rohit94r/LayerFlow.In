import { randomUUID } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { vi } from "vitest";

/**
 * Shared fakes for billing tests. The real Dodo API is never called: the
 * SDK's network resources are replaced (see `fakeDodoModule`), while webhook
 * signature verification stays the SDK's own.
 */

export const WEBHOOK_SECRET =
  "whsec_" + Buffer.from("layerflow-test-webhook-secret-key").toString("base64");

/** Env every billing test sets before anything calls getEnv(). */
export function setBillingEnv(): void {
  const env = process.env as Record<string, string>;
  env.DODO_PAYMENTS_WEBHOOK_KEY = WEBHOOK_SECRET;
  env.DODO_PAYMENTS_ENVIRONMENT = "test_mode";
  env.DODO_PAYMENTS_API_KEY = "dodo_test_sk_ci";
  env.DODO_PRODUCT_PRO = "pdt_test_pro";
  env.DODO_PRODUCT_MAX = "pdt_test_max";
}

export interface DodoFakes {
  checkoutCreate: ReturnType<typeof vi.fn>;
  changePlan: ReturnType<typeof vi.fn>;
  portalCreate: ReturnType<typeof vi.fn>;
}

/**
 * vi.mock("dodopayments") factory body: a subclass of the real client whose
 * checkout, subscription and customer-portal resources are the given fakes.
 */
export async function fakeDodoModule(
  importOriginal: () => Promise<typeof import("dodopayments")>,
  fakes: DodoFakes,
) {
  const actual = await importOriginal();
  const Real = actual.default;
  class FakeDodo extends Real {
    constructor(opts: ConstructorParameters<typeof Real>[0]) {
      super(opts);
      const self = this as unknown as Record<string, unknown>;
      self.checkoutSessions = { create: fakes.checkoutCreate };
      self.subscriptions = { changePlan: fakes.changePlan };
      self.customers = { customerPortal: { create: fakes.portalCreate } };
    }
  }
  return { ...actual, default: FakeDodo };
}

/** A signed Standard-Webhooks delivery, as Dodo sends it. */
export function signWebhook(payload: unknown): { body: string; headers: Record<string, string> } {
  const webhook = new Webhook(WEBHOOK_SECRET);
  const id = randomUUID();
  const timestamp = new Date();
  const body = JSON.stringify(payload);
  return {
    body,
    headers: {
      "webhook-id": id,
      "webhook-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
      "webhook-signature": webhook.sign(id, timestamp, body),
    },
  };
}
