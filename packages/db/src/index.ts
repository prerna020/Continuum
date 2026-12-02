import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { continuum } from "./schema.ts";

export function getDatabaseUrl(value: string | undefined): string {
  if (value && URL.canParse(value)) {
    const url = new URL(value);

    if (
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.hostname &&
      url.pathname.length > 1
    ) {
      return value;
    }
  }

  throw new Error(
    "DATABASE_URL must be a PostgreSQL URL with a hostname and database name.",
  );
}

export function createDatabase(
  connectionString: string,
  queryTimeout?: number,
) {
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 2000,
    query_timeout: queryTimeout,
  });

  // Checked-out clients emit socket errors as well as rejecting pending queries.
  pool.on("connect", (client) => client.on("error", () => {}));
  return { db: drizzle(pool), pool };
}

export async function isDatabaseReady(
  db: ReturnType<typeof createDatabase>["db"],
) {
  const result = await db.execute<{ ready: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = to_regclass(${`${continuum.schemaName}.runs`})
        AND attname = 'fork_checkpoint_id' AND NOT attisdropped
    ) AS ready
  `);

  return result.rows[0]?.ready === true;
}
