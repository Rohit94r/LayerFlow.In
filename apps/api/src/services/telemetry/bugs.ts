import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { bugReports } from "../../db/schema/telemetry";

export interface BugInput {
  source: "api" | "web" | "lf" | "user";
  message: string;
  stack?: string | null;
  url?: string | null;
  version?: string | null;
  userAgent?: string | null;
  userId?: string | null;
}

const clip = (s: string | null | undefined, n: number) => (s ? s.slice(0, n) : null);

/** First stack frame without line numbers: same bug, same fingerprint. */
function fingerprint(b: BugInput): string {
  const frame = (b.stack ?? "").split("\n").find((l) => l.trim().startsWith("at "))?.replace(/:\d+:\d+\)?$/, "") ?? "";
  return createHash("sha256")
    .update(`${b.source}|${b.message.slice(0, 200).replace(/\d+/g, "N")}|${frame.trim()}`)
    .digest("hex")
    .slice(0, 32);
}

/** Record or count a bug. Never throws: bug logging must not cause bugs. */
export async function recordBug(b: BugInput): Promise<void> {
  try {
    await db
      .insert(bugReports)
      .values({
        fingerprint: fingerprint(b),
        source: b.source,
        message: b.message.slice(0, 1000),
        stack: clip(b.stack, 8000),
        url: clip(b.url, 500),
        version: clip(b.version, 40),
        userAgent: clip(b.userAgent, 300),
        userId: clip(b.userId, 64),
      })
      .onConflictDoUpdate({
        target: bugReports.fingerprint,
        set: {
          occurrences: sql`${bugReports.occurrences} + 1`,
          lastSeenAt: new Date(),
          // A resolved bug that comes back is open again.
          status: "open",
        },
      });
  } catch (err) {
    logger.warn({ err }, "recordBug failed");
  }
}
