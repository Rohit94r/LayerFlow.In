import {
  PLATFORM_PROVIDER_IDS,
  type PlatformProvider,
  type PlatformProviderId,
  type TestPlatformProviderResponse,
  type UpsertPlatformProviderRequest,
} from "@layerflow/contracts";
import { eq } from "drizzle-orm";
import { getEnv } from "../../config/env";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { platformProviders } from "../../db/schema/platform";
import { AppError } from "../../middleware/app-error";
import { decryptSecret, encryptSecret } from "../crypto";

/**
 * Platform ("managed mode") provider credentials (D5).
 *
 * Resolution order for a slot: an enabled DB row with a stored key, then the
 * env key. The key is encrypted with the same KEK as BYOK keys and never leaves
 * the server: admin responses carry only the last 4 characters.
 *
 * Only the slots in PLATFORM_PROVIDER_IDS exist. A stored row for any other
 * provider (e.g. the removed OpenCode Zen slot, PRODUCT-V1 §2) is ignored:
 * it is never listed, never resolved to a key and cannot be written.
 */

export const PROVIDER_LABELS: Record<PlatformProviderId, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google Gemini",
  deepseek: "DeepSeek",
  groq: "Groq",
  xai: "xAI",
  kimi: "Kimi (Moonshot AI)",
  openrouter: "OpenRouter",
  nvidia: "NVIDIA NIM",
  ollama: "Ollama (self-hosted, free)",
};

/** Native-API providers ignore a base URL, so one cannot be set for them. */
const NATIVE_API = new Set<PlatformProviderId>(["anthropic", "google"]);

function envKey(provider: PlatformProviderId): string | undefined {
  const env = getEnv();
  const value = {
    openai: env.OPENAI_API_KEY,
    anthropic: env.ANTHROPIC_API_KEY,
    google: env.GEMINI_API_KEY,
    deepseek: env.DEEPSEEK_API_KEY,
    groq: env.GROQ_API_KEY,
    xai: env.XAI_API_KEY,
    kimi: env.KIMI_API_KEY,
    openrouter: env.OPENROUTER_API_KEY,
    nvidia: env.NVIDIA_API_KEY,
    // Ollama needs no key; a configured base URL is what turns the slot on.
    ollama: env.OLLAMA_API_KEY || (env.OLLAMA_BASE_URL ? "ollama" : undefined),
  }[provider];
  return value?.trim() ? value.trim() : undefined;
}

type Row = typeof platformProviders.$inferSelect;

const CACHE_TTL_MS = 10_000;
let cache: { at: number; rows: Map<string, Row> } | null = null;

async function loadRows(): Promise<Map<string, Row>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.rows;
  const rows = await db.select().from(platformProviders);
  cache = { at: Date.now(), rows: new Map(rows.map((r) => [r.provider, r])) };
  return cache.rows;
}

export function invalidatePlatformProvidersCache(): void {
  cache = null;
}

function isProviderId(value: string): value is PlatformProviderId {
  return (PLATFORM_PROVIDER_IDS as readonly string[]).includes(value);
}

export interface PlatformKey {
  apiKey: string;
  /** Base URL override (OpenAI-compatible providers only). */
  baseUrl?: string;
  source: "db" | "env";
}

/** Ollama's endpoint when the admin row sets none: OLLAMA_BASE_URL. */
function envBaseUrl(provider: PlatformProviderId): string | undefined {
  if (provider !== "ollama") return undefined;
  return getEnv().OLLAMA_BASE_URL?.trim().replace(/\/$/, "") || undefined;
}

async function keyFor(provider: PlatformProviderId, row: Row | undefined): Promise<PlatformKey | null> {
  const key = await storedOrEnvKey(provider, row);
  if (!key || key.baseUrl) return key;
  const fallback = envBaseUrl(provider);
  return fallback ? { ...key, baseUrl: fallback } : key;
}

async function storedOrEnvKey(provider: PlatformProviderId, row: Row | undefined): Promise<PlatformKey | null> {
  if (row?.ciphertext) {
    try {
      return {
        apiKey: decryptSecret(row.ciphertext),
        source: "db",
        ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
      };
    } catch (err) {
      logger.error({ err, provider }, "platform provider key could not be decrypted");
      return null;
    }
  }
  const fromEnv = envKey(provider);
  // Ollama takes no key: an admin-set base URL alone turns the slot on.
  if (!fromEnv && provider === "ollama" && row?.baseUrl) return { apiKey: "ollama", source: "env", baseUrl: row.baseUrl };
  if (!fromEnv) return null;
  return { apiKey: fromEnv, source: "env", ...(row?.baseUrl ? { baseUrl: row.baseUrl } : {}) };
}

/**
 * The platform key for a provider, or null when the slot has no key or is
 * disabled. Callers must still run the managed-access checks before use.
 */
export async function resolvePlatformKey(provider: string): Promise<PlatformKey | null> {
  if (!isProviderId(provider)) return null;
  const row = (await loadRows()).get(provider);
  const enabled = row ? row.enabled : true;
  if (!enabled) return null;
  return keyFor(provider, row);
}

