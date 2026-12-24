import crypto from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import { adminSessions, type ShipQueueDb } from "@shipqueue/db";
import { sha256Hex } from "./auth";

/**
 * Fixed scrypt parameters for SHIPQUEUE_ADMIN_PASSWORD_HASH:
 * format: `scrypt$<salt_hex>$<hash_hex>`
 * parameters: N=16384, r=8, p=1, keylen=64 bytes (128 hex chars), salt=16 bytes (32 hex chars).
 */
export const ADMIN_PASSWORD_SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  keylen: 64,
  saltBytes: 16
} as const;

const STORED_PASSWORD_HASH_RE = /^scrypt\$([0-9a-f]{32,128})\$([0-9a-f]{128})$/i;

export function hashAdminPassword(password: string, saltHex?: string): string {
  if (!password || password.length === 0) {
    throw new Error("Admin password must be a non-empty string");
  }
  const salt =
    saltHex !== undefined
      ? Buffer.from(saltHex, "hex")
      : crypto.randomBytes(ADMIN_PASSWORD_SCRYPT_PARAMS.saltBytes);
  if (salt.length < 16) {
    throw new Error("Salt must be at least 16 bytes");
  }
  const derived = crypto.scryptSync(password, salt, ADMIN_PASSWORD_SCRYPT_PARAMS.keylen, {
    N: ADMIN_PASSWORD_SCRYPT_PARAMS.N,
    r: ADMIN_PASSWORD_SCRYPT_PARAMS.r,
    p: ADMIN_PASSWORD_SCRYPT_PARAMS.p
  });
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyAdminPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash) return false;
  const match = STORED_PASSWORD_HASH_RE.exec(storedHash.trim());
  if (!match?.[1] || !match[2]) return false;

  const salt = Buffer.from(match[1], "hex");
  const expected = Buffer.from(match[2], "hex");
  if (expected.length !== ADMIN_PASSWORD_SCRYPT_PARAMS.keylen) return false;

  const derived = crypto.scryptSync(password, salt, ADMIN_PASSWORD_SCRYPT_PARAMS.keylen, {
    N: ADMIN_PASSWORD_SCRYPT_PARAMS.N,
    r: ADMIN_PASSWORD_SCRYPT_PARAMS.r,
    p: ADMIN_PASSWORD_SCRYPT_PARAMS.p
  });

  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export const ADMIN_SESSION_COOKIE = "shipqueue_admin_session";
export const ADMIN_SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const LAST_SEEN_THROTTLE_MS = 60_000;

export const LOGIN_RATE_LIMIT_MAX_ATTEMPTS = 5;
export const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_RATE_LIMIT_ENTRIES = 2000;

interface RateLimitBucket {
  timestamps: number[];
}

const loginFailuresByIp = new Map<string, RateLimitBucket>();

function pruneRateLimitStore(nowMs: number): void {
  const cutoff = nowMs - LOGIN_RATE_LIMIT_WINDOW_MS;
  for (const [ip, bucket] of loginFailuresByIp.entries()) {
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
    if (bucket.timestamps.length === 0) {
      loginFailuresByIp.delete(ip);
    }
  }
  while (loginFailuresByIp.size > MAX_RATE_LIMIT_ENTRIES) {
    const oldestKey = loginFailuresByIp.keys().next().value;
    if (oldestKey === undefined) break;
    loginFailuresByIp.delete(oldestKey);
  }
}

export function resetAdminLoginRateLimiter(): void {
  loginFailuresByIp.clear();
}

