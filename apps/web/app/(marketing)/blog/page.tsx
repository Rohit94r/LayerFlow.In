import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import BlogHero from "@/components/blog/BlogHero";
import BlogFilters from "@/components/blog/BlogFilters";
import BlogPostRow from "@/components/blog/BlogPostRow";
import { getRemotePosts } from "@/lib/blog/remote";
import {
  getPublishedPosts,
  SITE_URL,
} from "@/lib/blog";

/** Unlock scheduled posts without a full redeploy (checks publishedAt on each revalidate) */
export const revalidate = 3600;

export const metadata: Metadata = {
  title: "Blog — AI Prompts, LLM Cost & Model Comparison",
  description:
    "Guides on AI prompt management, LLM cost control, multi-model comparison, BYOK, and OpenAI-compatible gateways, with practical workflows from LayerFlow.",
  alternates: { canonical: "/blog" },
  openGraph: {
    url: "/blog",
    title: "Blog — AI Prompts, LLM Cost & Model Comparison | LayerFlow",
    description:
      "Practical guides for prompt workspaces, budgets, compare, and AI gateways.",
  },
};

type SearchParams = Promise<{ category?: string; tag?: string }>;

export default async function BlogIndexPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const { category, tag } = await searchParams;
  let posts = [...(await getRemotePosts()), ...getPublishedPosts()];

  if (category) {
    posts = posts.filter((p) => p.category === category);
  }
  if (tag) {
    const needle = tag.toLowerCase();
    posts = posts.filter((p) =>
      p.tags.some((t) => t.toLowerCase() === needle),
    );
  }

  const categories = [...new Set(posts.map((p) => p.category))];
  const tags = [...new Set(posts.flatMap((p) => p.tags))].sort();

  const collectionJsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: "LayerFlow Blog",
    url: `${SITE_URL}/blog`,
    description:
      "Guides on AI prompt management, LLM cost control, multi-model comparison, and gateways.",
  };

  const itemListJsonLd = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "LayerFlow Blog posts",
    url: `${SITE_URL}/blog`,
    itemListElement: posts.slice(0, 10).map((post, i) => ({
      "@type": "ListItem",
      position: i + 1,
      url: `${SITE_URL}/blog/${post.slug}`,
      name: post.title,
    })),
  };

  const breadcrumbJsonLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      {
        "@type": "ListItem",
        position: 1,
        name: "Home",
        item: SITE_URL,
      },
      {
        "@type": "ListItem",
        position: 2,
        name: "Blog",
        item: `${SITE_URL}/blog`,
      },
    ],
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(collectionJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(itemListJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbJsonLd) }}
      />
      <BlogHero />
      <div className="mx-auto w-full max-w-6xl px-5 py-16 sm:px-8 sm:py-24">
        <Suspense
          fallback={
            <div className="mb-8 h-20 animate-pulse rounded-xl bg-surface-2" />
          }
        >
          <BlogFilters categories={categories} tags={tags} />
        </Suspense>

        <div className="mt-10 grid gap-6 md:grid-cols-2 lg:grid-cols-3">
          {posts.length === 0 ? (
            <p className="py-16 text-muted lg:col-span-3">
              No posts match this filter.{" "}
              <Link href="/blog" className="text-brand hover:underline">
                View all
              </Link>
            </p>
          ) : (
            posts.map((post) => <BlogPostRow key={post.slug} post={post} />)
          )}
        </div>
      </div>
    </>
  );
}
