import { desc, eq, gte, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { sessions, users } from "../../db/schema/auth";
import { usageLedger } from "../../db/schema/cost";
import { bugReports, installEvents } from "../../db/schema/telemetry";
import { AppError } from "../../middleware/app-error";

const DAYS = 30;

type DayCount = { day: string; count: number };

function fill(rows: DayCount[]): DayCount[] {
  const byDay = new Map(rows.map((r) => [r.day, Number(r.count)]));
  const out: DayCount[] = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    out.push({ day, count: byDay.get(day) ?? 0 });
  }
  return out;
}

const dayOf = (col: unknown) => sql<string>`to_char(date_trunc('day', ${col}), 'YYYY-MM-DD')`;

/** GET /api/admin/telemetry: installs, logins, signups, usage and bug totals. */
export async function getAdminTelemetry() {
  const since = new Date(Date.now() - DAYS * 86_400_000);
  const dayStart = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");

  const [installs, installsByOs, installsByVersion, installDays, loginDays, signupDays, [bugCounts], [today], [calls]] =
    await Promise.all([
      db.select({ n: sql<number>`count(*)::int` }).from(installEvents),
      db
        .select({ key: installEvents.os, n: sql<number>`count(*)::int` })
        .from(installEvents)
        .groupBy(installEvents.os)
        .orderBy(desc(sql`count(*)`)),
      db
        .select({ key: installEvents.version, n: sql<number>`count(*)::int` })
        .from(installEvents)
        .groupBy(installEvents.version)
        .orderBy(desc(sql`count(*)`))
        .limit(10),
      db
        .select({ day: dayOf(installEvents.createdAt), count: sql<number>`count(*)::int` })
        .from(installEvents)
        .where(gte(installEvents.createdAt, since))
        .groupBy(sql`1`),
      db
        .select({ day: dayOf(sessions.createdAt), count: sql<number>`count(distinct ${sessions.userId})::int` })
        .from(sessions)
        .where(gte(sessions.createdAt, since))
        .groupBy(sql`1`),
      db
        .select({ day: dayOf(users.createdAt), count: sql<number>`count(*)::int` })
        .from(users)
        .where(gte(users.createdAt, since))
        .groupBy(sql`1`),
      db
        .select({
          open: sql<number>`count(*) filter (where ${bugReports.status} = 'open')::int`,
          total: sql<number>`count(*)::int`,
        })
        .from(bugReports),
      db
        .select({ n: sql<number>`count(distinct ${sessions.userId})::int` })
        .from(sessions)
        .where(gte(sessions.createdAt, dayStart)),
      db
        .select({ n: sql<number>`count(*)::int`, cost: sql<string>`coalesce(sum(${usageLedger.costMicro}),0)` })
        .from(usageLedger)
        .where(gte(usageLedger.createdAt, since)),
    ]);

  return {
    installs: {
      total: installs[0]?.n ?? 0,
      byOs: installsByOs.map((r) => ({ key: r.key, count: r.n })),
      byVersion: installsByVersion.map((r) => ({ key: r.key, count: r.n })),
      perDay: fill(installDays),
    },
    logins: { activeToday: today?.n ?? 0, perDay: fill(loginDays) },
    signups: { perDay: fill(signupDays) },
    usage: { requests30d: calls?.n ?? 0, costMicro30d: Number(calls?.cost ?? 0) },
    bugs: { open: bugCounts?.open ?? 0, total: bugCounts?.total ?? 0 },
    generatedAt: new Date().toISOString(),
  };
}

export async function listBugs(status: "open" | "resolved" | "all") {
  const rows = await db
    .select()
    .from(bugReports)
    .where(status === "all" ? undefined : eq(bugReports.status, status))
    .orderBy(desc(bugReports.lastSeenAt))
    .limit(200);
  return rows.map((b) => ({
    id: b.id,
    source: b.source,
    message: b.message,
    stack: b.stack,
    url: b.url,
    version: b.version,
    userAgent: b.userAgent,
    status: b.status,
    occurrences: b.occurrences,
    firstSeenAt: b.firstSeenAt.toISOString(),
    lastSeenAt: b.lastSeenAt.toISOString(),
  }));
}

export async function setBugStatus(id: string, status: "open" | "resolved") {
  const [row] = await db.update(bugReports).set({ status }).where(eq(bugReports.id, id)).returning({ id: bugReports.id });
  if (!row) throw new AppError(404, "not_found", "Bug not found");
}