export function extractClientIp(request: Request): string {
  const customHeader = process.env.SHIPQUEUE_CLIENT_IP_HEADER?.trim().toLowerCase();
  if (customHeader) {
    const val = request.headers.get(customHeader)?.trim();
    if (val) return val.slice(0, 128);
  }

  // For X-Forwarded-For, take the rightmost untrusted hop appended by our reverse proxy
  // (never index 0, and evaluated before X-Real-IP so a client-spoofed X-Real-IP passed
  // through by default reverse-proxy configs cannot bypass rate limiting).
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const rawHops = Number(process.env.SHIPQUEUE_TRUSTED_PROXY_HOPS ?? "1");
      const trustedHops = Number.isInteger(rawHops) && rawHops >= 1 ? rawHops : 1;
      const idx = Math.max(0, parts.length - trustedHops);
      const selected = parts[idx];
      if (selected) return selected.slice(0, 128);
    }
  }

  // Use X-Real-IP only as a fallback when X-Forwarded-For is absent
  // (or set SHIPQUEUE_CLIENT_IP_HEADER=x-real-ip when your proxy explicitly overwrites X-Real-IP).
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 128);

  return "127.0.0.1";
}

export function checkAdminLoginRateLimit(
  ip: string,
  nowMs: number = Date.now()
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const cutoff = nowMs - LOGIN_RATE_LIMIT_WINDOW_MS;
  const bucket = loginFailuresByIp.get(ip);
  if (!bucket) return { allowed: true };

  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
  if (bucket.timestamps.length === 0) {
    loginFailuresByIp.delete(ip);
    return { allowed: true };
  }

  if (bucket.timestamps.length >= LOGIN_RATE_LIMIT_MAX_ATTEMPTS) {
    const oldest = bucket.timestamps[0] ?? nowMs;
    const retryAfterMs = Math.max(1000, oldest + LOGIN_RATE_LIMIT_WINDOW_MS - nowMs);
    return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
  }

  return { allowed: true };
}

export function recordAdminLoginFailure(ip: string, nowMs: number = Date.now()): void {
  pruneRateLimitStore(nowMs);
  const cutoff = nowMs - LOGIN_RATE_LIMIT_WINDOW_MS;
  const bucket = loginFailuresByIp.get(ip);
  const nextTimestamps = bucket ? bucket.timestamps.filter((t) => t > cutoff) : [];
  nextTimestamps.push(nowMs);
  loginFailuresByIp.delete(ip);
  loginFailuresByIp.set(ip, { timestamps: nextTimestamps });
}

export function clearAdminLoginFailures(ip: string): void {
  loginFailuresByIp.delete(ip);
}

export function shouldUseSecureCookie(request?: Request): boolean {
  const override = process.env.SHIPQUEUE_COOKIE_SECURE?.trim().toLowerCase();
  if (override === "false") return false;
  if (override === "true") return true;

  const proto = request?.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (proto === "https") return true;
  return process.env.NODE_ENV === "production";
}

export function buildSessionSetCookieHeader(
  sessionToken: string,
  maxAgeSec: number,
  secure: boolean
): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE}=${sessionToken}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(secure: boolean): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0"
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) {
      map.set(key, value);
    }
  }
  return map;
}

function timingSafeEqualHex(aHex: string, bHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(aHex) || !/^[0-9a-f]+$/i.test(bHex) || aHex.length !== bHex.length) {
    return false;
  }
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Derives the session-bound CSRF token from the HttpOnly session token.
 * The server stores only sha256(csrfToken) in admin_sessions.csrf_token_hash
 * and validates every mutating X-CSRF-Token header against csrf_token_hash via timingSafeEqual.
 */
export function deriveCsrfToken(sessionToken: string): string {
  return crypto
    .createHmac("sha256", sessionToken)
    .update("shipqueue-admin-csrf-v1", "utf8")
    .digest("hex");
}

export interface AuthenticatedAdminSession {
  id: string;
  csrfToken: string;
  csrfTokenHash: string;
  expiresAt: Date;
}

