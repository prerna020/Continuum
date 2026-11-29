import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabase, getDatabaseUrl } from "./index.ts";

const databaseUrl = getDatabaseUrl(process.env.DATABASE_URL);
const { db, pool } = createDatabase(databaseUrl);

try {
  await migrate(db, {
    migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)),
  });
  console.log("PostgreSQL migrations are up to date.");
} catch {
  console.error(
    "PostgreSQL migration failed. Check the database connection and migration files.",
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
