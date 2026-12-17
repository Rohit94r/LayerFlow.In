import "dotenv/config";
import { z } from "zod";

/**
 * Typed environment validation. The API fails fast at startup with a clear
 * list of missing/invalid vars instead of crashing later mid-request.
 *
 * Optional services (Stripe, Resend, Sentry, R2) are genuinely optional so
 * local dev only needs DB + Redis + auth vars.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8787),

  // Database + cache
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),

  // Auth
  BETTER_AUTH_SECRET: z.string().min(16, "must be at least 16 chars (use `openssl rand -hex 32`)"),
  BETTER_AUTH_URL: z.url(),
  // Google OAuth — optional; email/password works without it.
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  // Crypto: 32-byte key as 64 hex chars, used for BYOK encryption + API key HMAC
  PROVIDER_KEYS_KEK: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex chars (use `openssl rand -hex 32`)"),

  // URLs / CORS
  WEB_URL: z.url(),
  API_URL: z.url(),
  CORS_ORIGINS: z
    .string()
    .min(1)
    .transform((s) => s.split(",").map((o) => o.trim()).filter(Boolean)),

  // Optional services
  /** Server-wide OpenAI key for embeddings; without it (and without a
   * workspace BYOK key) search falls back to local hash embeddings. */
  OPENAI_API_KEY: z.string().optional(),
  /** Platform provider keys — used as a fallback when a workspace has no BYOK
   * key for that provider, so the product works out of the box. */
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().optional(),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_MODEL: z.string().optional(),
  /** Kimi (Moonshot AI) — OpenAI-compatible chat API. */
  KIMI_API_KEY: z.string().optional(),
  KIMI_MODEL: z.string().optional(),
  /** Kimi API base URL — defaults to api.moonshot.ai (international). */
  KIMI_BASE_URL: z.url().optional(),
  /** xAI (Grok). */
  /** NVIDIA NIM (build.nvidia.com): OpenAI-compatible at integrate.api.nvidia.com. */
  NVIDIA_API_KEY: z.string().optional(),
  /**
   * Self-hosted Ollama (OpenAI-compatible /v1). Its models are LayerFlow's free
   * models: no dollar charge, limited by the daily free-token allowance.
   * Example: http://ollama:11434/v1 on the compose network, or
   * http://host.docker.internal:11434/v1 for Ollama on the VPS host.
   */
  OLLAMA_BASE_URL: z.url().optional(),
  /** Only when the Ollama endpoint sits behind a proxy that wants a bearer token. */
  OLLAMA_API_KEY: z.string().optional(),
  /**
   * Load guards for the free (Ollama) models, so one user or a flood of
   * requests cannot take the box down. Generations running at once across
   * everyone; a request waits up to FREE_QUEUE_WAIT_SECONDS for a slot, then
   * gets 503 free_models_busy with Retry-After.
   */
  FREE_MAX_CONCURRENT: z.coerce.number().int().min(1).max(256).default(4),
  /** Free generations one workspace may run at once (429 beyond it). */
  FREE_MAX_CONCURRENT_PER_ACCOUNT: z.coerce.number().int().min(1).max(64).default(2),
  /** Free requests one workspace may start per minute (429 beyond it). */
  FREE_REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(20),
  /** Longest free reply, in tokens; a larger max_tokens is lowered to this. */
  FREE_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(65_536).default(4096),
  /** How long a free request waits for a free slot before 503. */
  FREE_QUEUE_WAIT_SECONDS: z.coerce.number().int().min(0).max(120).default(15),
  XAI_API_KEY: z.string().optional(),
  XAI_MODEL: z.string().optional(),
  /** OpenRouter — OpenAI-compatible router for many vendors. */
  OPENROUTER_API_KEY: z.string().optional(),
  /** Anthropic (Claude) platform key. */
  ANTHROPIC_API_KEY: z.string().optional(),
  /**
   * Demo mode — the daily cap on free managed (platform-key) usage so the
   * "free first month" can't be drained. Set 0 to disable.
   * Per verified account per day. Default 20.
   */
  DEMO_DAILY_MSGS_PER_USER: z.coerce.number().int().min(0).default(20),
  /** Global per-day cap across all demo users (all of LayerFlow). Default 1000. */
  DEMO_DAILY_MSGS_GLOBAL: z.coerce.number().int().min(0).default(1000),
  /** ElevenLabs — reserved for future audio / sound-effect features. */
  ELEVENLABS_API_KEY: z.string().optional(),
  ELEVENLABS_VOICE_ID: z.string().optional(),
  ELEVENLABS_MODEL_ID: z.string().optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /**
   * Dodo Payments (crypto + card checkout). All optional for local dev —
   * the billing routes return 503 "billing_not_configured" until the API key
   * is set. Generate keys at app.dodopayments.com → Developer → API.
   */
  DODO_PAYMENTS_API_KEY: z.string().optional(),
  /** Webhook signing secret (Standard Webhooks) — from Developer → Webhooks. */
  DODO_PAYMENTS_WEBHOOK_KEY: z.string().optional(),
  /** "test_mode" | "live_mode". Defaults to test_mode until you go live. */
  DODO_PAYMENTS_ENVIRONMENT: z.enum(["test_mode", "live_mode"]).default("test_mode"),
  /** Where to send the customer after the hosted checkout (defaults to WEB_URL/billing). */
  DODO_PAYMENTS_RETURN_URL: z.string().optional(),
  /**
   * Billing currency for checkout (ISO 4217). Defaults to INR: plan prices
   * are listed in rupees (packages/contracts/src/plans.ts).
   */
  DODO_BILLING_CURRENCY: z.string().default("INR"),
  /**
   * TEST-ONLY: send Dodo SDK calls to this base URL instead of Dodo's hosts
   * (native E2E stack: point it at a dead port to prove the "Dodo unreachable"
   * paths). Refused when NODE_ENV=production.
   */
  DODO_PAYMENTS_BASE_URL: z.string().optional(),
  /** Dodo product ID for the Pro plan (₹999/month subscription). */
  DODO_PRODUCT_PRO: z.string().optional(),
  /** Dodo product ID for the Max plan (₹1,999/month subscription). */
  DODO_PRODUCT_MAX: z.string().optional(),
  /** Resend (transactional email). Without it the email service logs a no-op. */
  RESEND_API_KEY: z.string().optional(),
  /** Sender for all outgoing email, e.g. `LayerFlow <alerts@layerflow.dev>`. */
  FROM_EMAIL: z.string().optional(),
  SENTRY_DSN: z.string().optional(),
  /** Override trace sampling (0..1). Defaults: 0.1 in production, 0 elsewhere. */
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).optional(),
  /** PostHog (analytics). Without a key the analytics service is a no-op. */
  POSTHOG_API_KEY: z.string().optional(),
  /** PostHog host, e.g. https://us.i.posthog.com (default). */
  POSTHOG_HOST: z.url().optional(),
  /**
   * Redis fail-closed policy for rate limiters and budget reservations.
   * "deny" (production default): requests blocked (503) when Redis unreachable.
   * "allow": fail open so local CI without Redis still exercises providers.
   */
  REDIS_DOWN_MODE: z.enum(["allow", "deny"]).optional(),

  /**
   * Set to false to make every rate limiter a pass-through.
   *
   * For build/testing phases only. Defaults to enabled when unset, so a missing
   * or misspelled value leaves the protection in place. Read directly from
   * process.env by the limiter rather than through this schema, so an
   * unconfigured environment cannot throw from inside the check.
   */
  RATE_LIMIT_ENABLED: z
    .enum(["true", "false", "0", "1", "off", "on", "no", "yes"])
    .optional(),
  /**
   * Budget-enforcement fail-open for /v1/chat/completions.
   * "deny" (recommended): LayerFlow's own failures surface as 503 so the
   * caller sees the outage but nothing passes through unmeasured.
   * "allow": when budget enforcement is UNREACHABLE (Redis down / 503
   * budget_unavailable, not a real 402 budget_exceeded), the request still
   * passes through to the provider unmeasured and is marked x-lf-fail-open.
   * A genuine budget_exceeded (402) ALWAYS blocks regardless of this flag.
   */
  GATEWAY_FAIL_OPEN: z.enum(["deny", "allow"]).default("deny"),
  /**
   * Cookie domain for cross-subdomain sessions in production
   * (e.g. `.layerflow.dev` so layerflow.dev and api.layerflow.dev share auth).
   * Derived from WEB_URL when unset.
   */
  COOKIE_DOMAIN: z.string().optional(),
  /**
   * Comma-separated admin emails for `/api/admin/*` (case-insensitive).
   * No default: with this unset nobody is an admin. Admins must also have a
   * verified email (see middleware/admin.ts).
   */
  ADMIN_EMAILS: z.string().optional(),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),

  // Provider-call watchdog (ms). A provider that opens a connection but never
  // responds is aborted and marked timed-out so failover moves on instead of
  // hanging chat/streams forever.
  /** Abort a streaming provider call when no first delta arrives. Default 25000. */
  PROVIDER_FIRST_DELTA_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional(),
  /** Abort a streaming provider call when no delta arrives for this long. Default 45000. */
  PROVIDER_STREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional(),
  /** Total budget for non-streaming provider calls. Default 90000. */
  PROVIDER_TOTAL_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional(),
  /**
   * Runaway-loop kill switch: when the gateway sees more than
   * RUNAWAY_MAX_IDENTICAL identical (model + messages) requests within
   * RUNAWAY_WINDOW_SECONDS it auto-pauses the API key for a cooldown and
   * alerts the workspace owner. Set 0 to disable.
   */
  RUNAWAY_MAX_IDENTICAL: z.coerce.number().int().min(0).default(5),
  RUNAWAY_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  /** How long a paused key stays kill-switched before it resumes. */
  RUNAWAY_COOLDOWN_SECONDS: z.coerce.number().int().min(0).default(300),

  // V1 AGENTS
  /** "true" pauses every cloud agent run and schedule (jobs/platform-flags.ts). */
  AGENTS_PAUSED: z.string().optional(),
  /** Agent runs one workspace may have running at once; the rest wait their turn. */
  AGENT_WORKSPACE_CONCURRENCY: z.coerce.number().int().min(1).default(2),
  /** A running agent run with no heartbeat for this long is failed by the reaper. */
  AGENT_RUN_STALE_MINUTES: z.coerce.number().int().min(1).default(15),
  /** BullMQ jobs one worker process runs at once (agent runs are further capped per workspace). */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(5),

  // V1 SEC
  /**
   * Email/password accounts must verify their email before they can sign in.
   * Default true. Production refuses to boot when this is on and no email
   * transport (RESEND_API_KEY or SMTP_URL) is configured.
   */
  REQUIRE_EMAIL_VERIFICATION: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  /**
   * SMTP transport for outgoing email when RESEND_API_KEY is unset, e.g.
   * smtp://user:pass@smtp.example.com:587 (smtps:// for implicit TLS).
   */
  SMTP_URL: z.string().optional(),
  /**
   * Dashboard → device remote terminal. Off by default: the routes answer 404.
   * When on: session-only, owner's own devices only, explicit device_id,
   * 10-minute expiry, and the device confirms each command locally.
   */
  REMOTE_TERMINAL_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  /**
   * TEST-ONLY (native E2E stack). Comma-separated `ip:port` pairs the SSRF
   * guard lets through, e.g. 127.0.0.1:4399. Default off; the app refuses to
   * boot with it set when NODE_ENV=production.
   */
  E2E_SSRF_ALLOW_HOSTS: z.string().optional(),

  // Deferred features (PRODUCT-V1 §2): off by default, data kept.
  /**
   * Team workspaces UI/API (members, roles, invites). Off: /api/team* answers
   * 404, except accepting an invitation that was already sent.
   */
  FEATURE_TEAM: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  /** Standalone prompt library. Off: /api/prompts* answers 404; saved prompts are kept. */
  FEATURE_PROMPT_LIBRARY: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
});