export async function createAdminSession(
  db: ShipQueueDb,
  now: Date = new Date()
): Promise<{
  id: string;
  sessionToken: string;
  csrfToken: string;
  expiresAt: Date;
}> {
  const sessionToken = crypto.randomBytes(32).toString("hex");
  const csrfToken = deriveCsrfToken(sessionToken);
  const tokenHash = sha256Hex(sessionToken);
  const csrfTokenHash = sha256Hex(csrfToken);
  const expiresAt = new Date(now.getTime() + ADMIN_SESSION_TTL_SEC * 1000);

  const [row] = await db
    .insert(adminSessions)
    .values({
      tokenHash,
      csrfTokenHash,
      expiresAt,
      lastSeenAt: now
    })
    .returning({ id: adminSessions.id });

  if (!row) {
    throw new Error("Failed to persist admin session");
  }

  return {
    id: row.id,
    sessionToken,
    csrfToken,
    expiresAt
  };
}

export async function authenticateAdminSessionToken(
  db: ShipQueueDb,
  sessionToken: string | undefined | null,
  now: Date = new Date()
): Promise<AuthenticatedAdminSession | null> {
  const cleaned = sessionToken?.trim();
  if (!cleaned || cleaned.length < 32) return null;

  const tokenHash = sha256Hex(cleaned);
  const [row] = await db
    .select({
      id: adminSessions.id,
      csrfTokenHash: adminSessions.csrfTokenHash,
      expiresAt: adminSessions.expiresAt,
      lastSeenAt: adminSessions.lastSeenAt
    })
    .from(adminSessions)
    .where(
      and(
        eq(adminSessions.tokenHash, tokenHash),
        isNull(adminSessions.revokedAt),
        gt(adminSessions.expiresAt, now)
      )
    )
    .limit(1);

  if (!row) return null;

  const csrfToken = deriveCsrfToken(cleaned);
  if (!timingSafeEqualHex(sha256Hex(csrfToken), row.csrfTokenHash)) {
    return null;
  }

  if (!row.lastSeenAt || now.getTime() - row.lastSeenAt.getTime() >= LAST_SEEN_THROTTLE_MS) {
    await db
      .update(adminSessions)
      .set({ lastSeenAt: now })
      .where(eq(adminSessions.id, row.id))
      .catch(() => undefined);
  }

  return {
    id: row.id,
    csrfToken,
    csrfTokenHash: row.csrfTokenHash,
    expiresAt: row.expiresAt
  };
}

export async function authenticateAdminRequest(
  db: ShipQueueDb,
  request: Request,
  now: Date = new Date()
): Promise<AuthenticatedAdminSession | null> {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const token = cookies.get(ADMIN_SESSION_COOKIE);
  return authenticateAdminSessionToken(db, token, now);
}

export function verifyAdminCsrf(session: AuthenticatedAdminSession, request: Request): boolean {
  const headerToken = request.headers.get("x-csrf-token")?.trim();
  if (!headerToken) return false;
  return timingSafeEqualHex(sha256Hex(headerToken), session.csrfTokenHash);
}

export async function revokeAdminSession(
  db: ShipQueueDb,
  sessionId: string,
  now: Date = new Date()
): Promise<void> {
  await db
    .update(adminSessions)
    .set({ revokedAt: now })
    .where(eq(adminSessions.id, sessionId));
}

export function adminJsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  const headers: Record<string, string> = {
    "X-Robots-Tag": "noindex, nofollow",
    "Cache-Control": "private, no-store",
    ...(extraHeaders ?? {})
  };
  return Response.json(body, { status, headers });
}

export async function requireAdminAuth(
  db: ShipQueueDb,
  request: Request,
  options?: { requireCsrf?: boolean }
): Promise<
  | { ok: true; session: AuthenticatedAdminSession }
  | { ok: false; response: Response }
> {
  const session = await authenticateAdminRequest(db, request);
  if (!session) {
    return {
      ok: false,
      response: adminJsonResponse(401, {
        code: "UNAUTHORIZED",
        error: "Admin authentication required"
      })
    };
  }

  if (options?.requireCsrf && !verifyAdminCsrf(session, request)) {
    return {
      ok: false,
      response: adminJsonResponse(403, {
        code: "INVALID_CSRF",
        error: "Missing or invalid X-CSRF-Token header"
      })
    };
  }

  return { ok: true, session };
}
