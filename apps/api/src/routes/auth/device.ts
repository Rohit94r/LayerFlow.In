import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { getEnv } from "../../config/env";
import { redis } from "../../redis/client";
import { requireAuth } from "../../middleware/auth";
import { clientIp } from "../../middleware/client-ip";
import { rateLimit } from "../../middleware/rate-limit";
import { AppError } from "../../middleware/app-error";
import { createWorkspaceApiKey } from "../../services/keys/api-keys";
import type { AppEnv } from "../../types";

/**
 * Device authorization flow for the `lf` terminal CLI.
 *
 *   POST /api/v1/auth/device  → { device_code, user_code, verification_uri, expires_in }
 *   POST /api/v1/auth/token   → poll with { device_code } → { access_token } or { error: "pending" }
 *   POST /api/v1/auth/approve → user approves in browser (session auth) → mints API key
 *
 * Device codes are stored in Redis with a 5-minute TTL. Creating codes and
 * polling for tokens are rate-limited per client IP. What a user approved or
 * denied is kept under that user's own key, so listing never scans Redis.
 */

export const deviceAuthRouter = new Hono<AppEnv>();

const DEVICE_KEY = (code: string) => `lf:device:${code}`;
/** Hash of user_code → { status, at } for the devices one user approved or denied. */
const USER_DEVICES_KEY = (userId: string) => `lf:device-user:${userId}`;
const DEVICE_TTL = 300; // 5 minutes

/** A CLI asks for one code per login; ten a minute from one address is plenty. */
const deviceCodeLimit = rateLimit({
  requestsPerMinute: 10,
  keyFn: (c) => `device-code:${clientIp(c)}`,
});
/** The CLI polls every 5 seconds; 60 a minute leaves room for several logins behind one NAT. */
const deviceTokenLimit = rateLimit({
  requestsPerMinute: 60,
  keyFn: (c) => `device-token:${clientIp(c)}`,
});

async function recordForUser(userId: string, userCode: string, status: "approved" | "denied") {
  const key = USER_DEVICES_KEY(userId);
  await redis.hset(key, userCode, JSON.stringify({ status, at: new Date().toISOString() }));
  await redis.expire(key, DEVICE_TTL);
}

const deviceRequestSchema = z.object({
  client_id: z.string().default("layerflow-lf-cli"),
});

const tokenRequestSchema = z.object({
  device_code: z.string().min(1),
  grant_type: z.string().default("urn:ietf:params:oauth:grant-type:device_code"),
});

// The lf terminal sends form-urlencoded bodies (Go's client.PostForm),
// while other clients send JSON. Parse both.
async function readDeviceBody(c: Context<AppEnv>): Promise<Record<string, string | File>> {
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const raw = await c.req.text();
    return raw ? JSON.parse(raw) : {};
  }
  return c.req.parseBody();
}

// POST /api/v1/auth/device — CLI requests a device code
deviceAuthRouter.post("/device", deviceCodeLimit, async (c) => {
  const body = deviceRequestSchema.parse(await readDeviceBody(c).catch(() => ({})));

  const deviceCode = randomBytes(32).toString("hex");
  const userCode = randomBytes(3).toString("hex").toUpperCase();

  // From config, not the request: an Origin header is the caller's to choose.
  const verificationUri = `${getEnv().WEB_URL.replace(/\/+$/, "")}/settings/devices`;

  await redis.set(
    DEVICE_KEY(deviceCode),
    JSON.stringify({
      userCode,
      clientId: body.client_id,
      status: "pending",
      workspaceId: null,
      apiKeySecret: null,
    }),
    "EX",
    DEVICE_TTL,
  );

  return c.json({
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?code=${userCode}`,
    expires_in: DEVICE_TTL,
    interval: 5,
  });
});

// POST /api/v1/auth/token — CLI polls for the token
deviceAuthRouter.post("/token", deviceTokenLimit, async (c) => {
  const body = tokenRequestSchema.parse(await readDeviceBody(c).catch(() => ({})));

  const raw = await redis.get(DEVICE_KEY(body.device_code));
  if (!raw) {
    return c.json({ error: "expired", error_description: "Device code expired or not found" }, 400);
  }

  const data = JSON.parse(raw) as {
    userCode: string;
    status: string;
    apiKeySecret: string | null;
  };

  if (data.status === "approved" && data.apiKeySecret) {
    await redis.del(DEVICE_KEY(body.device_code));
    return c.json({
      access_token: data.apiKeySecret,
      token_type: "Bearer",
      expires_in: 0, // API keys don't expire
    });
  }

  if (data.status === "denied") {
    await redis.del(DEVICE_KEY(body.device_code));
    return c.json({ error: "access_denied", error_description: "User denied the request" }, 403);
  }

  return c.json({ error: "authorization_pending", error_description: "User has not yet approved" }, 400);
});

// POST /api/v1/auth/approve — user approves in the browser (session auth)
const approveSchema = z.object({
  device_code: z.string().min(1),
  action: z.enum(["approve", "deny"]),
});

deviceAuthRouter.post("/approve", requireAuth, async (c) => {
  const body = approveSchema.parse(await c.req.json());
  const workspaceId = c.get("workspaceId");

  const raw = await redis.get(DEVICE_KEY(body.device_code));
  if (!raw) {
    throw new AppError(404, "not_found", "Device code not found or expired");
  }

  const data = JSON.parse(raw) as { userCode: string; status: string; apiKeySecret: string | null };

  if (body.action === "deny") {
    await redis.set(
      DEVICE_KEY(body.device_code),
      JSON.stringify({ ...data, status: "denied" }),
      "EX",
      DEVICE_TTL,
    );
    await recordForUser(c.get("userId"), data.userCode, "denied");
    return c.json({ status: "denied" });
  }

  // Approve: mint a workspace API key and store the secret for the CLI to pick up.
  const { secret } = await createWorkspaceApiKey(
    workspaceId,
    { name: `lf-cli-${data.userCode.toLowerCase()}` },
    c.get("userId"),
  );

  await redis.set(
    DEVICE_KEY(body.device_code),
    JSON.stringify({ ...data, status: "approved", apiKeySecret: secret }),
    "EX",
    DEVICE_TTL,
  );
  await recordForUser(c.get("userId"), data.userCode, "approved");

  return c.json({ status: "approved" });
});

// GET /api/v1/auth/devices — the caller's recently approved/denied devices (settings page).
// Reads only the caller's own key; never scans Redis or shows anyone else's codes.
deviceAuthRouter.get("/devices", requireAuth, async (c) => {
  const entries = await redis.hgetall(USER_DEVICES_KEY(c.get("userId")));
  const devices = Object.entries(entries).map(([userCode, raw]) => {
    const data = JSON.parse(raw) as { status: string; at: string };
    return { user_code: userCode, status: data.status, created: data.at };
  });
  return c.json({ devices });
});