export type Env = z.infer<typeof envSchema>;

/** Parse an env record. Exported separately so tests can feed fake values. */
export function parseEnv(raw: Record<string, string | undefined>): Env {
  // Compose and .env files pass `KEY=` as an empty string; treat it as unset so
  // optional URLs/enums fall back to their defaults instead of failing boot.
  const cleaned = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== ""));
  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(
      `Invalid environment configuration:\n${issues}\n` +
        `Copy apps/api/.env.example to apps/api/.env and fill in the values.`,
    );
  }
  if (result.data.DODO_PAYMENTS_BASE_URL && result.data.NODE_ENV === "production") {
    throw new Error("DODO_PAYMENTS_BASE_URL is a test-only knob and must not be set when NODE_ENV=production.");
  }
  if (result.data.E2E_SSRF_ALLOW_HOSTS && result.data.NODE_ENV === "production") {
    throw new Error("E2E_SSRF_ALLOW_HOSTS is a test-only knob and must not be set when NODE_ENV=production.");
  }
  return result.data;
}

let cached: Env | undefined;

/** Validated env singleton. First call validates process.env and fails fast. */
export function getEnv(): Env {
  if (!cached) cached = parseEnv(process.env);
  return cached;
}

/** Test seam — clears the memo so the next getEnv() re-validates process.env. */
export function __resetEnvForTests(): void {
  cached = undefined;
}

/**
 * Resolve the effective REDIS_DOWN_MODE based on env + NODE_ENV.
 * Production defaults to "deny" (fail-closed for rate limits and budgets).
 * Test/development defaults to "allow" so local CI without Redis still works.
 */
export function getRedisDownMode(): "allow" | "deny" {
  const env = getEnv();
  if (env.REDIS_DOWN_MODE) return env.REDIS_DOWN_MODE;
  return env.NODE_ENV === "production" ? "deny" : "allow";
}
