import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { systemState, type projects, type ShipQueueDb } from "@shipqueue/db";
import {
  authenticateAdminRequest,
  extractClientIp,
  parseCookieHeader
} from "./admin-auth";
import { registerWebRedactedSecrets, sha256Hex } from "./auth";

export const SYSTEM_STATE_PORTAL_COOKIE_SECRET_KEY = "portal_cookie_secret";
export const SYSTEM_STATE_PORTAL_IDENTITY_SECRET_KEY = "portal_identity_secret";

export const PORTAL_TEAM_COOKIE_TTL_SEC = 2 * 60 * 60; // 2 hours (for /bridge sq_ticket)
export const PORTAL_TEAM_CODE_COOKIE_TTL_SEC = 30 * 24 * 60 * 60; // 30 days (for team-login)
export const PORTAL_TEAM_UID_COOKIE_TTL_SEC = 180 * 24 * 60 * 60; // 180 days (stable browser actor_uid)
export const PORTAL_PUBLIC_COOKIE_TTL_SEC = 180 * 24 * 60 * 60; // 180 days
export const PORTAL_CSRF_HEADER = "x-requested-with";
export const PORTAL_CSRF_HEADER_VALUE = "ShipQueuePortal";

type DbOrTx = Pick<ShipQueueDb, "select" | "insert" | "update" | "delete" | "execute">;

export type PortalSessionCookieMode = "team_bridge" | "team_code" | "public";
export type PortalCookieMode = PortalSessionCookieMode | "team_uid";

export interface PortalCookiePayload {
  slug: string;
  actor_uid: string;
  role_label: string | null;
  mode: PortalCookieMode;
  code_fp?: string;
  exp: number;
}

export type PortalSessionCookiePayload = Omit<PortalCookiePayload, "mode"> & {
  mode: PortalSessionCookieMode;
};

export interface ResolvedPortalViewer {
  voterHash: string;
  actorUid: string;
  roleLabel: string | null;
  mode: PortalSessionCookieMode;
  isAdmin: boolean;
  setCookieHeader?: string;
}

async function getOrCreateSystemSecret(
  dbOrTx: DbOrTx,
  envName: string,
  stateKey: string
): Promise<string> {
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv && fromEnv.length >= 16) {
    registerWebRedactedSecrets([fromEnv]);
    return fromEnv;
  }

  const [existing] = await dbOrTx
    .select({ valueJson: systemState.valueJson })
    .from(systemState)
    .where(eq(systemState.key, stateKey))
    .limit(1);

  const existingSecret =
    existing?.valueJson && typeof existing.valueJson.secret === "string"
      ? existing.valueJson.secret
      : null;
  if (existingSecret && existingSecret.length >= 16) {
    registerWebRedactedSecrets([existingSecret]);
    return existingSecret;
  }

  const generated = crypto.randomBytes(32).toString("hex");
  await dbOrTx
    .insert(systemState)
    .values({
      key: stateKey,
      valueJson: { secret: generated, created_at: new Date().toISOString() },
      updatedAt: new Date()
    })
    .onConflictDoNothing({ target: systemState.key });

  const [reloaded] = await dbOrTx
    .select({ valueJson: systemState.valueJson })
    .from(systemState)
    .where(eq(systemState.key, stateKey))
    .limit(1);

  const finalSecret =
    reloaded?.valueJson && typeof reloaded.valueJson.secret === "string"
      ? reloaded.valueJson.secret
      : generated;
  registerWebRedactedSecrets([finalSecret]);
  return finalSecret;
}

export async function getPortalCookieSecret(dbOrTx: DbOrTx): Promise<string> {
  return getOrCreateSystemSecret(
    dbOrTx,
    "SHIPQUEUE_PORTAL_COOKIE_SECRET",
    SYSTEM_STATE_PORTAL_COOKIE_SECRET_KEY
  );
}

export async function getPortalIdentitySecret(dbOrTx: DbOrTx): Promise<string> {
  return getOrCreateSystemSecret(
    dbOrTx,
    "SHIPQUEUE_PORTAL_IDENTITY_SECRET",
    SYSTEM_STATE_PORTAL_IDENTITY_SECRET_KEY
  );
}

/**
 * Stable per-project voter hash derived from portal_identity_secret (NOT bridge_secret),
 * so rotating a project's bridge_secret preserves authors' access to their bugs, votes, and subscriptions.
 */
export function computePortalVoterHash(
  identitySecret: string,
  slug: string,
  actorUid: string
): string {
  return crypto
    .createHmac("sha256", identitySecret)
    .update(`${slug}:uid:${actorUid}`, "utf8")
    .digest("hex");
}

export function computePortalIpHash(identitySecret: string, request: Request): string {
  const ip = extractClientIp(request);
  return crypto
    .createHmac("sha256", identitySecret)
    .update(`ip:${ip}`, "utf8")
    .digest("hex");
}

export function getPortalTeamCookieName(slug: string): string {
  return `sq_team_${slug}`;
}

