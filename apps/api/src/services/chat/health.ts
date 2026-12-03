import { and, eq, isNull } from "drizzle-orm";
import { PROVIDERS, type Provider } from "@layerflow/model-registry";
import type { ChatKeyHealth } from "@layerflow/contracts";
import { db } from "../../db/client";
import { providerKeys } from "../../db/schema/gateway";
import { providerKeyHealth, type ProviderKeyHealthRow } from "../../db/schema/chat";
import { resolvePlatformKey } from "../platform/providers";
import { redis } from "../../redis/client";

export type KeyStatus = "healthy" | "degrading" | "dead" | "expired";

export interface KeyHealthIdentity {
  workspaceId: string;
  provider: string;
  /** null for platform env keys. */
  keyId: string | null;
  /** Unique-per-key label — last 4 chars for BYOK, "platform:<provider>" for env keys. */
  keyHint: string;
}

// ── Per-provider rolling latency tracking ────────────────────

const LATENCY_WINDOW = 10; // keep last N observations
const LATENCY_PREFIX = "lf:provider-latency";

function latencyKey(workspaceId: string, provider: string): string {
  return `${LATENCY_PREFIX}:${workspaceId}:${provider}`;
}

/**
 * Record a successful provider call's latency for rolling-average tracking.
 * Stores last N observations as a Redis list; trimmed on every push.
 */
export async function recordProviderLatency(
  workspaceId: string,
  provider: string,
  latencyMs: number,
): Promise<void> {
  if (latencyMs < 0) return;
  try {
    const key = latencyKey(workspaceId, provider);
    await redis.lpush(key, String(latencyMs));
    await redis.ltrim(key, 0, LATENCY_WINDOW - 1);
    // Expire after 24h so stale data doesn't accumulate
    await redis.expire(key, 86400);
  } catch {
    // best-effort; latency is a nice-to-have
  }
}

/**
 * Get the rolling average latency for a provider (or null if insufficient data).
 */
export async function averageProviderLatency(
  workspaceId: string,
  provider: string,
): Promise<number | null> {
  try {
    const key = latencyKey(workspaceId, provider);
    const values = await redis.lrange(key, 0, LATENCY_WINDOW - 1);
    if (values.length < 3) return null; // need at least 3 samples
    const nums = values.map(Number).filter((n) => !isNaN(n));
    if (nums.length === 0) return null;
    return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
  } catch {
    return null;
  }
}

/** Sort providers by latency (fastest first). Useful for auto-fastest mode. */
export async function providersSortedByLatency(
  workspaceId: string,
  providers: string[],
): Promise<string[]> {
  const withLatency = await Promise.all(
    providers.map(async (p) => ({
      provider: p,
      avgLatency: await averageProviderLatency(workspaceId, p),
    })),
  );
  return withLatency
    .sort((a, b) => {
      // Known-latency providers sort before unknown
      if (a.avgLatency === null && b.avgLatency === null) return 0;
      if (a.avgLatency === null) return 1;
      if (b.avgLatency === null) return -1;
      return a.avgLatency - b.avgLatency;
    })
    .map((e) => e.provider);
}

// ── Key health tracking ─────────────────────────────────────
export async function markKeyHealthy(id: KeyHealthIdentity): Promise<void> {
  await db
    .insert(providerKeyHealth)
    .values({
      workspaceId: id.workspaceId,
      provider: id.provider,
      keyId: id.keyId,
      keyHint: id.keyHint,
      status: "healthy",
      consecutiveFailures: 0,
      lastStatusCode: null,
      lastErrorCode: null,
      lastErrorAt: null,
      cooldownUntil: null,
    })
    .onConflictDoUpdate({
      target: [
        providerKeyHealth.workspaceId,
        providerKeyHealth.provider,
        providerKeyHealth.keyHint,
      ],
      set: {
        keyId: id.keyId,
        status: "healthy",
        consecutiveFailures: 0,
        lastStatusCode: null,
        lastErrorCode: null,
        lastErrorAt: null,
        cooldownUntil: null,
      },
    });
}

