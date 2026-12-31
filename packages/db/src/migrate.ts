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

    // Idempotent post-migration backfill for historical SHIPPED packages (kept outside .sql for ddl-allowlist).
    // Excludes any package currently undergoing verification via system_state('pending_self_update').
    const backfillRes = await client.query(`
      UPDATE packages p
      SET shipped_at = p.updated_at
      WHERE p.status = 'SHIPPED'
        AND p.shipped_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM system_state s
          INNER JOIN runs r ON r.id::text = s.value_json->>'run_id'
          WHERE s.key = 'pending_self_update'
            AND r.package_id = p.id
        )
    `);
    if (backfillRes.rowCount && backfillRes.rowCount > 0) {
      console.log(`[db:migrate] backfilled shipped_at on ${backfillRes.rowCount} historical SHIPPED packages`);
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
