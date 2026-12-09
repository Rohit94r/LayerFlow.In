import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { normalizeArticle } from "@/lib/blog/remote-normalize";
import { deleteRemotePost, upsertRemotePost } from "@/lib/blog/remote";
import { SITE_URL } from "@/lib/blog";
import { fetchAentazoArticle } from "@/lib/server/aentazo-content";
import { safeBlogPaths, verifyLayerflowSignature } from "@/lib/server/layerflow-webhook";

/**
 * LayerFlow / Aentazo content webhook receiver.
 *
 * Point the integration's "Receiver URL" at https://<site>/api/layerflow (or
 * /api/aentazo) and set the same secret in this site's environment.
 * Requests are HMAC-SHA256 signed (X-LayerFlow-Signature or X-Aentazo-Signature).
 *
 * Handles: test/ping (answers 200, posts nothing) and published content
 * (saved to the remote_posts table, then /blog and the post page revalidate).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY = 1_000_000;

export async function POST(request: Request) {
  const secret = (
    process.env.LAYERFLOW_WEBHOOK_SECRET ??
    process.env.LAYERFLOW_SECRET ??
    process.env.AENTAZO_WEBHOOK_SECRET
  )?.trim();
  if (!secret) {
    return NextResponse.json({ error: "receiver not configured" }, { status: 503 });
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY) {
    return NextResponse.json({ error: "payload too large" }, { status: 413 });
  }
  const signature =
    request.headers.get("x-layerflow-signature") ??
    request.headers.get("x-aentazo-signature");
  if (!verifyLayerflowSignature(raw, signature, secret)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const event = typeof body.event === "string" ? body.event : "";
  if (event === "test" || event === "ping" || event === "") {
    return NextResponse.json({ ok: true, received: event || "ping" });
  }

  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const article = obj(body.content) ?? obj(body.article) ?? obj(body.post) ?? obj(body.data) ?? body;

  if (event.endsWith("deleted") || event.endsWith("unpublished")) {
    const slug = typeof article.slug === "string" ? article.slug : "";
    if (!/^[a-z0-9][a-z0-9-]{0,200}$/i.test(slug)) {
      return NextResponse.json({ error: "slug required" }, { status: 400 });
    }
    await deleteRemotePost(slug);
    const paths = safeBlogPaths(slug);
    for (const p of paths) revalidatePath(p);
    return NextResponse.json({ ok: true, event, deleted: slug });
  }

  let post = normalizeArticle(article);
  if (!post) {
    // Aentazo may send only { slug, title } and keep the body on its side: fetch it.
    const slug = typeof article.slug === "string" ? article.slug : "";
    const full = slug ? await fetchAentazoArticle(slug) : null;
    if (full) post = normalizeArticle({ ...article, ...full });
  }
  if (!post) {
    console.error("[layerflow-webhook] unusable article, keys:", Object.keys(article).join(","));
    return NextResponse.json(
      {
        error: "article needs a title and content",
        received_keys: Object.keys(article),
        hint: "set AENTAZO_API_URL and AENTAZO_API_KEY so the receiver can fetch the article body",
      },
      { status: 422 },
    );
  }
  try {
    await upsertRemotePost(post);
  } catch (err) {
    console.error("[layerflow-webhook] save failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "could not save article" }, { status: 500 });
  }
  const paths = safeBlogPaths(post.slug);
  for (const p of paths) revalidatePath(p);
  revalidatePath("/sitemap.xml");
  return NextResponse.json({ ok: true, event, saved: post.slug, url: `${SITE_URL}/blog/${post.slug}`, revalidated: paths });
}
