import { eq } from "drizzle-orm";
import type { BlogPost } from "./types";
import { isPostPublished } from "./index";

/** Articles pushed via the automation webhook. Fails soft: a DB outage never breaks the static blog. */
export async function getRemotePosts(): Promise<BlogPost[]> {
  try {
    const [{ db }, { remotePosts }] = await Promise.all([
      import("@layerflow/api/src/db/client"),
      import("@layerflow/api/src/db/schema/remote-posts"),
    ]);
    const rows = await db.select().from(remotePosts).where(eq(remotePosts.status, "published"));
    return rows
      .map((r) => r.post as unknown as BlogPost)
      .filter((p) => isPostPublished(p))
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  } catch {
    return [];
  }
}

export async function upsertRemotePost(post: BlogPost): Promise<void> {
  const [{ db }, { remotePosts }] = await Promise.all([
    import("@layerflow/api/src/db/client"),
    import("@layerflow/api/src/db/schema/remote-posts"),
  ]);
  const publishedAt = new Date(post.publishedAt);
  await db
    .insert(remotePosts)
    .values({ slug: post.slug, post: post as unknown as Record<string, unknown>, status: "published", publishedAt })
    .onConflictDoUpdate({
      target: remotePosts.slug,
      set: { post: post as unknown as Record<string, unknown>, status: "published", publishedAt, updatedAt: new Date() },
    });
}

export async function deleteRemotePost(slug: string): Promise<void> {
  const [{ db }, { remotePosts }] = await Promise.all([
    import("@layerflow/api/src/db/client"),
    import("@layerflow/api/src/db/schema/remote-posts"),
  ]);
  await db.delete(remotePosts).where(eq(remotePosts.slug, slug));
}
