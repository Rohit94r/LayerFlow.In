# Unit economics

Status: **UNVERIFIED model.** Every input below is an assumption or a configured default, not a measurement. No real payment, fee, tax, or inference bill has been observed. Checklist #40 is NEEDS-PAYMENT.
The only test that touches this is `apps/api/src/test/billing-plans.test.ts` ("default managed-AI caps stay below the plan prices"), which checks the configured numbers, not real costs.

## Assumptions

| Input | Value | Source | Status |
|---|---|---|---|
| Pro price | ₹999 / month | `packages/contracts/src/plans.ts`, PRODUCT-V1 §2 | Configured; pricing experiment |
| Max price | ₹1,999 / month | same | Configured; pricing experiment |
| Pro managed cap | $4.50 / month | default, `docs/V1-PLAN.md` §6 | Default; admin-editable |
| Max managed cap | $10 / month | same | Default; admin-editable |
| Global caps | $20 / day, $300 / month | `docs/V1-PLAN.md` §6 (GW defaults) | Default; admin-editable |
| INR per USD (FX) | 85, 90, 95 shown as a sensitivity | none | ASSUMPTION, not a quote |
| Actual usage per user | unknown | none | NOT MEASURED |

## Formula

Per paying user per month, in ₹:

```
worst-case inference = cap_USD x FX
gross room           = price - worst-case inference
contribution         = price - (actual_inference + payment_fee + tax + storage + backups + retries + agent_usage + support)
                       - (fixed costs / paying users)
```

The cap is a ceiling the server enforces, not expected use. Real `actual_inference` is below the cap for most users and equal to it for heavy ones.
Payment fee, tax (GST), VPS, database, email, backups, retries, agent runs and founder time are all UNKNOWN here and must be filled in before this document says anything about profit.

## Arithmetic on the stated assumptions only

Worst case: a user spends the full cap. Before fees, tax and fixed costs.

| Plan | FX | Inference at cap (₹) | Share of price | Room left (₹) |
|---|---|---|---|---|
| Pro ₹999, $4.50 | 85 | 382.50 | 38.3% | 616.50 |
| Pro | 90 | 405.00 | 40.5% | 594.00 |
| Pro | 95 | 427.50 | 42.8% | 571.50 |
| Max ₹1,999, $10 | 85 | 850.00 | 42.5% | 1,149.00 |
| Max | 90 | 900.00 | 45.0% | 1,099.00 |
| Max | 95 | 950.00 | 47.5% | 1,049.00 |

Exposure from the global monthly cap: $300 / $4.50 = about 66.7 Pro users at full cap, or 30 Max users at $10.

For reference, the strategy appendix's prior estimate (20 x ₹999 = ₹19,980 MRR) is preserved from the source document and was not re-verified (PRODUCT-V1 §2).

## To make this real (inputs, in order)

1. Cost per successful task from the benchmark (`AI-BENCHMARK.md`), then average tasks per user per month from beta usage.
2. Payment-provider fee and tax treatment from a Dodo sandbox/live statement.
3. VPS, database, email, backup storage invoices.
4. Renewal and failed-payment behaviour from the sandbox run.
5. Replace each ASSUMPTION row above with a dated, sourced value.