/**
 * Record a provider-call failure and derive the key status:
 *   401/403  → dead     (invalid / revoked key)
 *   402      → expired  (quota exceeded)
 *   429      → degrading + short cooldown (rate limited)
 *   other    → degrading (provider outage, not the key)
 *
 * Billing/quota wording in the error body (no credits, insufficient balance,
 * quota exceeded, suspended) upgrades any status to `expired` — the key is
 * fine but the account is out of money, so it should not be retried on the
 * next message (failover skips it until the account is topped up).
 */
export async function markKeyFailed(
  id: KeyHealthIdentity,
  input: { statusCode: number; code?: string; errorMessage?: string; cooldownSeconds?: number },
): Promise<void> {
  const billingLike = /no credits|insufficient balance|insufficient_quota|quota exceeded|billing|suspended|payment required/i;
  const isBilling = Boolean(
    (input.code ?? "").match(billingLike) ||
      (input.errorMessage ?? "").match(billingLike),
  );
  let status: KeyStatus =
    input.statusCode === 401 || input.statusCode === 403
      ? "dead"
      : input.statusCode === 402
        ? "expired"
        : "degrading";

  if (status !== "dead" && isBilling) status = "expired";

  // Platform keys are shared by every tenant, and this row is one tenant's
  // view of it. A failure there opens a short per-tenant breaker instead of
  // the 6h dead/expired block, so it never sticks for long and never spills
  // over to other workspaces (and an operator's key fix is seen quickly).
  let cooldownSeconds = input.cooldownSeconds;
  if (id.keyId === null && (status === "dead" || status === "expired")) {
    status = "degrading";
    cooldownSeconds = Math.max(cooldownSeconds ?? 0, PLATFORM_KEY_COOLDOWN_SECONDS);
  }

  const existing = await db.query.providerKeyHealth.findFirst({
    where: and(
      eq(providerKeyHealth.workspaceId, id.workspaceId),
      eq(providerKeyHealth.provider, id.provider),
      eq(providerKeyHealth.keyHint, id.keyHint),
    ),
  });

  const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
  const cooldownUntil =
    status === "degrading" && cooldownSeconds
      ? new Date(Date.now() + cooldownSeconds * 1000)
      : null;

  await db
    .insert(providerKeyHealth)
    .values({
      workspaceId: id.workspaceId,
      provider: id.provider,
      keyId: id.keyId,
      keyHint: id.keyHint,
      status,
      consecutiveFailures,
      lastStatusCode: input.statusCode ?? null,
      lastErrorCode: input.code ?? null,
      lastErrorAt: new Date(),
      cooldownUntil,
    })
    .onConflictDoUpdate({
      target: [
        providerKeyHealth.workspaceId,
        providerKeyHealth.provider,
        providerKeyHealth.keyHint,
      ],
      set: {
        keyId: id.keyId,
        status,
        consecutiveFailures,
        lastStatusCode: input.statusCode ?? null,
        lastErrorCode: input.code ?? null,
        lastErrorAt: new Date(),
        cooldownUntil,
      },
    });
}

/** All recorded health rows for a workspace, for the router and the picker. */
export async function listKeyHealth(workspaceId: string): Promise<ProviderKeyHealthRow[]> {
  return db.query.providerKeyHealth.findMany({
    where: eq(providerKeyHealth.workspaceId, workspaceId),
  });
}

/**
 * A key is usable when it is not dead/expired and not inside a cooldown
 * window. Keys with no recorded health row count as usable (unknown = try).
 *
 * `dead`/`expired` keys are NOT blocked forever: after a grace window they
 * are re-probed once. Otherwise a top-up or key rotation would never be seen —
 * the key stays excluded forever because it is never tried again.
 */
export function isKeyUsable(row: ProviderKeyHealthRow | undefined, now = new Date()): boolean {
  if (!row) return true;
  if (row.status === "dead" || row.status === "expired") {
    if (!row.lastErrorAt) return false;
    const staleMs = now.getTime() - row.lastErrorAt.getTime();
    if (staleMs > KEY_REPROBE_GRACE_MS) return true;
    return false;
  }
  if (row.cooldownUntil && row.cooldownUntil > now) return false;
  return true;
}

