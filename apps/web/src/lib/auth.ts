import crypto from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { SecretRedactor } from "@shipqueue/contracts";
import { runners, type ShipQueueDb } from "@shipqueue/db";
import type { z } from "zod";

export interface AuthenticatedRunner {
  id: string;
  name: string;
}

export interface AuthenticatedCliCaller {
  kind: "cli_token" | "bridge_token";
  actor: string;
  runnerId: null;
}

export type CliAuthResult =
  | { ok: true; caller: AuthenticatedCliCaller }
  | { ok: false; status: 401 | 403; code: string; error: string };

let cachedRedactorKey = "";
let cachedRedactor = new SecretRedactor();
const runtimeRedactedSecrets = new Set<string>();

export function registerWebRedactedSecrets(secrets: readonly (string | null | undefined)[]): void {
  let added = false;
  for (const raw of secrets) {
    const trimmed = raw?.trim();
    if (trimmed && !runtimeRedactedSecrets.has(trimmed)) {
      runtimeRedactedSecrets.add(trimmed);
      added = true;
    }
  }
  if (added) {
    cachedRedactorKey = "";
  }
}

export function getWebSecretRedactor(): SecretRedactor {
  const cliToken = process.env.SHIPQUEUE_CLI_TOKEN?.trim() ?? "";
  const bridgeToken = process.env.SHIPQUEUE_BRIDGE_TOKEN?.trim() ?? "";
  const dbUrl = process.env.DATABASE_URL?.trim() ?? "";
  const adminHash = process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH?.trim() ?? "";
  const portalCookieSecret = process.env.SHIPQUEUE_PORTAL_COOKIE_SECRET?.trim() ?? "";
  const portalIdentitySecret = process.env.SHIPQUEUE_PORTAL_IDENTITY_SECRET?.trim() ?? "";
  const runtimeList = Array.from(runtimeRedactedSecrets).sort();
  const key = [
    cliToken,
    bridgeToken,
    dbUrl,
    adminHash,
    portalCookieSecret,
    portalIdentitySecret,
    ...runtimeList
  ].join("\0");
  if (key !== cachedRedactorKey) {
    cachedRedactorKey = key;
    cachedRedactor = new SecretRedactor(
      [
        cliToken,
        bridgeToken,
        dbUrl,
        adminHash,
        portalCookieSecret,
        portalIdentitySecret,
        ...runtimeList
      ].filter(Boolean)
    );
  }
  return cachedRedactor;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function timingSafeEqualSha256(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

export async function authenticateRunner(
  db: ShipQueueDb,
  request: Request
): Promise<AuthenticatedRunner | null> {
  const token = extractBearerToken(request);
  if (!token) return null;

  const tokenHash = sha256Hex(token);
  const [runner] = await db
    .select({ id: runners.id, name: runners.name })
    .from(runners)
    .where(and(eq(runners.tokenHash, tokenHash), isNull(runners.revokedAt)))
    .limit(1);

  return runner ?? null;
}

/**
 * Authenticates /api/cli/* callers strictly via SHIPQUEUE_CLI_TOKEN or (when
 * allowBridgeToken is true) the dedicated SHIPQUEUE_BRIDGE_TOKEN.
 * Runner tokens are NEVER accepted on /api/cli/* endpoints.
 */
export function authenticateCli(
  request: Request,
  options?: { allowBridgeToken?: boolean }
): CliAuthResult {
  const token = extractBearerToken(request);
  if (!token) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      error: "Invalid or missing CLI token"
    };
  }

  const configuredCliToken = process.env.SHIPQUEUE_CLI_TOKEN?.trim();
  if (configuredCliToken && timingSafeEqualSha256(token, configuredCliToken)) {
    return {
      ok: true,
      caller: {
        kind: "cli_token",
        actor: "cli",
        runnerId: null
      }
    };
  }

  const configuredBridgeToken = process.env.SHIPQUEUE_BRIDGE_TOKEN?.trim();
  if (configuredBridgeToken && timingSafeEqualSha256(token, configuredBridgeToken)) {
    if (options?.allowBridgeToken) {
      return {
        ok: true,
        caller: {
          kind: "bridge_token",
          actor: "bridge",
          runnerId: null
        }
      };
    }
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      error: "Bridge token is not permitted for this CLI endpoint"
    };
  }

  return {
    ok: false,
    status: 401,
    code: "UNAUTHORIZED",
    error: "Invalid or missing CLI token"
  };
}

export function jsonResponse(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

export async function parseJsonBody<S extends z.ZodTypeAny>(
  request: Request,
  schema: S
): Promise<{ ok: true; data: z.output<S> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return {
      ok: false,
      response: jsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON request body" })
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: jsonResponse(400, {
        code: "VALIDATION_ERROR",
        error: "Request validation failed",
        issues: parsed.error.issues
      })
    };
  }

  return { ok: true, data: parsed.data };
}
