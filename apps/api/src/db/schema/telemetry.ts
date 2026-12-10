import { index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtOnly, idColumn } from "./_helpers";

/**
 * One row per `lf` install/upgrade, pinged by the installers. Anonymous: no
 * user, no IP; just platform and version, so the admin can count installs.
 */
export const installEvents = pgTable(
  "install_events",
  {
    id: idColumn("ins"),
    os: text("os").notNull(),
    arch: text("arch").notNull(),
    version: text("version").notNull(),
    /** "sh" | "ps1" | "brew" | other short label. */
    source: text("source").notNull().default("sh"),
    ...createdAtOnly,
  },
  (t) => [index("install_events_created_idx").on(t.createdAt)],
);

/**
 * Bug log: unhandled API errors, web crashes and `lf` reports. Rows with the
 * same fingerprint collapse into one with a running count.
 */
export const bugReports = pgTable(
  "bug_reports",
  {
    id: idColumn("bug"),
    fingerprint: text("fingerprint").notNull(),
    /** "api" | "web" | "lf" | "user" */
    source: text("source").notNull(),
    message: text("message").notNull(),
    stack: text("stack"),
    url: text("url"),
    version: text("version"),
    userAgent: text("user_agent"),
    userId: text("user_id"),
    /** "open" | "resolved" */
    status: text("status").notNull().default("open"),
    occurrences: integer("occurrences").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("bug_reports_fingerprint_uq").on(t.fingerprint),
    index("bug_reports_status_seen_idx").on(t.status, t.lastSeenAt),
  ],
);
