/**
 * Package registry tools for the Dependency Monitor: the latest npm version
 * and known vulnerabilities from OSV.
 *
 * Fixed hosts only (registry.npmjs.org, api.osv.dev), through the SSRF guard
 * with `allowedHosts`, so a package name can never become a URL somewhere
 * else. Inputs are validated before they reach a path or a body.
 */
import { safeRequest } from "../agents/ssrf";
import { registerTool } from "../agents/tools";

export const NPM_REGISTRY_HOST = "registry.npmjs.org";
export const OSV_API_HOST = "api.osv.dev";
const TIMEOUT_MS = 8_000;
const MAX_BYTES = 512 * 1024;
const MAX_NPM_NAMES = 25;
const MAX_OSV_PACKAGES = 20;
const MAX_VULNS_PER_PACKAGE = 10;

/** npm package names: optional @scope/, lowercase URL-safe characters. */
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]{0,213}$/;

export const OSV_ECOSYSTEMS = ["npm", "PyPI", "Go", "crates.io", "Maven", "RubyGems", "NuGet", "Packagist"] as const;

function npmPath(name: string): string {
  // "@scope/pkg" → "@scope%2Fpkg", the form the registry expects.
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

function namesArg(args: Record<string, unknown>): string[] {
  const raw = Array.isArray(args.names) ? args.names : args.name !== undefined ? [args.name] : [];
  return [...new Set(raw.map((n) => String(n).trim()))].filter(Boolean);
}

registerTool(
  "npm_latest_version",
  `Look up the latest published version of npm packages on registry.npmjs.org. Args: {"names": ["react", "@types/node"]} (up to ${MAX_NPM_NAMES}) or {"name": "react"}.`,
  async (_ctx, args) => {
    const names = namesArg(args ?? {});
    if (names.length === 0) return { ok: false, output: "", error: 'Give "names": ["package", ...] or "name": "package".' };
    if (names.length > MAX_NPM_NAMES) {
      return { ok: false, output: "", error: `At most ${MAX_NPM_NAMES} packages per call; split the list.` };
    }
    const rows: string[] = [];
    for (const name of names) {
      if (!NPM_NAME.test(name)) {
        rows.push(JSON.stringify({ name, error: "not a valid npm package name" }));
        continue;
      }
      const res = await safeRequest(`https://${NPM_REGISTRY_HOST}/${npmPath(name)}/latest`, {
        headers: { accept: "application/json" },
        allowedHosts: [NPM_REGISTRY_HOST],
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
      });
      if (!res.ok) {
        rows.push(JSON.stringify({ name, error: res.error }));
        continue;
      }
      if (res.status === 404) {
        rows.push(JSON.stringify({ name, error: "not found on npm" }));
        continue;
      }
      if (res.status !== 200) {
        rows.push(JSON.stringify({ name, error: `registry answered HTTP ${res.status}` }));
        continue;
      }
      try {
        const doc = JSON.parse(res.body) as { version?: string; deprecated?: string };
        rows.push(
          JSON.stringify({
            name,
            latest: typeof doc.version === "string" ? doc.version : null,
            ...(doc.deprecated ? { deprecated: String(doc.deprecated).slice(0, 200) } : {}),
          }),
        );
      } catch {
        rows.push(JSON.stringify({ name, error: "registry response was not JSON" }));
      }
    }
    return { ok: true, output: [`Latest versions from ${NPM_REGISTRY_HOST}:`, ...rows].join("\n") };
  },
  "network",
);

interface OsvVuln {
  id?: string;
  aliases?: string[];
  summary?: string;
  severity?: Array<{ type?: string; score?: string }>;
  database_specific?: { severity?: string };
  affected?: Array<{ ranges?: Array<{ events?: Array<{ fixed?: string }> }> }>;
}

function fixedVersions(vuln: OsvVuln): string[] {
  const fixed = new Set<string>();
  for (const affected of vuln.affected ?? []) {
    for (const range of affected.ranges ?? []) {
      for (const event of range.events ?? []) if (event.fixed) fixed.add(event.fixed);
    }
  }
  return [...fixed].slice(0, 5);
}

registerTool(
  "osv_query",
  `Look up known vulnerabilities for package versions on api.osv.dev. Args: {"packages": [{"ecosystem": "npm"|"PyPI"|"Go"|..., "name": "lodash", "version": "4.17.20"}]} (up to ${MAX_OSV_PACKAGES}).`,
  async (_ctx, args) => {
    const raw = Array.isArray(args?.packages) ? args.packages : args?.name ? [args] : [];
    if (raw.length === 0) {
      return { ok: false, output: "", error: 'Give "packages": [{"ecosystem": "npm", "name": "...", "version": "..."}].' };
    }
    if (raw.length > MAX_OSV_PACKAGES) {
      return { ok: false, output: "", error: `At most ${MAX_OSV_PACKAGES} packages per call; split the list.` };
    }
    const rows: string[] = [];
    for (const entry of raw) {
      const pkg = (entry ?? {}) as Record<string, unknown>;
      const ecosystem = OSV_ECOSYSTEMS.find((e) => e.toLowerCase() === String(pkg.ecosystem ?? "").toLowerCase());
      const name = String(pkg.name ?? "").trim();
      const version = String(pkg.version ?? "").trim().replace(/^[\^~=v]+/, "");
      if (!ecosystem || !name || name.length > 214 || !/^[\w@./:+-]+$/.test(name)) {
        rows.push(JSON.stringify({ name, ecosystem: pkg.ecosystem ?? null, error: "needs a supported ecosystem and a valid name" }));
        continue;
      }
      if (version && !/^[\w.+-]{1,64}$/.test(version)) {
        rows.push(JSON.stringify({ name, ecosystem, error: "version is not a plain version string" }));
        continue;
      }
      const res = await safeRequest(`https://${OSV_API_HOST}/v1/query`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ package: { ecosystem, name }, ...(version ? { version } : {}) }),
        allowedHosts: [OSV_API_HOST],
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
        redirect: "error",
      });
      if (!res.ok || res.status !== 200) {
        rows.push(JSON.stringify({ name, ecosystem, version: version || null, error: res.ok ? `OSV answered HTTP ${res.status}` : res.error }));
        continue;
      }
      let vulns: OsvVuln[] = [];
      try {
        vulns = ((JSON.parse(res.body) as { vulns?: OsvVuln[] }).vulns ?? []).slice(0, MAX_VULNS_PER_PACKAGE);
      } catch {
        rows.push(JSON.stringify({ name, ecosystem, error: "OSV response was not JSON" }));
        continue;
      }
      rows.push(
        JSON.stringify({
          name,
          ecosystem,
          version: version || null,
          vulnerabilities: vulns.map((v) => ({
            id: v.id ?? null,
            aliases: (v.aliases ?? []).slice(0, 3),
            summary: String(v.summary ?? "").slice(0, 200),
            severity: v.database_specific?.severity ?? v.severity?.[0]?.score ?? null,
            fixed: fixedVersions(v),
          })),
        }),
      );
    }
    return { ok: true, output: [`Known vulnerabilities from ${OSV_API_HOST} (empty list = none known):`, ...rows].join("\n") };
  },
  "network",
);
