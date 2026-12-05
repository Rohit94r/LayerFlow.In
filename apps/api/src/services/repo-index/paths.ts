/**
 * Path rules for the repository index. The CLI applies the same filters
 * locally; the server re-validates everything it receives (and applies them to
 * GitHub trees), so a modified client cannot index a secret file.
 */

/** Basenames that are never indexed (case-insensitive). */
const SECRET_BASENAME: RegExp[] = [
  /^\.env(\..*)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_rsa/i,
  /\.p12$/i,
  /^credentials/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^secrets\./i,
];

export function isSecretPath(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  return SECRET_BASENAME.some((re) => re.test(base));
}

/** Directories GitHub indexing skips (the CLI honours .gitignore itself). */
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
]);

const BINARY_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "svgz", "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar",
  "mp3", "mp4", "mov", "avi", "wav", "ogg", "webm", "woff", "woff2", "ttf", "otf", "eot", "exe", "dll", "so",
  "dylib", "bin", "class", "jar", "o", "a", "wasm", "pyc", "lock", "sum", "map", "db", "sqlite", "psd",
]);

export function isIgnoredPath(path: string): boolean {
  const parts = path.split("/");
  if (parts.slice(0, -1).some((p) => IGNORED_DIRS.has(p))) return true;
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  if (base.endsWith(".min.js") || base.endsWith(".min.css")) return true;
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : "";
  return BINARY_EXT.has(ext);
}

export type PathCheck = { ok: true; path: string } | { ok: false; reason: string };

/** Normalise and validate a client-supplied path. */
export function checkIndexPath(raw: string): PathCheck {
  if (!raw || raw.includes("\0") || raw.includes("\\")) return { ok: false, reason: "invalid_path" };
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return { ok: false, reason: "absolute_path" };
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0) return { ok: false, reason: "invalid_path" };
  if (parts.some((p) => p === "..")) return { ok: false, reason: "path_traversal" };
  const path = parts.join("/");
  if (path.length > 1_024) return { ok: false, reason: "invalid_path" };
  if (isSecretPath(path)) return { ok: false, reason: "secret_path" };
  return { ok: true, path };
}

const LANGUAGES: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  go: "go", py: "python", rs: "rust", java: "java", kt: "kotlin", rb: "ruby", php: "php", c: "c", h: "c",
  cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp", swift: "swift", sql: "sql", sh: "shell", bash: "shell",
  md: "markdown", json: "json", yaml: "yaml", yml: "yaml", toml: "toml", css: "css", html: "html", vue: "vue",
  svelte: "svelte", tf: "terraform", proto: "protobuf",
};

export function languageForPath(path: string): string | null {
  const base = path.split("/").pop() ?? path;
  if (base === "Dockerfile") return "dockerfile";
  if (base === "Makefile") return "make";
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1).toLowerCase() : "";
  return LANGUAGES[ext] ?? null;
}
