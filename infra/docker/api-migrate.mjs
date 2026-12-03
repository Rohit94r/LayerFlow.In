// Apply pending Drizzle migrations. Baked into the API image as
// /app/apps/api/migrate.mjs and run as a separate deploy step:
//
//   docker compose run --rm migrate          (compose.kvm8.yml / compose.local-e2e.yml)
//
// Reads MIGRATE_DATABASE_URL, falling back to DATABASE_URL. On Neon, point
// MIGRATE_DATABASE_URL at the DIRECT (non "-pooler") host: the advisory lock
// below is session-level and does not survive a transaction pooler.
//
// Safe to re-run: Drizzle records applied migrations in
// drizzle.__drizzle_migrations and skips them. All pending migrations run in
// one transaction, so a failure leaves the database as it was.
// Exit code 0 = up to date, 1 = failed (the deploy must stop).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, "drizzle");
// Any constant works; it only has to be the same for every migrator.
const LOCK_KEY = 7_211_042;

const url = process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error("migrate: DATABASE_URL (or MIGRATE_DATABASE_URL) is not set");
  process.exit(1);
}
const host = (() => {
  try {
    return new URL(url).host;
  } catch {
    return "(unparseable URL)";
  }
})();

const journal = JSON.parse(readFileSync(path.join(migrationsFolder, "meta", "_journal.json"), "utf8"));
const expected = journal.entries.length;

async function appliedCount(client) {
  const { rows } = await client.query(
    "select to_regclass('drizzle.__drizzle_migrations') is not null as present",
  );
  if (!rows[0].present) return 0;
  const res = await client.query("select count(*)::int as n from drizzle.__drizzle_migrations");
  return res.rows[0].n;
}

const lockClient = new pg.Client({ connectionString: url, connectionTimeoutMillis: 20_000 });
// One connection, so the SET below applies to the session Drizzle migrates on.
const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 20_000 });

let code = 0;
try {
  console.log(`migrate: target ${host}, ${expected} migrations in the image`);
  await lockClient.connect();
  await lockClient.query("select pg_advisory_lock($1)", [LOCK_KEY]);

  const before = await appliedCount(lockClient);
  console.log(`migrate: ${before} applied before`);
  // Never queue behind a long-running production query forever: give up on a
  // table lock after 30 s and fail the deploy instead.
  const session = await pool.connect();
  await session.query("SET lock_timeout = '30s'");
  session.release();
  await migrate(drizzle(pool), { migrationsFolder });
  const after = await appliedCount(lockClient);
  console.log(`migrate: ${after} applied after (${after - before} new)`);

  if (after < expected) {
    // Drizzle skips files whose timestamp is older than the last applied one.
    // That only happens if migrations were applied by hand or out of order.
    console.error(
      `migrate: WARNING the database records ${after} migrations but the image has ${expected}. ` +
        "Compare drizzle.__drizzle_migrations with apps/api/drizzle/meta/_journal.json.",
    );
    code = 1;
  }
} catch (err) {
  console.error(`migrate: FAILED: ${err instanceof Error ? err.message : err}`);
  code = 1;
} finally {
  await lockClient.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
  await Promise.allSettled([lockClient.end(), pool.end()]);
}
process.exitCode = code;
