import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Shared loader for the CLI installer scripts served by the /install* routes
 * (app/install, app/install.sh, app/install.ps1).
 *
 * The scripts live in terminal/scripts/ (single source of truth — the same
 * files GoReleaser attaches to GitHub releases). On Vercel they are
 * force-included in the serverless bundle via outputFileTracingIncludes in
 * next.config.mjs; in Docker they are COPYed to /app/terminal/scripts.
 *
 * cwd is apps/web (workspace root) locally, and /app in the runtime image, so
 * the candidates below cover both plus being run from the repo root.
 */
export async function readInstallScript(
  name: "install.sh" | "install.ps1",
): Promise<string> {
  const candidates = [
    join(process.cwd(), "..", "..", "terminal", "scripts", name),
    join(process.cwd(), "terminal", "scripts", name),
  ];
  const script = candidates.find((p) => existsSync(p));
  if (!script) {
    // Previously this was `find(...)!` — a non-null assertion that only lies to
    // the type checker. At runtime it handed `undefined` to readFile, which
    // failed as "The path argument must be of type string... Received undefined":
    // a 500 that pointed nowhere near the real cause. Name every path we tried.
    throw new Error(
      `readInstallScript: ${name} not found. Tried:\n` +
        candidates.map((p) => `  - ${p}`).join("\n") +
        "\nIn the Docker image, terminal/scripts must be COPYed into /app.",
    );
  }
  return readFile(script, "utf8");
}

/** Plain-text response used by all /install* routes. */
export function installScriptResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600, s-maxage=3600",
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
