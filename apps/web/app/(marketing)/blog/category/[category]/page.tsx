import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import BlogPostRow from "@/components/blog/BlogPostRow";
import BlogCta from "@/components/blog/BlogCta";
import {
  getCategoryBySlug,
  getCategories,
  getCategorySlug,
  getPublishedPosts,
  categoryMeta,
  buildMetaTitle,
  SITE_URL,
} from "@/lib/blog";

/** Unlock scheduled posts without a full redeploy */
export const revalidate = 3600;

type Params = Promise<{ category: string }>;

export function generateStaticParams() {
  return Object.values(categoryMeta).map((c) => ({ category: c.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Params;
}): Promise<Metadata> {
  const { category } = await params;
  const meta = getCategoryBySlug(category);
  if (!meta) return { robots: { index: false, follow: false } };

  const pageTitle = buildMetaTitle(meta.title);

  return {
    title: pageTitle,
    description: meta.description,
    alternates: { canonical: `/blog/category/${meta.slug}` },
    openGraph: {
      url: `/blog/category/${meta.slug}`,
      title: pageTitle,
      description: meta.description,
      type: "website",
    },
  };
}

export default async function BlogCategoryPage({
  params,
}: {
  params: Params;
}) {
  const { category } = await params;
  const meta = getCategoryBySlug(category);
  if (!meta) notFound();

  const allPosts = getPublishedPosts();
  const categoryPosts = allPosts.filter(
    (p) => categoryMeta[p.category]?.slug === meta.slug,
  );
  const otherCategories = getCategories().filter(
    (c) => categoryMeta[c]?.slug !== meta.slug,
  );

  const categoryPageJsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: meta.title,
    url: `${SITE_URL}/blog/category/${meta.slug}`,
    description: meta.description,
  };

  const breadcrumbJsonLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      {
        "@type": "ListItem",
        position: 1,
        name: "Blog",
        item: `${SITE_URL}/blog`,
      },
      {
        "@type": "ListItem",
        position: 2,
        name: meta.h1,
        item: `${SITE_URL}/blog/category/${meta.slug}`,
      },
    ],
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(categoryPageJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbJsonLd) }}
      />
      <section className="border-b border-border">
        <div className="mx-auto w-full max-w-6xl px-5 pb-12 pt-16 sm:px-8 sm:pb-16 sm:pt-24">
          <nav className="text-sm text-faint" aria-label="Breadcrumb">
            <Link href="/blog" className="hover:text-ink">
              Blog
            </Link>
            <span className="mx-2">/</span>
            <span className="text-muted">{meta.slug}</span>
          </nav>
          <h1 className="mt-4 max-w-3xl font-sans text-4xl font-semibold tracking-tight text-ink sm:text-5xl">
            {meta.h1}
          </h1>
          <p className="mt-5 max-w-2xl text-lg leading-relaxed text-muted">
            {meta.description}
          </p>
          <nav aria-label="Other blog categories" className="mt-6 flex flex-wrap gap-2">
            {otherCategories.map((c) => (
              <Link
                key={c}
                href={`/blog/category/${categoryMeta[c]?.slug ?? getCategorySlug(c)}`}
                className="rounded-full border border-border px-3.5 py-1.5 text-sm text-muted transition-colors hover:border-border-strong hover:text-ink"
              >
                {c}
              </Link>
            ))}
          </nav>
        </div>
      </section>

      <div className="mx-auto w-full max-w-6xl px-5 py-16 sm:px-8 sm:py-24">
        {categoryPosts.length === 0 ? (
          <p className="py-16 text-muted">
            No posts published in this category yet.{" "}
            <Link href="/blog" className="text-brand hover:underline">
              View all
            </Link>
          </p>
        ) : (
          <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
            {categoryPosts.map((post) => (
              <BlogPostRow key={post.slug} post={post} />
            ))}
          </div>
        )}
        <BlogCta className="mt-16" />
      </div>
    </>
  );
}
