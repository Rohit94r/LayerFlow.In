import { betterAuth } from "better-auth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { getEnv } from "../config/env";
import { logger } from "../config/logger";
import { db } from "../db/client";
import * as schema from "../db/schema";
import { onboardNewUser } from "../services/onboarding";
import { trackEvent } from "../services/analytics/posthog";
import { assertAuthEmailDeliverable, sendEmail } from "../services/email/resend";
import { resetPasswordEmail, verifyEmailEmail } from "../services/email/templates";
import {
  buildTrustedOrigins,
  deriveCookieDomain,
  SESSION_EXPIRES_IN_SEC,
  SESSION_UPDATE_AGE_SEC,
} from "./config";

const env = getEnv();
const isProduction = env.NODE_ENV === "production";
const cookieDomain = deriveCookieDomain(env);
const requireVerification = env.REQUIRE_EMAIL_VERIFICATION;

// Production with verification on and no way to send the email: refuse to boot.
assertAuthEmailDeliverable(env);

async function sendAccountEmail(
  to: string,
  message: { subject: string; html: string; text: string },
): Promise<void> {
  const result = await sendEmail({ to, ...message });
  if (!result.sent && !result.skipped) {
    logger.error({ to, subject: message.subject, err: result.error }, "account email failed");
  }
}

/**
 * Better Auth instance — email/password + optional Google OAuth, sessions in Postgres.
 * Mounted at /api/auth/* in src/index.ts.
 * Google console redirect URI: {BETTER_AUTH_URL}/api/auth/callback/google — the
 * web host runs auth same-origin, so in production it is exactly
 * https://layerflow.dev/api/auth/callback/google (never api.layerflow.dev).
 *
 * Session persistence: `expiresIn` + cookie `maxAge` keep users signed in across
 * browser restarts until sign-out or idle expiry (see session block below).
 *
 * Production cookies: Secure, HttpOnly, SameSite=Lax, scoped to the shared
 * parent domain (`.layerflow.dev`) so layerflow.dev ↔ api.layerflow.dev
 * share the session. Local/dev uses host-only cookies (no Domain) over http.
 * See src/auth/config.ts.
 */
export const auth = betterAuth({
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, {
    provider: "pg",
    // Our tables are plural; map Better Auth's singular model names to them.
    schema: {
      ...schema,
      user: schema.users,
      session: schema.sessions,
      account: schema.accounts,
      verification: schema.verificationTokens,
    },
  }),
  session: {
    // Persistent cookie (maxAge = expiresIn) — not a browser session cookie.
    expiresIn: SESSION_EXPIRES_IN_SEC,
    // Sliding expiry: active users get expiresAt + cookie maxAge renewed daily.
    updateAge: SESSION_UPDATE_AGE_SEC,
    // No signed cookie cache: with it a signed-out, expired or deleted session
    // kept working for up to SESSION_COOKIE_CACHE_MAX_AGE_SEC because getSession
    // answered from the cookie alone (found by the live-stack journey, J1). The
    // price is one indexed Postgres lookup per authenticated request.
    cookieCache: { enabled: false },
  },
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    // REQUIRE_EMAIL_VERIFICATION (default true): no session until the address
    // is confirmed, so nobody can sign up as someone else's email.
    requireEmailVerification: requireVerification,
    autoSignIn: !requireVerification,
    resetPasswordTokenExpiresIn: 60 * 60,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      await sendAccountEmail(user.email, resetPasswordEmail({ url }));
    },
  },
  emailVerification: {
    sendOnSignUp: requireVerification,
    // An unverified account that tries to sign in gets a fresh link.
    sendOnSignIn: requireVerification,
    autoSignInAfterVerification: true,
    expiresIn: 24 * 60 * 60,
    sendVerificationEmail: async ({ user, url }) => {
      await sendAccountEmail(user.email, verifyEmailEmail({ url }));
    },
  },
  // Only register Google OAuth when real credentials are configured.
  // Using "not_configured" as fallback caused 400 errors from Google's OAuth server.
  socialProviders: {
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? {
          google: {
            clientId: env.GOOGLE_CLIENT_ID,
            clientSecret: env.GOOGLE_CLIENT_SECRET,
          },
        }
      : {}),
  },
  // Browser origins allowed to call the auth endpoints.
  // In development, also accept private LAN hosts (Next.js "Network" URL).
  trustedOrigins: async (request) => {
    const base = buildTrustedOrigins(env);
    if (env.NODE_ENV === "production") return base;
    const origin = request?.headers?.get?.("origin");
    if (!origin) return base;
    try {
      const { hostname, protocol } = new URL(origin);
      const isLocal =
        hostname === "localhost" ||
        hostname === "127.0.0.1" ||
        hostname === "::1" ||
        hostname.startsWith("192.168.") ||
        hostname.startsWith("10.") ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname);
      if (isLocal && (protocol === "http:" || protocol === "https:")) {
        return [...base, origin];
      }
    } catch {
      // ignore
    }
    return base;
  },
  // Abuse guard on the auth endpoints, per client IP (Caddy sets
  // X-Forwarded-For to the real client). On in production. Better Auth's
  // defaults already hold sign-in/sign-up to 3 per 10 s and reset/verification
  // mail to 3 a minute; on top of that an IP may create at most 10 accounts an
  // hour, so nobody can mass-create accounts to farm the free-model allowance.
  rateLimit: {
    enabled: isProduction,
    window: 60,
    max: 200,
    customRules: {
      "/sign-up/email": { window: 60 * 60, max: 10 },
    },
  },
  advanced: {
    useSecureCookies: isProduction,
    ...(cookieDomain
      ? { crossSubDomainCookies: { enabled: true, domain: cookieDomain } }
      : {}),
    defaultCookieAttributes: {
      httpOnly: true,
      secure: isProduction,
      // Same-site subdomains (layerflow.dev / api.layerflow.dev) work with Lax;
      // Lax also blocks the session cookie on cross-site POSTs (CSRF hardening).
      sameSite: "lax",
      path: "/",
    },
  },
  databaseHooks: {
    user: {
      create: {
        // First sign-up (Google or email/password) → default workspace,
        // membership, settings, budget, and the 9 default domains.
        after: async (user) => {
          try {
            await onboardNewUser(user);
            trackEvent({
              distinctId: user.id,
              event: "user_signed_up",
              properties: {
                name: user.name ?? null,
                email: user.email ?? null,
              },
            });
          } catch (err) {
            // Don't fail the signup; requireAuth also self-heals missing workspaces.
            logger.error({ err, userId: user.id }, "onboarding after signup failed");
          }
        },
      },
    },
    session: {
      create: {
        // Every login (email/password or OAuth) after the sign-up itself.
        after: async (session) => {
          trackEvent({
            distinctId: session.userId,
            event: "user_signed_in",
            properties: { authMethod: "password_or_oauth" },
          });
        },
      },
    },
  },
});

export type Auth = typeof auth;
