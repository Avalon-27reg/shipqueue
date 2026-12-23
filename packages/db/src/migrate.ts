import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, "../migrations");

async function runMigrations(): Promise<void> {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgres://shipqueue:shipqueue_dev_password@127.0.0.1:5434/shipqueue";

  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS _shipqueue_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const files = fs
      .readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();

    if (files.length === 0) {
      throw new Error(`No SQL migration files found in ${migrationsDir}`);
    }

    for (const filename of files) {
      const check = await client.query(
        "SELECT 1 FROM _shipqueue_migrations WHERE filename = $1",
        [filename]
      );
      if (check.rowCount && check.rowCount > 0) {
        console.log(`[db:migrate] skip ${filename} (already applied)`);
        continue;
      }

      const sqlContent = fs.readFileSync(path.join(migrationsDir, filename), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sqlContent);
        await client.query("INSERT INTO _shipqueue_migrations (filename) VALUES ($1)", [
          filename
        ]);
        await client.query("COMMIT");
        console.log(`[db:migrate] applied ${filename}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
}

runMigrations().catch((err) => {
  console.error("[db:migrate] failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
