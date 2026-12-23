function normalizePostgresTarget(rawUrl: string): { host: string; port: string; dbName: string } {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`Invalid PostgreSQL URL protocol: ${parsed.protocol}`);
  }
  return {
    host: parsed.hostname.toLowerCase(),
    port: parsed.port || "5432",
    dbName: parsed.pathname.replace(/^\/+/, "")
  };
}

/**
 * Returns the isolated test PostgreSQL DSN strictly from SHIPQUEUE_TEST_DATABASE_URL.
 * Fails closed when the variable is missing, targets port 5434 (dev/prod ShipQueue DB),
 * or matches DATABASE_URL, unless SHIPQUEUE_ALLOW_UNSAFE_TEST_DB=1 is explicitly set.
 */
export function getTestDatabaseUrl(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const testUrl = env.SHIPQUEUE_TEST_DATABASE_URL?.trim();
  if (!testUrl) {
    throw new Error(
      "SHIPQUEUE_TEST_DATABASE_URL is required for DB integration tests (refusing to fall back to DATABASE_URL or port 5434)"
    );
  }

  const target = normalizePostgresTarget(testUrl);
  const allowUnsafe = env.SHIPQUEUE_ALLOW_UNSAFE_TEST_DB === "1";

  if (!allowUnsafe) {
    if (target.port === "5434") {
      throw new Error(
        "Refusing to run DB integration tests against port 5434 (use an isolated test DB such as port 55434, or set SHIPQUEUE_ALLOW_UNSAFE_TEST_DB=1 explicitly)"
      );
    }

    const runtimeDbUrl = env.DATABASE_URL?.trim();
    if (runtimeDbUrl) {
      let runtimeTarget: { host: string; port: string; dbName: string } | null = null;
      try {
        runtimeTarget = normalizePostgresTarget(runtimeDbUrl);
      } catch {
        runtimeTarget = null;
      }

      if (
        runtimeDbUrl === testUrl ||
        (runtimeTarget !== null &&
          runtimeTarget.host === target.host &&
          runtimeTarget.port === target.port &&
          runtimeTarget.dbName === target.dbName)
      ) {
        throw new Error(
          "Refusing to run DB integration tests when SHIPQUEUE_TEST_DATABASE_URL matches DATABASE_URL (must target an isolated test database)"
        );
      }
    }
  }

  return testUrl;
}