export function getPortalTeamUidCookieName(slug: string): string {
  return `sq_team_uid_${slug}`;
}

export function getPortalPublicCookieName(slug: string): string {
  return `sq_pub_${slug}`;
}

export function shouldUsePortalSecureCookie(request?: Request): boolean {
  const override = process.env.SHIPQUEUE_COOKIE_SECURE?.trim().toLowerCase();
  if (override === "false") return false;
  if (override === "true") return true;
  if (request) {
    const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (proto === "https") return true;
  }
  return true;
}

export function computeTeamCodeFingerprint(portalTeamCodeHash: string): string {
  return sha256Hex(portalTeamCodeHash).slice(0, 16);
}

export function signPortalCookiePayload(
  payload: PortalCookiePayload,
  cookieSecret: string
): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", cookieSecret)
    .update(encoded, "utf8")
    .digest("base64url");
  return `${encoded}.${sig}`;
}

function verifySignedPortalCookieObject(
  token: string | undefined,
  cookieSecret: string,
  expectedSlug: string,
  nowSec: number
): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [encoded, providedSig] = parts;

  const expectedSig = crypto
    .createHmac("sha256", cookieSecret)
    .update(encoded, "utf8")
    .digest("base64url");

  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.slug !== expectedSlug ||
    typeof obj.actor_uid !== "string" ||
    obj.actor_uid.trim().length === 0 ||
    typeof obj.exp !== "number" ||
    !Number.isFinite(obj.exp) ||
    obj.exp <= nowSec
  ) {
    return null;
  }
  return obj;
}

export function signPortalTeamUidCookie(
  input: { slug: string; actor_uid: string; exp: number },
  cookieSecret: string
): string {
  return signPortalCookiePayload(
    {
      slug: input.slug,
      actor_uid: input.actor_uid,
      role_label: null,
      mode: "team_uid",
      exp: input.exp
    },
    cookieSecret
  );
}

export function verifyPortalTeamUidCookie(
  token: string | undefined,
  cookieSecret: string,
  expectedSlug: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): { slug: string; actor_uid: string; mode: "team_uid"; exp: number } | null {
  const obj = verifySignedPortalCookieObject(token, cookieSecret, expectedSlug, nowSec);
  if (!obj || obj.mode !== "team_uid") {
    return null;
  }
  return {
    slug: expectedSlug,
    actor_uid: obj.actor_uid as string,
    mode: "team_uid",
    exp: obj.exp as number
  };
}

export function verifyPortalCookieToken(
  token: string | undefined,
  cookieSecret: string,
  expectedSlug: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): PortalSessionCookiePayload | null {
  const obj = verifySignedPortalCookieObject(token, cookieSecret, expectedSlug, nowSec);
  if (!obj) return null;

  const mode = obj.mode;
  if (mode !== "team_bridge" && mode !== "team_code" && mode !== "public") {
    return null;
  }

  const codeFp =
    typeof obj.code_fp === "string" && obj.code_fp.trim().length > 0
      ? obj.code_fp.trim()
      : undefined;

  return {
    slug: expectedSlug,
    actor_uid: obj.actor_uid as string,
    role_label:
      typeof obj.role_label === "string" && obj.role_label.trim() ? obj.role_label.trim() : null,
    mode,
    ...(codeFp ? { code_fp: codeFp } : {}),
    exp: obj.exp as number
  };
}

export function buildPortalSetCookieHeader(
  cookieName: string,
  cookieValue: string,
  maxAgeSec: number,
  secure: boolean
): string {
  const parts = [
    `${cookieName}=${cookieValue}`,
    "HttpOnly",
    ...(secure ? ["Secure"] : []),
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
  ];
  return parts.join("; ");
}

export function buildPortalClearCookieHeader(cookieName: string, secure: boolean): string {
  const parts = [
    `${cookieName}=`,
    "HttpOnly",
    ...(secure ? ["Secure"] : []),
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0"
  ];
  return parts.join("; ");
}

export function verifyPortalMutationHeaders(
  request: Request
): { ok: true } | { ok: false; status: 403; code: string; error: string } {
  const xrw = request.headers.get(PORTAL_CSRF_HEADER)?.trim();
  if (xrw !== PORTAL_CSRF_HEADER_VALUE) {
    return {
      ok: false,
      status: 403,
      code: "MISSING_PORTAL_HEADER",
      error: `Missing or invalid ${PORTAL_CSRF_HEADER} header`
    };
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return {
        ok: false,
        status: 403,
        code: "INVALID_ORIGIN",
        error: "Malformed Origin header"
      };
    }

    const allowedHosts = new Set<string>();
    try {
      allowedHosts.add(new URL(request.url).host.toLowerCase());
    } catch {
      // Ignore malformed request URL; fall back to Host / X-Forwarded-Host
    }
    const hostHdr = request.headers.get("host")?.trim().toLowerCase();
    if (hostHdr) allowedHosts.add(hostHdr);
    const fwdHost = request.headers
      .get("x-forwarded-host")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    if (fwdHost) allowedHosts.add(fwdHost);

    if (allowedHosts.size > 0 && !allowedHosts.has(originHost)) {
      return {
        ok: false,
        status: 403,
        code: "ORIGIN_MISMATCH",
        error: "Cross-origin portal mutation is not allowed"
      };
    }
  }

  return { ok: true };
}

