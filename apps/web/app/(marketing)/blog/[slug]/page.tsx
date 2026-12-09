import type { Metadata } from "next";
import { formatPublished } from "@/lib/blog/format";
import Link from "next/link";
import { notFound } from "next/navigation";
import BlogContent from "@/components/blog/BlogContent";
import BlogTOC from "@/components/blog/BlogTOC";
import RelatedPosts from "@/components/blog/RelatedPosts";
import BlogCta from "@/components/blog/BlogCta";
import { getRemotePosts } from "@/lib/blog/remote";
import {
  getAllSlugs,
  getPublishedPostBySlug,
  getRelatedPosts,
  getCategorySlug,
  buildMetaTitle,
  coverImageFor,
  coverImagePathFor,
  SITE_URL,
} from "@/lib/blog";

type Params = Promise<{ slug: string }>;

/** Unlock scheduled posts without a full redeploy */
export const revalidate = 3600;

export function generateStaticParams() {
  // Generate all slugs; unpublished posts 404 until publishedAt <= now
  return getAllSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Params;
}): Promise<Metadata> {
  const { slug } = await params;
  const post =
    getPublishedPostBySlug(slug) ??
    (await getRemotePosts()).find((p) => p.slug === slug);
  if (!post) return { robots: { index: false, follow: false } };

  const url = `/blog/${post.slug}`;
  const pageTitle = buildMetaTitle(post.metaTitle, post.primaryKeyword);
  return {
    title: pageTitle,
    description: post.description,
    keywords: [post.primaryKeyword, ...post.secondaryKeywords, ...post.tags],
    authors: [{ name: post.author }],
    alternates: { canonical: url },
    openGraph: {
      type: "article",
      url,
      title: pageTitle,
      description: post.description,
      images: [{ url: coverImageFor(post) }],
      publishedTime: post.publishedAt,
      modifiedTime: post.updatedAt ?? post.publishedAt,
      authors: [post.author],
      tags: post.tags,
    },
    twitter: {
      card: "summary_large_image",
      title: pageTitle,
      description: post.description,
      images: [coverImageFor(post)],
    },
  };
}

const formatDate = (iso: string) => formatPublished(iso, "long");

export default async function BlogPostPage({ params }: { params: Params }) {
  const { slug } = await params;
  const post =
    getPublishedPostBySlug(slug) ??
    (await getRemotePosts()).find((p) => p.slug === slug);
  if (!post) notFound();

  const related = getRelatedPosts(post, 3);
  const tocItems = post.blocks
    .filter(
      (b): b is Extract<typeof b, { type: "h2" | "h3" }> =>
        b.type === "h2" || b.type === "h3",
    )
    .map((b) => ({
      id: b.id,
      text: b.text,
      level: (b.type === "h2" ? 2 : 3) as 2 | 3,
    }));

  const articleJsonLd = {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: post.title,
    description: post.description,
    image: coverImageFor(post),
    datePublished: post.publishedAt,
    dateModified: post.updatedAt ?? post.publishedAt,
    author: {
      "@type": "Organization",
      name: post.author,
      url: SITE_URL,
    },
    publisher: {
      "@type": "Organization",
      name: "LayerFlow",
      url: SITE_URL,
      logo: {
        "@type": "ImageObject",
        url: `${SITE_URL}/og.png`,
      },
    },
    mainEntityOfPage: {
      "@type": "WebPage",
      "@id": `${SITE_URL}/blog/${post.slug}`,
    },
    keywords: [post.primaryKeyword, ...post.secondaryKeywords].join(", "),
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
        name: post.category,
        item: `${SITE_URL}/blog/category/${getCategorySlug(post.category)}`,
      },
      {
        "@type": "ListItem",
        position: 3,
        name: post.title,
        item: `${SITE_URL}/blog/${post.slug}`,
      },
    ],
  };

  const faqBlock = post.blocks.find((b) => b.type === "faq");
  const faqJsonLd =
    faqBlock && faqBlock.type === "faq"
      ? {
          "@context": "https://schema.org",
          "@type": "FAQPage",
          mainEntity: faqBlock.items.map((item) => ({
            "@type": "Question",
            name: item.q,
            acceptedAnswer: {
              "@type": "Answer",
              text: item.a.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"),
            },
          })),
        }
      : null;

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(articleJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbJsonLd) }}
      />
      {faqJsonLd ? (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }}
        />
      ) : null}

      <article className="mx-auto w-full max-w-6xl px-5 pb-16 pt-16 sm:px-8 sm:pb-24 sm:pt-24">
        <header className="mx-auto max-w-3xl">
          <nav className="text-sm text-faint" aria-label="Breadcrumb">
            <Link href="/blog" className="hover:text-ink">
              Blog
            </Link>
            <span className="mx-2">/</span>
            <Link
              href={`/blog/category/${getCategorySlug(post.category)}`}
              className="text-muted hover:text-ink"
            >
              {post.category}
            </Link>
          </nav>
          <h1 className="mt-4 font-sans text-4xl font-semibold tracking-tight text-ink sm:text-5xl">
            {post.title}
          </h1>
          <p className="mt-5 text-lg leading-relaxed text-muted">
            {post.description}
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border pb-8 text-sm text-faint">
            <span>{post.author}</span>
            <span aria-hidden>·</span>
            <time dateTime={post.publishedAt}>
              {formatDate(post.publishedAt)}
            </time>
            <span aria-hidden>·</span>
            <span>{post.readingTime}</span>
          </div>
        </header>

        <div className="mx-auto mt-8 max-w-3xl overflow-hidden rounded-xl border border-border">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={coverImagePathFor(post)}
            alt={`${post.title} — LayerFlow blog illustration`}
            className="h-52 w-full object-cover sm:h-72"
          />
        </div>

        <div className="mx-auto mt-10 grid gap-10 lg:grid-cols-[minmax(0,1fr)_240px]">
          <div className="min-w-0 lg:order-1">
            <BlogContent blocks={post.blocks} />
            <p className="mt-10 border-t border-border pt-4 text-sm text-faint">
              Published{" "}
              <time dateTime={post.publishedAt}>{formatDate(post.publishedAt)}</time>
              {post.updatedAt && post.updatedAt !== post.publishedAt ? (
                <>
                  {" "}· Updated <time dateTime={post.updatedAt}>{formatDate(post.updatedAt)}</time>
                </>
              ) : null}
            </p>
            <RelatedPosts posts={related} />
            <BlogCta className="mt-12" />
          </div>
          <aside className="lg:order-2">
            <BlogTOC items={tocItems} />
          </aside>
        </div>
      </article>
    </>
  );
}
