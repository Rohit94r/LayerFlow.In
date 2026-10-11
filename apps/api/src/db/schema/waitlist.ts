import { index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtOnly } from "./_helpers";

/**
 * Marketing waitlist — public, unauthenticated signup from the landing page.
 *
 * This table exists because the landing-page form used to render
 * "You're subscribed!" without ever sending the email anywhere. A lead
 * that is not stored is a lead that does not exist.
 *
 * No workspace FK on purpose: this is captured *before* sign-up, so it
 * must accept rows with no user and no workspace.
 */
export const waitlistSignups = pgTable(
  "waitlist_signups",
  {
    /** Lower-cased email. Unique — re-subscribing is a no-op, not an error. */
    email: text("email").notNull(),
    /** Where on the page the signup came from. "hero", "footer", etc. */
    source: text("source"),
    /** Free-text referrer, if we ever start tracking it. */
    referrer: text("referrer"),
    ...createdAtOnly,
  },
  (t) => [
    uniqueIndex("waitlist_signups_email_uq").on(t.email),
    index("waitlist_signups_created_at_idx").on(t.createdAt),
  ],
);

/**
 * Column names we SELECT/ORDER on outside the Drizzle row type.
 * Kept as a named export so an ad-hoc query cannot drift from the schema.
 */
export const WAITLIST_COLUMNS = ["email", "source", "referrer", "created_at"] as const;