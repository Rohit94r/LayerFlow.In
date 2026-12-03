// Vitest setup: default env vars so unit tests run with zero configuration.
// (cast because Next.js's ambient types mark NODE_ENV read-only at the repo root)
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "dotenv";

(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// HERMETIC: a developer's apps/api/.env holds real provider/email/payment/
// analytics keys and behaviour switches (RATE_LIMIT_ENABLED, ...). Tests must
// not see them: they would change what is under test and could call paid or
// third-party services. Only the local DATABASE_URL / REDIS_URL are taken from
// .env; then dotenv (imported by config/env.ts) is pointed at a file that does
// not exist, so it loads nothing else.
const dotenvPath = resolve(__dirname, "../../.env");
if (existsSync(dotenvPath)) {
  const fromFile = parse(readFileSync(dotenvPath));
  for (const key of ["DATABASE_URL", "REDIS_URL"] as const) {
    if (!process.env[key] && fromFile[key]) process.env[key] = fromFile[key];
  }
}
process.env.DOTENV_CONFIG_PATH = resolve(__dirname, "__no_dotenv_in_tests__");

// The same goes for keys exported by the developer's shell profile.
const EXTERNAL = /^(POSTHOG_|SENTRY_|RESEND_|SMTP_|DODO_|GMAIL_|ELEVENLABS_|OPENROUTER_|OPENCODE_)|_API_KEY$|^RATE_LIMIT_ENABLED$/;
for (const key of Object.keys(process.env)) {
  if (EXTERNAL.test(key)) delete process.env[key];
}

// SAFETY: tests must never touch remote infrastructure. If apps/api/.env
// points DATABASE_URL/REDIS_URL at a non-local host (Neon, Upstash, ...),
// force the local defaults — the PGlite fallback in the integration tests
// takes over when Docker isn't running.
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
for (const key of ["DATABASE_URL", "REDIS_URL"] as const) {
  const value = process.env[key];
  if (!value) continue;
  try {
    if (!LOCAL_HOSTS.has(new URL(value).hostname)) delete process.env[key];
  } catch {
    delete process.env[key];
  }
}

const defaults: Record<string, string> = {
  DATABASE_URL: "postgres://layerflow:layerflow@localhost:5432/layerflow",
  REDIS_URL: "redis://localhost:6379",
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
  BETTER_AUTH_URL: "http://localhost:8787",
  GOOGLE_CLIENT_ID: "test-client-id",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  PROVIDER_KEYS_KEK: "a".repeat(64),
  WEB_URL: "http://localhost:3000",
  API_URL: "http://localhost:8787",
  CORS_ORIGINS: "http://localhost:3000",
};

for (const [key, value] of Object.entries(defaults)) {
  if (!process.env[key]) process.env[key] = value;
}
