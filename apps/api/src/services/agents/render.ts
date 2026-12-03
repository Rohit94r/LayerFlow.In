/**
 * Turning a run's output into something you can send to someone.
 *
 * Chromium comes from Playwright, which is already a dependency of this
 * package. The awkward part is the browser binary: it does not live in
 * `node_modules`, it is downloaded to a cache directory at install time, so a
 * Docker image that copies `node_modules` has the JavaScript and not the
 * browser. `Dockerfile` therefore sets `PLAYWRIGHT_BROWSERS_PATH` and copies
 * the cache in. If it is missing we say so in the error rather than failing
 * with "browserType.launch: Executable doesn't exist", which is the version of
 * this that costs an afternoon.
 */

import { logger } from "../../config/logger";
import { AppError } from "../../middleware/app-error";

export interface RenderResultInput {
  agentName: string;
  /** Human label for the run, e.g. "Freelance prospecting — 12 Oct". */
  title: string;
  /** The agent's actual output. This is what the PDF is *of*. */
  body: string;
  summary?: string | null;
  model?: string | null;
  costUsd?: number | null;
  generatedAt?: Date;
}

/**
 * Escape for HTML text and attribute contexts.
 *
 * Agent output is model output, and model output can contain anything — but it
 * also ends up inside an HTML document that a browser will parse. Without this
 * a run whose text happens to contain a script tag would execute it in the
 * renderer.
 */
function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Very small Markdown subset: headings, bullets, bold, code, and paragraphs.
 *
 * Not a Markdown implementation and not trying to be. Agents write prose and
 * lists, and those two render legibly; everything else degrades to a readable
 * paragraph, which is the right failure for a PDF.
 */
function renderMarkdown(md: string): string {
  const blocks: string[] = [];
  const lines = md.replace(/\r\n/g, "\n").split("\n");

  let list: string[] = [];
  let code: string[] = [];
  let inCode = false;

  const flushList = () => {
    if (list.length === 0) return;
    blocks.push(`<ul>${list.map((i) => `<li>${inline(i)}</li>`).join("")}</ul>`);
    list = [];
  };
  const flushCode = () => {
    if (code.length === 0) return;
    blocks.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
    code = [];
  };

  const inline = (text: string): string =>
    esc(text)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
      .replace(/`([^`\n]+)`/g, "<code>$1</code>");

  for (const raw of lines) {
    const line = raw.trimEnd();

    if (line.trimStart().startsWith("```")) {
      if (inCode) flushCode();
      else flushList();
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      code.push(raw);
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      list.push(line.replace(/^\s*[-*]\s+/, ""));
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      list.push(line.replace(/^\s*\d+\.\s+/, ""));
      continue;
    }

    flushList();

    if (!line.trim()) {
      flushCode();
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 4);
      blocks.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    if (/^(-{3,}|={3,})$/.test(line.trim())) {
      blocks.push("<hr />");
      continue;
    }
    blocks.push(`<p>${inline(line)}</p>`);
  }

  flushList();
  flushCode();
  return blocks.filter((b) => b !== "").join("\n");
}

/**
 * The print document.
 *
 * Light only, deliberately. This is a document someone attaches to an email or
 * hands to a client, and a dark-mode PDF renders as a white page with white
 * text for anyone whose reader forces a dark background.
 */
