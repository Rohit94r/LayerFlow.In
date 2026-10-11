/**
 * Business agents — the tools that make a job do commercial work.
 *
 * Registered separately from `services/agents/tools` on purpose. Those tools
 * touch a developer's filesystem and shell; these reach out across the public
 * internet on a customer's behalf. Keeping them apart means the blast radius
 * of "what can this agent reach" is answerable by reading one short file, and
 * it means adding an SEO tool can never accidentally inherit a shell.
 *
 * Every tool here is deterministic. The model calls it, but the model does not
 * produce its numbers — it describes and prioritises what these functions
 * measured. That split is the whole reason the output is worth paying for.
 */

import { registerTool } from "../agents/tools";
import { auditPage } from "./seo-audit";
import { compareSites, MAX_SITES } from "./site-compare";

function asString(v: unknown): string {
  return typeof v === "string" ? v : String(v ?? "");
}

/**
 * Audit one page's on-page SEO.
 *
 * Returns measured signals plus findings, not prose. A model handed prose has
 * to guess at numbers; handed this, it can only report what it was given.
 */
registerTool(
  "audit_page",
  "Fetch a public page and return measured on-page SEO signals: title, meta description, canonical, headings, approximate word count, link counts, structured data, and findings derived from them. Use this instead of guessing what a page contains.",
  async (_ctx, args) => {
    const url = asString(args.url).trim();
    if (!url) return { ok: false, output: "", error: "Missing 'url' argument" };

    try {
      const audit = await auditPage(url);

      if (!audit.ok) {
        // An unreachable page is reported, not thrown. Losing one site out of
        // ten must not lose the other nine.
        return {
          ok: true,
          output: JSON.stringify(
            {
              url: audit.requestedUrl,
              ok: false,
              reason: audit.error,
              note: "This page could not be measured. Do not describe its contents from memory — say it was unreachable.",
            },
            null,
            2,
          ),
        };
      }

      return { ok: true, output: JSON.stringify(audit, null, 2).slice(0, 20_000) };
    } catch (err) {
      return {
        ok: false,
        output: "",
        error: err instanceof Error ? err.message : "audit failed",
      };
    }
  },
);

/**
 * Compare a site against its competitors.
 *
 * The single call that makes the SEO agent worth having: it fetches every
 * site, measures the same signals on each, and returns only the differences.
 * A model doing this by hand would call audit_page N times and then diff the
 * results in prose — which is where invented numbers enter.
 */
registerTool(
  "compare_sites",
  `Audit one site against up to ${MAX_SITES} competitor URLs and return measured gaps plus a priority order. Returns traffic/ranking/backlink questions as "needs provider data" — never invent answers to those.`,
  async (_ctx, args) => {
    const subject = asString(args.subject ?? args.site ?? args.url).trim();
    const raw = args.competitors ?? args.competitor_urls;
    const competitors = Array.isArray(raw)
      ? raw.map((c) => asString(c).trim()).filter(Boolean)
      : asString(raw)
        .split(/[\s,]+/)
        .map((c) => c.trim())
        .filter(Boolean);

    if (!subject) return { ok: false, output: "", error: "Missing 'subject' argument" };
    if (competitors.length === 0) {
      return { ok: false, output: "", error: "Missing 'competitors' argument" };
    }
    if (competitors.length > MAX_SITES) {
      return {
        ok: false,
        output: "",
        error: `Too many competitors (${competitors.length}). The limit is ${MAX_SITES}. Audit in batches instead.`,
      };
    }

    try {
      const comparison = await compareSites({ subject, competitors });
      return { ok: true, output: JSON.stringify(comparison, null, 2).slice(0, 40_000) };
    } catch (err) {
      return {
        ok: false,
        output: "",
        error: err instanceof Error ? err.message : "comparison failed",
      };
    }
  },
);

export const BUSINESS_TOOL_NAMES = ["audit_page", "compare_sites"];