/** Every slot with where its key comes from. Never includes a key. */
export async function listPlatformProviders(): Promise<PlatformProvider[]> {
  const rows = await loadRows();
  return PLATFORM_PROVIDER_IDS.map((provider) => {
    const row = rows.get(provider);
    const fromEnv = envKey(provider);
    const source = row?.ciphertext
      ? "db"
      : fromEnv || (provider === "ollama" && row?.baseUrl)
        ? "env"
        : "none";
    return {
      provider,
      label: PROVIDER_LABELS[provider],
      source,
      enabled: row ? row.enabled : true,
      baseUrl: row?.baseUrl ?? envBaseUrl(provider) ?? null,
      keyHint: source === "db" ? (row?.keyHint ?? null) : source === "env" && fromEnv ? fromEnv.slice(-4) : null,
      notice:
        provider === "ollama"
          ? "Free models: no dollar charge, limited by the daily free-token allowance (Settings). No API key needed, set the base URL."
          : null,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  });
}

/** PUT: store an encrypted key and/or change the base URL / enabled flag. */
export async function upsertPlatformProvider(
  provider: PlatformProviderId,
  body: UpsertPlatformProviderRequest,
  updatedBy: string | null,
): Promise<PlatformProvider> {
  if (body.baseUrl && NATIVE_API.has(provider)) {
    throw new AppError(400, "base_url_not_supported", `${PROVIDER_LABELS[provider]} does not take a base URL`);
  }
  // Keys travel to hosted providers, so they need TLS. Only self-hosted Ollama
  // (on the VPS or a private network) may be reached over plain http.
  if (body.baseUrl && provider !== "ollama" && !body.baseUrl.startsWith("https://")) {
    throw new AppError(400, "base_url_not_https", "The base URL must start with https://");
  }
  const existing = (await loadRows()).get(provider);
  const now = new Date();
  const key = body.apiKey?.trim();
  const values = {
    provider,
    ciphertext: key ? encryptSecret(key) : (existing?.ciphertext ?? null),
    keyHint: key ? key.slice(-4) : (existing?.keyHint ?? null),
    baseUrl: body.baseUrl !== undefined ? body.baseUrl : (existing?.baseUrl ?? null),
    enabled: body.enabled ?? existing?.enabled ?? true,
    updatedAt: now,
    updatedBy,
  };
  const { provider: _p, ...set } = values;
  await db.insert(platformProviders).values(values).onConflictDoUpdate({
    target: platformProviders.provider,
    set,
  });
  invalidatePlatformProvidersCache();
  return (await listPlatformProviders()).find((p) => p.provider === provider)!;
}

/** DELETE: drop the stored key and overrides; the env key (if any) applies again. */
export async function deletePlatformProvider(provider: PlatformProviderId): Promise<PlatformProvider> {
  await db.delete(platformProviders).where(eq(platformProviders.provider, provider));
  invalidatePlatformProvidersCache();
  return (await listPlatformProviders()).find((p) => p.provider === provider)!;
}

const TEST_TIMEOUT_MS = 10_000;

/** Calls the provider's model list with the configured key (enabled or not). */
export async function testPlatformProvider(
  provider: PlatformProviderId,
): Promise<TestPlatformProviderResponse> {
  const key = await keyFor(provider, (await loadRows()).get(provider));
  if (!key) return { ok: false, latencyMs: null, error: "No key configured for this provider" };

  let url: string;
  let headers: Record<string, string>;
  if (provider === "anthropic") {
    url = "https://api.anthropic.com/v1/models";
    headers = { "x-api-key": key.apiKey, "anthropic-version": "2023-06-01" };
  } else if (provider === "google") {
    url = "https://generativelanguage.googleapis.com/v1beta/models";
    headers = { "x-goog-api-key": key.apiKey };
  } else {
    // Lazy: the adapters module imports the key resolver, which imports this file.
    const { resolveAdapter } = await import("../ai/providers");
    const base = key.baseUrl ?? resolveAdapter(provider).baseUrl;
    url = `${base}/models`;
    headers = { Authorization: `Bearer ${key.apiKey}` };
  }

  const started = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
    const latencyMs = Date.now() - started;
    const body = (await res.json().catch(() => ({}))) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ name?: string }>;
      error?: { message?: string } | string;
    };
    if (!res.ok) {
      const message = typeof body.error === "string" ? body.error : body.error?.message;
      return { ok: false, latencyMs, error: message ?? `${provider} returned ${res.status}` };
    }
    const models = [
      ...(body.data ?? []).map((m) => m.id),
      ...(body.models ?? []).map((m) => m.name?.replace(/^models\//, "")),
    ].filter((id): id is string => typeof id === "string" && id.length > 0);
    return { ok: true, latencyMs, models, error: null };
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      latencyMs: null,
      error: timedOut ? `No answer within ${TEST_TIMEOUT_MS / 1000}s` : "Could not reach the provider",
    };
  }
}
