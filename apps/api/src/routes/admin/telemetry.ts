import { Hono } from "hono";
import { z } from "zod";
import { requireAdminEmail } from "../../middleware/admin";
import { requireAuth } from "../../middleware/auth";
import { getAdminTelemetry, listBugs, setBugStatus } from "../../services/admin/telemetry";
import type { AppEnv } from "../../types";

/** Admin analytics and bug log. */
export const adminTelemetryRouter = new Hono<AppEnv>();
adminTelemetryRouter.use(requireAuth);
adminTelemetryRouter.use(requireAdminEmail);

adminTelemetryRouter.get("/telemetry", async (c) => c.json(await getAdminTelemetry()));

adminTelemetryRouter.get("/bugs", async (c) => {
  const status = z.enum(["open", "resolved", "all"]).catch("open").parse(c.req.query("status"));
  return c.json({ bugs: await listBugs(status) });
});

adminTelemetryRouter.patch("/bugs/:id", async (c) => {
  const { status } = z.object({ status: z.enum(["open", "resolved"]) }).parse(await c.req.json());
  await setBugStatus(c.req.param("id"), status);
  return c.json({ ok: true });
});
