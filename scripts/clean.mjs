#!/usr/bin/env node
/**
 * Clean build output and caches.
 *
 * Deliberately conservative. It removes things that are DEFINITELY
 * regenerable and never touches source, env files, or anything git is
 * tracking. A "clean" script that deletes something you needed is worse than
 * no clean script.
 *
 *   node scripts/clean.mjs           caches + build output
 *   node scripts/clean.mjs --all     also node_modules (forces a full reinstall)
 */
import { rm, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

/** Directories that only ever hold generated output. */
const BUILD_DIRS = [
  ".next",
  ".turbo",
  "dist",
  "out",
  "build",
  "coverage",
  "playwright-report",
  "test-results",
  ".data",
];

/**
 * Per-package caches. Scoped to workspace dirs rather than walking the whole
 * tree, because walking a monorepo node_modules to find `.cache` is slow and
 * finds other people's caches.
 */
const WORKSPACE_GLOBS = ["apps", "packages"];

const CACHE_FILES = [".tsbuildinfo", "next-env.d.ts"];

async function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    // Never descend into node_modules while measuring — the numbers would be
    // dominated by a reinstall anyway.
    if (e.name === "node_modules") continue;
    if (e.isDirectory()) total += await dirSize(full);
    else if (e.isFile()) {
      try {
        total += (await stat(full)).size;
      } catch {
        /* raced with a build; ignore */
      }
    }
  }
  return total;
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

async function remove(label, path) {
  if (!existsSync(path)) return;
  const size = await dirSize(path);
  await rm(path, { recursive: true, force: true });
  console.log(`  removed  ${label.padEnd(42)} ${size ? mb(size) : ""}`);
}

const all = process.argv.includes("--all");

console.log(`\nCleaning ${ROOT}\n`);

for (const dir of BUILD_DIRS) {
  await remove(dir, join(ROOT, dir));
}

for (const group of WORKSPACE_GLOBS) {
  const groupDir = join(ROOT, group);
  if (!existsSync(groupDir)) continue;
  const packages = await readdir(groupDir, { withFileTypes: true });
  for (const pkg of packages) {
    if (!pkg.isDirectory()) continue;
    for (const dir of BUILD_DIRS) {
      await remove(`${group}/${pkg.name}/${dir}`, join(groupDir, pkg.name, dir));
    }
    for (const f of CACHE_FILES) {
      await remove(`${group}/${pkg.name}/${f}`, join(groupDir, pkg.name, f));
    }
  }
}

// The Go CLI build output (make build, goreleaser, a plain `go build`).
for (const out of ["bin", "dist", "lf"]) {
  await remove(`terminal/${out}`, join(ROOT, "terminal", out));
}

if (all) {
  // --all is the only destructive path, so it says so.
  console.log("\n  --all: removing node_modules. Run `pnpm install` afterwards.\n");
  await remove("node_modules", join(ROOT, "node_modules"));
  for (const group of WORKSPACE_GLOBS) {
    const groupDir = join(ROOT, group);
    if (!existsSync(groupDir)) continue;
    for (const pkg of await readdir(groupDir, { withFileTypes: true })) {
      if (pkg.isDirectory()) {
        await remove(`${group}/${pkg.name}/node_modules`, join(groupDir, pkg.name, "node_modules"));
      }
    }
  }
}

console.log(`\nDone. Reinstall with \`pnpm install\` if you used --all.\n`);