/** Re-probe dead/expired keys after this window so restored keys can recover. */
export const KEY_REPROBE_GRACE_MS = 6 * 60 * 60 * 1000; // 6h

/** Per-tenant breaker window for a platform key that answered 401/402/403. */
export const PLATFORM_KEY_COOLDOWN_SECONDS = 300;

/** Stable health identity for a platform env key. */
export function platformKeyIdentity(
  workspaceId: string,
  provider: string,
): KeyHealthIdentity {
  return { workspaceId, provider, keyId: null, keyHint: `platform:${provider}` };
}

/**
 * True when a provider has at least one usable key (workspace BYOK or the
 * platform env fallback) that is not dead/expired and not in cooldown.
 * Unknown keys count as usable (no health row yet = try first).
 */
export async function hasUsableProviderKey(
  workspaceId: string,
  provider: Provider,
): Promise<boolean> {
  const [byok, healthRows] = await Promise.all([
    db.query.providerKeys.findMany({
      where: and(
        eq(providerKeys.workspaceId, workspaceId),
        eq(providerKeys.provider, provider),
        isNull(providerKeys.revokedAt),
      ),
    }),
    listKeyHealth(workspaceId),
  ]);
  const healthByHint = new Map(healthRows.map((h) => [h.keyHint, h]));
  if (byok.some((row) => isKeyUsable(healthByHint.get(row.keyHint)))) return true;
  return Boolean(
    (await resolvePlatformKey(provider)) &&
      isKeyUsable(healthByHint.get(platformKeyIdentity(workspaceId, provider).keyHint)),
  );
}

/**
 * Health snapshot for the model picker: every provider, with one entry per
 * workspace BYOK key plus the platform env key. Providers with zero keys show
 * "missing"; untried keys are reported as "healthy" (unknown = try first).
 */
export async function chatKeyHealthSnapshot(
  workspaceId: string,
): Promise<ChatKeyHealth[]> {
  const [keys, healthRows] = await Promise.all([
    db.query.providerKeys.findMany({
      where: and(eq(providerKeys.workspaceId, workspaceId), isNull(providerKeys.revokedAt)),
    }),
    listKeyHealth(workspaceId),
  ]);
  const healthByHint = new Map(healthRows.map((h) => [h.keyHint, h]));

  const out: ChatKeyHealth[] = [];
  for (const provider of PROVIDERS) {
    const byok = keys.filter((k) => k.provider === provider);
    const entries: Array<{
      keyHint: string;
      source: "byok" | "platform";
      status: ChatKeyHealth["status"];
      lastErrorCode: string | null;
      lastErrorAt: Date | null;
    }> = [];

    for (const row of byok) {
      const h = healthByHint.get(row.keyHint);
      entries.push({
        keyHint: row.keyHint,
        source: "byok",
        status: h && h.status !== "healthy" ? h.status : "healthy",
        lastErrorCode: h?.lastErrorCode ?? null,
        lastErrorAt: h?.lastErrorAt ?? null,
      });
    }

    if (await resolvePlatformKey(provider)) {
      const h = healthByHint.get(platformKeyIdentity(workspaceId, provider).keyHint);
      entries.push({
        keyHint: `platform:${provider}`,
        source: "platform",
        status: h && h.status !== "healthy" ? h.status : "healthy",
        lastErrorCode: h?.lastErrorCode ?? null,
        lastErrorAt: h?.lastErrorAt ?? null,
      });
    }

    if (entries.length === 0) {
      out.push({ provider, status: "missing" });
    } else {
      for (const e of entries) {
        out.push({
          provider,
          status: e.status,
          keyHint: e.keyHint,
          source: e.source,
          lastErrorCode: e.lastErrorCode ?? null,
          lastErrorAt: e.lastErrorAt ? e.lastErrorAt.toISOString() : null,
        });
      }
    }
  }
  return out;
}