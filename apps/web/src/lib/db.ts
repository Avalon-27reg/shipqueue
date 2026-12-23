import { createDbClient, pingDb, type DbClient } from "@shipqueue/db";

declare global {
  var __shipqueueDbClient: DbClient | undefined;
}

export function getWebDbClient(): DbClient {
  if (!globalThis.__shipqueueDbClient) {
    globalThis.__shipqueueDbClient = createDbClient();
  }
  return globalThis.__shipqueueDbClient;
}

export async function pingDatabase(): Promise<void> {
  const { db } = getWebDbClient();
  await pingDb(db);
}
