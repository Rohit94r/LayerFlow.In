import { resolve } from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

/**
 * Apply any pending drizzle migrations to the production Neon DB.
 *
 *   npm run db:migrate:prod --workspace @layerflow/api
 *
 * Reads DATABASE_URL from the environment, e.g.
 *   DATABASE_URL=postgres://... pnpm --filter @layerflow/api db:migrate:prod
 * On the VPS the compose `migrate` service runs migrations on deploy; this
 * script is for applying them by hand. Safe to re-run: drizzle tracks applied
 * migrations in drizzle.__drizzle_migrations and skips them.
 */

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const host = /@([^/]+)/.exec(url)?.[1]?.split(":")[0];
  console.log("target:", host);

  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const db = drizzle(pool);

  const before = await pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations");
  console.log("applied before run:", before.rows[0].n);

  await migrate(db, { migrationsFolder: resolve("drizzle") });

  const after = await pool.query("SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id");
  for (const r of after.rows) console.log(`  applied #${r.id}  ${String(r.hash).slice(0, 14)}  @ ${new Date(Number(r.created_at)).toISOString()}`);
  console.log("applied after run:", after.rowCount);

  await pool.end();
}

main().catch((err) => {
  console.error("Migration FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
