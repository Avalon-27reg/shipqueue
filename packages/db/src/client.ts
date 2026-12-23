import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { schema } from "./schema.js";

export type ShipQueueDb = NodePgDatabase<typeof schema>;

export interface DbClient {
  db: ShipQueueDb;
  pool: Pool;
}

export function createDbClient(connectionString?: string): DbClient {
  const url = connectionString ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required to create a ShipQueue DB client");
  }
  const pool = new Pool({ connectionString: url });
  const db = drizzle(pool, { schema });
  return { db, pool };
}

export async function pingDb(db: ShipQueueDb): Promise<void> {
  await db.execute(sql`SELECT 1`);
}
