import { Hono } from "hono";
import {
  updateProfileRequestSchema,
  type ProfileResponse,
} from "@layerflow/contracts";
import { requireAuth } from "../../../middleware/auth";
import { getMyProfile, updateMyProfile } from "../../../services/legacy/community/profiles";
import type { AppEnv } from "../../../types";

/**
 * SELF PROFILE ONLY.
 *
 * The public social graph (`GET /api/profiles/:userId`, `/api/follows/*`,
 * `/api/comments/*`, `/api/likes/*`, `/api/collections/*`) was a frozen
 * experiment for a community feature we never shipped. Those endpoints were
 * removed on 2026-10-10 because nothing in the product called them, and every
 * mounted dead endpoint is a place a user can get a permanent spinner.
 *
 * `/me` IS load-bearing — the settings page saves displayName through
 * `PATCH /api/profiles/me`. Do not remove these two routes.
 */
export const profilesRouter = new Hono<AppEnv>();
profilesRouter.use(requireAuth);

// GET /api/profiles/me
profilesRouter.get("/me", async (c) => {
  const profile = await getMyProfile(c.get("userId"));
  const response: ProfileResponse = { profile };
  return c.json(response);
});

// PATCH /api/profiles/me
profilesRouter.patch("/me", async (c) => {
  const body = updateProfileRequestSchema.parse(await c.req.json());
  const profile = await updateMyProfile(c.get("userId"), body);
  const response: ProfileResponse = { profile };
  return c.json(response);
});