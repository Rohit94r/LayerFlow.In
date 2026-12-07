import { jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { timestamps } from "./_helpers";

/**
 * Blog articles pushed by the LayerFlow automation webhook
 * (apps/web/app/api/layerflow). Static corpus posts live in code; these are
 * merged in at render time. `post` is a full BlogPost-shaped document.
 */
export const remotePosts = pgTable("remote_posts", {
  slug: text("slug").primaryKey(),
  post: jsonb("post").$type<Record<string, unknown>>().notNull(),
  /** published | draft */
  status: text("status").notNull().default("published"),
  publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
  ...timestamps,
});