export function portalJsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string> | Headers | Array<[string, string]>
): Response {
  const headers = new Headers();
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  if (extraHeaders instanceof Headers) {
    extraHeaders.forEach((value, key) => {
      if (key.toLowerCase() === "set-cookie") {
        headers.append(key, value);
      } else {
        headers.set(key, value);
      }
    });
  } else if (Array.isArray(extraHeaders)) {
    for (const [key, value] of extraHeaders) {
      if (key.toLowerCase() === "set-cookie") {
        headers.append(key, value);
      } else {
        headers.set(key, value);
      }
    }
  } else if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return Response.json(body, { status, headers });
}

export async function resolvePortalViewer(
  db: ShipQueueDb,
  request: Request,
  project: typeof projects.$inferSelect,
  options?: {
    mintPublicCookieIfMissing?: boolean;
    allowAdminBypassTeamGate?: boolean;
  }
): Promise<
  | { ok: true; viewer: ResolvedPortalViewer | null }
  | { ok: false; status: 401 | 404; code: string; error: string }
> {
  if (project.portalAccessMode === "disabled") {
    return {
      ok: false,
      status: 404,
      code: "PORTAL_DISABLED",
      error: "Portal is disabled for this project"
    };
  }

  const [cookieSecret, identitySecret, adminSession] = await Promise.all([
    getPortalCookieSecret(db),
    getPortalIdentitySecret(db),
    authenticateAdminRequest(db, request)
  ]);
  const isAdmin = adminSession !== null;
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const nowSec = Math.floor(Date.now() / 1000);

  if (project.portalAccessMode === "team_bridge") {
    const teamCookie = cookies.get(getPortalTeamCookieName(project.slug));
    const parsed = verifyPortalCookieToken(teamCookie, cookieSecret, project.slug, nowSec);
    const isValidTeamSession =
      parsed !== null &&
      (parsed.mode === "team_bridge" ||
        (parsed.mode === "team_code" &&
          Boolean(
            project.portalTeamCodeHash &&
              parsed.code_fp &&
              parsed.code_fp === computeTeamCodeFingerprint(project.portalTeamCodeHash)
          )));
    if (parsed && isValidTeamSession) {
      return {
        ok: true,
        viewer: {
          voterHash: computePortalVoterHash(identitySecret, project.slug, parsed.actor_uid),
          actorUid: parsed.actor_uid,
          roleLabel: parsed.role_label,
          mode: parsed.mode,
          isAdmin
        }
      };
    }

    if (options?.allowAdminBypassTeamGate && isAdmin) {
      const ownerActorUid = "admin:owner";
      return {
        ok: true,
        viewer: {
          voterHash: computePortalVoterHash(identitySecret, project.slug, ownerActorUid),
          actorUid: ownerActorUid,
          roleLabel: "Owner",
          mode: "team_bridge",
          isAdmin: true
        }
      };
    }

    return {
      ok: false,
      status: 401,
      code: "PORTAL_UNAUTHORIZED",
      error: "Authentication required for this team portal"
    };
  }

  // Public portal
  const pubCookieName = getPortalPublicCookieName(project.slug);
  const pubCookie = cookies.get(pubCookieName);
  const parsed = verifyPortalCookieToken(pubCookie, cookieSecret, project.slug, nowSec);
  if (parsed && parsed.mode === "public") {
    return {
      ok: true,
      viewer: {
        voterHash: computePortalVoterHash(identitySecret, project.slug, parsed.actor_uid),
        actorUid: parsed.actor_uid,
        roleLabel: parsed.role_label,
        mode: "public",
        isAdmin
      }
    };
  }

  if (!options?.mintPublicCookieIfMissing) {
    return { ok: true, viewer: null };
  }

  const anonUid = `anon_${crypto.randomBytes(16).toString("hex")}`;
  const payload: PortalCookiePayload = {
    slug: project.slug,
    actor_uid: anonUid,
    role_label: null,
    mode: "public",
    exp: nowSec + PORTAL_PUBLIC_COOKIE_TTL_SEC
  };
  const signed = signPortalCookiePayload(payload, cookieSecret);
  const setCookieHeader = buildPortalSetCookieHeader(
    pubCookieName,
    signed,
    PORTAL_PUBLIC_COOKIE_TTL_SEC,
    shouldUsePortalSecureCookie(request)
  );

  return {
    ok: true,
    viewer: {
      voterHash: computePortalVoterHash(identitySecret, project.slug, anonUid),
      actorUid: anonUid,
      roleLabel: null,
      mode: "public",
      isAdmin,
      setCookieHeader
    }
  };
}

export function hashSubscriptionLinkToken(rawToken: string): string {
  return sha256Hex(`sub_link:${rawToken}`);
}