export function buildResultHtml(input: RenderResultInput): string {
  const at = (input.generatedAt ?? new Date()).toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  });

  const meta: string[] = [`Generated ${at}`];
  if (input.model) meta.push(`Model: ${input.model}`);
  if (typeof input.costUsd === "number") meta.push(`Cost: $${input.costUsd.toFixed(4)}`);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${esc(input.title)}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #111827; line-height: 1.6; font-size: 11.5pt; margin: 0;
  }
  header { border-bottom: 2px solid #f97316; padding-bottom: 12px; margin-bottom: 20px; }
  .eyebrow { font-size: 9pt; letter-spacing: .08em; text-transform: uppercase; color: #6b7280; }
  h1 { font-size: 20pt; margin: 4px 0 8px 0; letter-spacing: -0.01em; }
  .meta { font-size: 9.5pt; color: #6b7280; }
  .summary {
    background: #fff7ed; border-left: 3px solid #f97316;
    padding: 12px 14px; border-radius: 0 6px 6px 0; margin: 0 0 22px 0;
    font-size: 11pt;
  }
  h2 { font-size: 14pt; margin: 22px 0 8px 0; }
  h3, h4 { font-size: 12pt; margin: 18px 0 6px 0; }
  p { margin: 0 0 10px 0; }
  ul { margin: 0 0 12px 0; padding-left: 20px; }
  li { margin-bottom: 5px; }
  code { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 9.5pt;
         background: #f3f4f6; padding: 1px 4px; border-radius: 3px; }
  pre { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px;
        padding: 12px; overflow: hidden; margin: 0 0 14px 0; }
  pre code { background: none; padding: 0; font-size: 9pt; }
  hr { border: none; border-top: 1px solid #e5e7eb; margin: 20px 0; }
  footer { margin-top: 28px; padding-top: 10px; border-top: 1px solid #e5e7eb;
           font-size: 8.5pt; color: #9ca3af; }
</style>
</head>
<body>
  <header>
    <div class="eyebrow">${esc(input.agentName)}</div>
    <h1>${esc(input.title)}</h1>
    <div class="meta">${esc(meta.join("  ·  "))}</div>
  </header>
  ${input.summary ? `<div class="summary">${esc(input.summary)}</div>` : ""}
  ${renderMarkdown(input.body)}
  <footer>Produced by LayerFlow Agents</footer>
</body>
</html>`;
}

/**
 * One Chromium at a time, process-wide. Each costs a few hundred MB, and a
 * burst of exports or run emails must not launch one apiece on a small box.
 */
let pdfSlot: Promise<unknown> = Promise.resolve();

function withPdfSlot<T>(fn: () => Promise<T>): Promise<T> {
  const result = pdfSlot.then(fn, fn);
  pdfSlot = result.catch(() => undefined);
  return result;
}

const LAUNCH_TIMEOUT_MS = 20_000;
const PAGE_TIMEOUT_MS = 15_000;
/** After Chromium fails to start, PDFs are refused for this long instead of relaunching on every request. */
export const BROWSER_RETRY_MS = 10 * 60_000;
let browserUnavailableUntil = 0;

function noBrowser(): AppError {
  return new AppError(
    503,
    "pdf_no_browser",
    "PDF rendering needs a Chromium binary that starts. The API image must run `playwright install chromium` at build time.",
  );
}

/**
 * Render to PDF.
 *
 * Only if Chromium starts: a launch failure (missing binary, timeout, no
 * memory) is a 503 `pdf_no_browser`, and later calls get the same answer
 * without a relaunch for BROWSER_RETRY_MS. Renders are serialized, and the
 * browser is closed in a `finally`: an orphaned headless browser per export is
 * the kind of leak that only shows up as an out-of-memory kill days later.
 */
export function renderResultPdf(input: RenderResultInput): Promise<Buffer> {
  return withPdfSlot(() => renderPdfNow(input));
}

async function renderPdfNow(input: RenderResultInput): Promise<Buffer> {
  if (Date.now() < browserUnavailableUntil) throw noBrowser();

  let chromium: typeof import("playwright").chromium | undefined;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    throw new AppError(
      503,
      "pdf_unavailable",
      "PDF rendering needs Playwright, which is not installed in this build.",
    );
  }
  if (!chromium) {
    throw new AppError(503, "pdf_unavailable", "PDF rendering is unavailable.");
  }

  let browser: Awaited<ReturnType<typeof chromium.launch>>;
  try {
    browser = await chromium.launch({
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      timeout: LAUNCH_TIMEOUT_MS,
    });
  } catch (err) {
    browserUnavailableUntil = Date.now() + BROWSER_RETRY_MS;
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Chromium did not start; PDF rendering is off for a while",
    );
    throw noBrowser();
  }

  try {
    const page = await browser.newPage();
    await page.setContent(buildResultHtml(input), { waitUntil: "load", timeout: PAGE_TIMEOUT_MS });

    const pdf = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "18mm", bottom: "18mm", left: "16mm", right: "16mm" },
    });

    return Buffer.from(pdf);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err: message }, "PDF render failed");
    throw new AppError(502, "pdf_failed", `Could not render the PDF: ${message}`);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * Plain-text export.
 *
 * Not an afterthought: a text file pastes into a ticket, an email or a terminal
 * without a formatting fight, which is often exactly what a result is for.
 */
export function renderResultText(input: RenderResultInput): string {
  const at = (input.generatedAt ?? new Date()).toISOString();
  const rule = "=".repeat(64);
  const lines = [
    rule,
    input.agentName.toUpperCase(),
    input.title,
    rule,
    `Generated: ${at}`,
  ];
  if (input.model) lines.push(`Model: ${input.model}`);
  if (typeof input.costUsd === "number") lines.push(`Cost: $${input.costUsd.toFixed(4)}`);
  lines.push("");
  if (input.summary) {
    lines.push("SUMMARY", "-".repeat(64), input.summary, "");
  }
  lines.push("RESULT", "-".repeat(64), input.body, "");
  return lines.join("\n");
}
