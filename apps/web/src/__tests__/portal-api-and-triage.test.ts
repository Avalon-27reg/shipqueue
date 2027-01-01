import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  countClosedPhases,
  hashTicketJti,
  parseOpenPhases,
  signPortalBridgeTicket,
  type PremergeVerdict
} from "@shipqueue/contracts";
import {
  adminSessions,
  createDbClient,
  getTestDatabaseUrl,
  packages,
  portalAttachments,
  portalConsumedTickets,
  portalItems,
  portalNotifications,
  portalRateBuckets,
  portalSubscriptions,
  portalVotes,
  projectPortalSecrets,
  projects,
  runners,
  runs,
  systemState
} from "@shipqueue/db";
import { POST as adminLoginPost } from "../app/api/admin/auth/login/route";
import { GET as adminOverviewGet } from "../app/api/admin/overview/route";
import { POST as adminProjectsPost } from "../app/api/admin/projects/route";
import {
  GET as adminProjectPortalGet,
  PATCH as adminProjectPortalPatch
} from "../app/api/admin/projects/[id]/portal/route";
import { POST as adminPackageCancelPost } from "../app/api/admin/packages/[id]/cancel/route";
import { POST as adminPackageManualStatusPost } from "../app/api/admin/packages/[id]/manual-status/route";
import { PATCH as adminPackagePublicCardPatch } from "../app/api/admin/packages/[id]/public-card/route";
import { POST as adminPackagesMovePost } from "../app/api/admin/packages/move/route";
import { GET as adminPortalItemsGet } from "../app/api/admin/portal/items/route";
import { POST as adminPortalItemDecidePost } from "../app/api/admin/portal/items/[id]/decide/route";
import { POST as adminPortalNotificationRetryPost } from "../app/api/admin/portal/notifications/[id]/retry/route";
import { POST as cliPackagesCancelPost } from "../app/api/cli/packages/cancel/route";
import { POST as cliPackagesImportPost } from "../app/api/cli/packages/import/route";
import { POST as cliPortalMintTicketPost } from "../app/api/cli/portal/mint-ticket/route";
import { POST as cliDecidePost } from "../app/api/cli/runs/decide/route";
import { GET as portalBridgeGet } from "../app/api/portal/[slug]/bridge/route";
import { POST as portalTeamLoginPost } from "../app/api/portal/[slug]/team-login/route";
import { POST as portalLogoutPost } from "../app/api/portal/[slug]/logout/route";
import { GET as portalRoadmapGet } from "../app/api/portal/[slug]/roadmap/route";
import {
  GET as portalItemsGet,
  POST as portalItemsPost
} from "../app/api/portal/[slug]/items/route";
import { POST as portalItemVotePost } from "../app/api/portal/[slug]/items/[id]/vote/route";
import { POST as portalSubLinkTokenPost } from "../app/api/portal/[slug]/subscriptions/link-token/route";
import { GET as portalAttachmentGet } from "../app/api/portal/[slug]/attachments/[id]/route";
import { POST as runnerClaimPost } from "../app/api/runner/claim/route";
import { POST as runnerTransitionPost } from "../app/api/runner/transition/route";
import { POST as runnerShipCompletePost } from "../app/api/runner/ship-complete/route";
import { POST as runnerSelfUpdateReportPost } from "../app/api/runner/self-update/report/route";
import { POST as runnerPortalSubLinkPost } from "../app/api/runner/portal/subscriptions/link/route";
import { POST as runnerPortalSubUnlinkPost } from "../app/api/runner/portal/subscriptions/unlink/route";
import { POST as runnerPortalNotifClaimPost } from "../app/api/runner/portal/notifications/claim/route";
import { POST as runnerPortalNotifReportPost } from "../app/api/runner/portal/notifications/[id]/report/route";
import { hashAdminPassword, resetAdminLoginRateLimiter } from "../lib/admin-auth";
import { getPortalCookieSecret, verifyPortalCookieToken } from "../lib/portal-auth";
import { getTeamLoginInProcessMutexCount } from "../lib/portal-service";

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `portal-test-cli-${crypto.randomBytes(8).toString("hex")}`;
const RUNNER_TOKEN = `portal-test-runner-${crypto.randomBytes(8).toString("hex")}`;
const ADMIN_PASSWORD = `portal-owner-${crypto.randomBytes(6).toString("hex")}`;

const GREEN_VERDICT: PremergeVerdict = {
  regression: { status: "pass", evidence: "all tests passed" },
  side_effects: { status: "pass", evidence: "clean" },
  think_ahead: { status: "pass", evidence: "clean" },
  compatibility: { status: "pass", evidence: "clean" },
  floor_guard: { status: "pass", exit_code: 0 }
};

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr: string, payload: Buffer): Buffer {
  const type = Buffer.from(typeStr, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([type, payload])), 0);
  return Buffer.concat([lenBuf, type, payload, crcBuf]);
}

// Valid 1x1 PNG with exact CRC-32 checksums on every chunk
const TINY_VALID_PNG = (() => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const idat = Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01]);
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0))
  ]);
})();

function makePngWithExifChunk(): Buffer {
  // Insert an eXIf chunk containing fake GPS marker right before IEND
  const iendOffset = TINY_VALID_PNG.length - 12;
  const beforeIend = TINY_VALID_PNG.subarray(0, iendOffset);
  const iend = TINY_VALID_PNG.subarray(iendOffset);
  const payload = Buffer.from("Exif\0\0GPS_LAT_55_7558", "utf8");
  return Buffer.concat([beforeIend, makePngChunk("eXIf", payload), iend]);
}

function makeWebpWithVp8xExifXmp(): Buffer {
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload[0] = 0x08 | 0x04; // EXIF + XMP flags
  vp8xPayload[4] = 1; // width - 1
  vp8xPayload[7] = 1; // height - 1
  const vp8lPayload = Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x10]); // odd length 5
  const exifPayload = Buffer.from("GPS_SECRET_DATA", "utf8"); // odd length 15
  const xmpPayload = Buffer.from("<x:xmpmeta>meta</x:xmpmeta>", "utf8");

  const chunk = (fourcc: string, data: Buffer) => {
    const hdr = Buffer.alloc(8);
    hdr.write(fourcc, 0, 4, "ascii");
    hdr.writeUInt32LE(data.length, 4);
    const pad = data.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
    return Buffer.concat([hdr, data, pad]);
  };

  const body = Buffer.concat([
    Buffer.from("WEBP", "ascii"),
    chunk("VP8X", vp8xPayload),
    chunk("VP8L", vp8lPayload),
    chunk("EXIF", exifPayload),
    chunk("XMP ", xmpPayload)
  ]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function makeReq(
  method: string,
  urlPath: string,
  options?: {
    body?: unknown;
    formData?: FormData;
    token?: string;
    cookie?: string;
    csrf?: string;
    origin?: string;
    portalHeader?: boolean;
    ip?: string;
    headers?: Record<string, string>;
  }
): Request {
  const headers: Record<string, string> = { ...(options?.headers ?? {}) };
  if (options?.token) headers.authorization = `Bearer ${options.token}`;
  if (options?.cookie) headers.cookie = options.cookie;
  if (options?.csrf) headers["x-csrf-token"] = options.csrf;
  if (options?.origin !== undefined) headers.origin = options.origin;
  if (options?.portalHeader) headers["x-requested-with"] = "ShipQueuePortal";
  if (options?.ip) headers["x-forwarded-for"] = options.ip;

  if (options?.formData) {
    return new Request(`http://127.0.0.1:3200${urlPath}`, {
      method,
      headers,
      body: options.formData
    });
  }

  if (options?.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
  });
}

function extractCookieValue(res: Response, name: string): { cookiePair: string; rawHeader: string } {
  const rawHeader = res.headers.get("set-cookie") ?? "";
  const re = new RegExp(`${name}=([^;]+)`);
  const m = re.exec(rawHeader);
  if (!m?.[1]) {
    throw new Error(`Expected Set-Cookie for ${name}, got: ${rawHeader}`);
  }
  return { cookiePair: `${name}=${m[1]}`, rawHeader };
}

describe("Wave 2 Phase 2: Portal API, Persistent Limits, 1GB Budget, Triage & Self-Update", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  let runnerId = "";
  let adminCookie = "";
  let adminCsrf = "";

  const prevEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    SHIPQUEUE_CLI_TOKEN: process.env.SHIPQUEUE_CLI_TOKEN,
    SHIPQUEUE_ADMIN_PASSWORD_HASH: process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH,
    SHIPQUEUE_COOKIE_SECURE: process.env.SHIPQUEUE_COOKIE_SECURE,
    SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES: process.env.SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES,
    SHIPQUEUE_PORTAL_QUOTA_PROJECT_BYTES: process.env.SHIPQUEUE_PORTAL_QUOTA_PROJECT_BYTES
  };

  async function loginAdmin() {
    resetAdminLoginRateLimiter();
    const res = await adminLoginPost(
      makeReq("POST", "/api/admin/auth/login", { body: { password: ADMIN_PASSWORD } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { csrf_token: string };
    const { cookiePair } = extractCookieValue(res, "shipqueue_admin_session");
    adminCookie = cookiePair;
    adminCsrf = data.csrf_token;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = hashAdminPassword(ADMIN_PASSWORD);
    delete process.env.SHIPQUEUE_COOKIE_SECURE;

    const [runner] = await db
      .insert(runners)
      .values({
        name: `portal-test-runner-${Date.now()}`,
        tokenHash: sha256(RUNNER_TOKEN)
      })
      .returning();
    runnerId = runner!.id;
    await loginAdmin();
  });

  beforeEach(async () => {
    delete process.env.SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES;
    delete process.env.SHIPQUEUE_PORTAL_QUOTA_PROJECT_BYTES;
    await db.delete(portalRateBuckets);
    await db.delete(portalConsumedTickets);
  });

  afterAll(async () => {
    for (const projectId of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, projectId));
    }
    if (runnerId) {
      await db.delete(runners).where(eq(runners.id, runnerId));
    }
    await db.delete(adminSessions);
    await db.delete(portalSubscriptions);
    await db.delete(portalRateBuckets);
    await db.delete(portalConsumedTickets);
    await db.delete(systemState).where(eq(systemState.key, "pending_self_update"));
    await db.delete(systemState).where(eq(systemState.key, "draining"));

    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    await pool.end();
  });

  async function createProjectViaAdmin(input: {
    slug: string;
    name: string;
    queue_mode?: "runner" | "manual";
    portal_access_mode?: "disabled" | "public" | "team_bridge";
    portal_auto_publish_cards?: boolean;
    portal_tagline?: string;
  }) {
    const res = await adminProjectsPost(
      makeReq("POST", "/api/admin/projects", {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: input
      })
    );
    expect(res.status).toBe(201);
    const data = (await res.json()) as { project: { id: string; slug: string; name: string } };
    createdProjectIds.push(data.project.id);
    return data.project;
  }

  it("Scenario 1: bridge 303 cookie exchange, EXIF stripping, bridge_secret rotation preserves author identity, attachment ACL, replay protection", async () => {
    const slug = `acme-crm-${Date.now()}`;
    const project = await createProjectViaAdmin({
      slug,
      name: "Acme CRM",
      portal_access_mode: "team_bridge",
      portal_tagline: "Internal CRM feedback"
    });

    // Enable/rotate bridge_secret via PATCH /api/admin/projects/[id]/portal
    const patchRes = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${project.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { portal_access_mode: "team_bridge", rotate_bridge_secret: true }
      }),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(patchRes.status).toBe(200);
    const patchData = (await patchRes.json()) as { bridge_secret: string };
    expect(patchData.bridge_secret).toMatch(/^[a-f0-9]{64}$/);

    // Subsequent GET must NOT expose bridge_secret
    const getCfgRes = await adminProjectPortalGet(
      makeReq("GET", `/api/admin/projects/${project.id}/portal`, { cookie: adminCookie }),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(getCfgRes.status).toBe(200);
    const getCfgText = await getCfgRes.text();
    expect(getCfgText).not.toContain(patchData.bridge_secret);

    // Mint ticket via CLI endpoint
    const mintRes = await cliPortalMintTicketPost(
      makeReq("POST", "/api/cli/portal/mint-ticket", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          actor_uid: "usr_alice_1",
          role_label: "Sales Manager",
          ttl_sec: 180
        }
      })
    );
    expect(mintRes.status).toBe(200);
    const { ticket } = (await mintRes.json()) as { ticket: string };

    // Exchange ticket via GET /api/portal/[slug]/bridge
    const bridgeRes = await portalBridgeGet(
      makeReq(
        "GET",
        `/api/portal/${slug}/bridge?sq_ticket=${encodeURIComponent(ticket)}&from=/deals&v=v12`
      ),
      { params: Promise.resolve({ slug }) }
    );
    expect(bridgeRes.status).toBe(303);
    const location = bridgeRes.headers.get("location") ?? "";
    expect(location).toBe(`/p/${slug}?from=%2Fdeals&v=v12`);
    expect(location).not.toContain("sq_ticket");

    const { cookiePair: aliceCookie, rawHeader: setCookieHeader } = extractCookieValue(
      bridgeRes,
      `sq_team_${slug}`
    );
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("Secure");
    expect(setCookieHeader).toContain("SameSite=Lax");
    expect(setCookieHeader).toContain("Path=/");
    expect(setCookieHeader).toContain("Max-Age=7200");

    // Replay same ticket -> 401 TICKET_REPLAYED
    const replayRes = await portalBridgeGet(
      makeReq("GET", `/api/portal/${slug}/bridge?sq_ticket=${encodeURIComponent(ticket)}`),
      { params: Promise.resolve({ slug }) }
    );
    expect(replayRes.status).toBe(401);
    const replayBody = (await replayRes.json()) as { code: string };
    expect(replayBody.code).toBe("TICKET_REPLAYED");

    // Submit bug with severity=blocker and PNG containing EXIF GPS chunk
    const pngWithExif = makePngWithExifChunk();
    const form = new FormData();
    form.set("kind", "bug");
    form.set("title", "Cannot save deal amount");
    form.set("body", "Save button freezes after editing currency.");
    form.set("severity", "blocker");
    form.set("source_screen", "/deals");
    form.set("source_version", "v12");
    form.append("files", new Blob([new Uint8Array(pngWithExif)], { type: "image/png" }), "shot.png");

    const submitRes = await portalItemsPost(
      makeReq("POST", `/api/portal/${slug}/items`, {
        cookie: aliceCookie,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "203.0.113.10",
        formData: form
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(submitRes.status).toBe(201);
    const submitData = (await submitRes.json()) as {
      item: {
        id: string;
        public_number: number;
        visibility: string;
        severity: string;
        attachments: Array<{ id: string }>;
      };
    };
    expect(submitData.item.public_number).toBe(1);
    expect(submitData.item.visibility).toBe("owner_only");
    expect(submitData.item.severity).toBe("blocker");
    expect(submitData.item.attachments).toHaveLength(1);
    const attachmentId = submitData.item.attachments[0]!.id;

    // Verify EXIF was stripped in DB
    const [storedAtt] = await db
      .select()
      .from(portalAttachments)
      .where(eq(portalAttachments.id, attachmentId));
    expect(storedAtt).toBeDefined();
    expect(storedAtt!.contentBytes.toString("latin1")).not.toContain("GPS_LAT");
    expect(storedAtt!.contentBytes.toString("latin1")).not.toContain("eXIf");

    // Verify immediate owner_telegram notification was created
    const notifs = await db
      .select()
      .from(portalNotifications)
      .where(eq(portalNotifications.itemId, submitData.item.id));
    expect(notifs.some((n) => n.targetKind === "owner_telegram")).toBe(true);

    // Rotate bridge_secret -> Alice signs in with new ticket signed by NEW bridge_secret
    const rotateRes = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${project.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { rotate_bridge_secret: true }
      }),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(rotateRes.status).toBe(200);
    const { bridge_secret: newSecret } = (await rotateRes.json()) as { bridge_secret: string };
    expect(newSecret).not.toBe(patchData.bridge_secret);

    const aliceTicket2 = signPortalBridgeTicket(
      {
        slug,
        actor_uid: "usr_alice_1",
        role_label: "Sales Manager",
        exp: Math.floor(Date.now() / 1000) + 120,
        jti: `jti-alice-rot-${crypto.randomBytes(6).toString("hex")}`
      },
      newSecret
    );
    const bridgeRes2 = await portalBridgeGet(
      makeReq("GET", `/api/portal/${slug}/bridge?sq_ticket=${encodeURIComponent(aliceTicket2)}`),
      { params: Promise.resolve({ slug }) }
    );
    expect(bridgeRes2.status).toBe(303);
    const { cookiePair: aliceCookie2 } = extractCookieValue(bridgeRes2, `sq_team_${slug}`);

    // Alice still sees her bug after bridge_secret rotation and can access screenshot
    const mineRes = await portalItemsGet(
      makeReq("GET", `/api/portal/${slug}/items?tab=mine`, { cookie: aliceCookie2 }),
      { params: Promise.resolve({ slug }) }
    );
    expect(mineRes.status).toBe(200);
    const mineData = (await mineRes.json()) as { items: Array<{ id: string }> };
    expect(mineData.items.map((i) => i.id)).toContain(submitData.item.id);

    const aliceAttRes = await portalAttachmentGet(
      makeReq("GET", `/api/portal/${slug}/attachments/${attachmentId}`, { cookie: aliceCookie2 }),
      { params: Promise.resolve({ slug, id: attachmentId }) }
    );
    expect(aliceAttRes.status).toBe(200);

    // Admin can also view screenshot
    const adminAttRes = await portalAttachmentGet(
      makeReq("GET", `/api/portal/${slug}/attachments/${attachmentId}`, { cookie: adminCookie }),
      { params: Promise.resolve({ slug, id: attachmentId }) }
    );
    expect(adminAttRes.status).toBe(200);

    // Another team member Bob gets 403 on Alice's screenshot
    const bobTicket = signPortalBridgeTicket(
      {
        slug,
        actor_uid: "usr_bob_2",
        role_label: "Support",
        exp: Math.floor(Date.now() / 1000) + 120,
        jti: `jti-bob-${crypto.randomBytes(6).toString("hex")}`
      },
      newSecret
    );
    const bobBridgeRes = await portalBridgeGet(
      makeReq("GET", `/api/portal/${slug}/bridge?sq_ticket=${encodeURIComponent(bobTicket)}`),
      { params: Promise.resolve({ slug }) }
    );
    const { cookiePair: bobCookie } = extractCookieValue(bobBridgeRes, `sq_team_${slug}`);

    const bobAttRes = await portalAttachmentGet(
      makeReq("GET", `/api/portal/${slug}/attachments/${attachmentId}`, { cookie: bobCookie }),
      { params: Promise.resolve({ slug, id: attachmentId }) }
    );
    expect([403, 404]).toContain(bobAttRes.status);

    // Host bridge ticket using `project` alias + `iat` + composite UUID `actor_uid` + Cyrillic `role_label` exchanges with 303 and single-use anti-replay
    const nowAliasSec = Math.floor(Date.now() / 1000);
    const aliasPayloadB64 = Buffer.from(
      JSON.stringify({
        project: slug,
        actor_uid: "aaaaaaaa-0000-4000-8000-000000000001:aaaaaaaa-0000-4000-8000-000000000002",
        role_label: "Директор",
        iat: nowAliasSec,
        exp: nowAliasSec + 60,
        jti: crypto.randomUUID()
      }),
      "utf8"
    ).toString("base64url");
    const aliasSigB64 = crypto
      .createHmac("sha256", newSecret)
      .update(aliasPayloadB64)
      .digest("base64url");
    const aliasSqTicket = `${aliasPayloadB64}.${aliasSigB64}`;

    const aliasBridgeRes = await portalBridgeGet(
      makeReq(
        "GET",
        `/api/portal/${slug}/bridge?from=%2Fdashboard&v=v110&sq_ticket=${encodeURIComponent(aliasSqTicket)}`
      ),
      { params: Promise.resolve({ slug }) }
    );
    expect(aliasBridgeRes.status).toBe(303);
    expect(aliasBridgeRes.headers.get("location")).toBe(`/p/${slug}?from=%2Fdashboard&v=v110`);
    const { cookiePair: aliasCookie } = extractCookieValue(aliasBridgeRes, `sq_team_${slug}`);

    const aliasItemsRes = await portalItemsGet(
      makeReq("GET", `/api/portal/${slug}/items`, { cookie: aliasCookie }),
      { params: Promise.resolve({ slug }) }
    );
    expect(aliasItemsRes.status).toBe(200);

    const aliasReplayRes = await portalBridgeGet(
      makeReq(
        "GET",
        `/api/portal/${slug}/bridge?from=%2Fdashboard&v=v110&sq_ticket=${encodeURIComponent(aliasSqTicket)}`
      ),
      { params: Promise.resolve({ slug }) }
    );
    expect(aliasReplayRes.status).toBe(401);
    const aliasReplayJson = (await aliasReplayRes.json()) as { code: string };
    expect(aliasReplayJson.code).toBe("TICKET_REPLAYED");
  });

  it("Scenario 2: unauthorized team_bridge returns 401 with zero leaks; public empty project returns 200; team-login and logout work", async () => {
    const teamSlug = `private-team-${Date.now()}`;
    const teamProj = await createProjectViaAdmin({
      slug: teamSlug,
      name: "Private Team App",
      portal_access_mode: "team_bridge"
    });
    await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${teamProj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { team_code: "secret-team-pass-42" }
      }),
      { params: Promise.resolve({ id: teamProj.id }) }
    );

    // Insert a published package to verify it does NOT leak on 401
    await db.insert(packages).values({
      projectId: teamProj.id,
      key: "secret-feature",
      title: "Secret Internal Package",
      planPath: "docs/secret.md",
      publishedPublicTitle: "CONFIDENTIAL_ROADMAP_CARD_TITLE",
      publishedAt: new Date(),
      status: "QUEUED"
    });

    const unauthRoadmap = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${teamSlug}/roadmap`),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(unauthRoadmap.status).toBe(401);
    const unauthText = await unauthRoadmap.text();
    expect(unauthText).not.toContain("CONFIDENTIAL_ROADMAP_CARD_TITLE");

    // Team login with team_code
    const loginRes = await portalTeamLoginPost(
      makeReq("POST", `/api/portal/${teamSlug}/team-login`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "203.0.113.20",
        body: { team_code: "secret-team-pass-42" }
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(loginRes.status).toBe(200);
    const { cookiePair: teamCookie } = extractCookieValue(loginRes, `sq_team_${teamSlug}`);

    const authRoadmap = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${teamSlug}/roadmap`, { cookie: teamCookie }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(authRoadmap.status).toBe(200);

    // Logout clears cookie
    const logoutRes = await portalLogoutPost(
      makeReq("POST", `/api/portal/${teamSlug}/logout`, {
        cookie: teamCookie,
        origin: "http://127.0.0.1:3200",
        portalHeader: true
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");

    // Public project with 0 cards and 0 items
    const pubSlug = `public-empty-${Date.now()}`;
    await createProjectViaAdmin({
      slug: pubSlug,
      name: "Open Product",
      portal_access_mode: "public"
    });

    const pubRoadmap = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${pubSlug}/roadmap`),
      { params: Promise.resolve({ slug: pubSlug }) }
    );
    expect(pubRoadmap.status).toBe(200);
    const pubData = (await pubRoadmap.json()) as {
      buckets: { now: unknown[]; next: unknown[]; done: unknown[]; paused: unknown[] };
      total_cards: number;
    };
    expect(pubData.total_cards).toBe(0);
    expect(pubData.buckets.now).toEqual([]);
    expect(pubData.buckets.next).toEqual([]);
    expect(pubData.buckets.done).toEqual([]);

    const pubItems = await portalItemsGet(
      makeReq("GET", `/api/portal/${pubSlug}/items?tab=ideas`),
      { params: Promise.resolve({ slug: pubSlug }) }
    );
    expect(pubItems.status).toBe(200);
    expect(((await pubItems.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it("Scenario 3: rejects .svg as 415, rejects raw phone as 400 PII_DETECTED, accepts masked text + stacktrace/timestamp + sanitized WebP", async () => {
    const slug = `media-guard-${Date.now()}`;
    await createProjectViaAdmin({
      slug,
      name: "Media Guard",
      portal_access_mode: "public"
    });

    // 1. .svg disguised as a.png -> 415 UNSUPPORTED_IMAGE_FORMAT
    const svgForm = new FormData();
    svgForm.set("kind", "bug");
    svgForm.set("title", "Visual glitch");
    svgForm.set("body", "Something broke on screen");
    svgForm.append(
      "files",
      new Blob([Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")], {
        type: "image/png"
      }),
      "a.png"
    );
    const svgRes = await portalItemsPost(
      makeReq("POST", `/api/portal/${slug}/items`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "203.0.113.31",
        formData: svgForm
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(svgRes.status).toBe(415);
    expect(((await svgRes.json()) as { code: string }).code).toBe("UNSUPPORTED_IMAGE_FORMAT");

    // 2. Raw phone -> 400 PII_DETECTED
    const piiForm = new FormData();
    piiForm.set("kind", "bug");
    piiForm.set("title", "Call me back");
    piiForm.set("body", "Client phone +7 (900) 000-00-00 failed to register");
    const piiRes = await portalItemsPost(
      makeReq("POST", `/api/portal/${slug}/items`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "203.0.113.32",
        formData: piiForm
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(piiRes.status).toBe(400);
    const piiData = (await piiRes.json()) as {
      code: string;
      kinds: string[];
      masked_body: string;
    };
    expect(piiData.code).toBe("PII_DETECTED");
    expect(piiData.kinds).toContain("phone");
    expect(piiData.masked_body).toContain("[ТЕЛЕФОН СКРЫТ]");

    // 3. Masked text + stacktrace + Unix timestamp + WebP with VP8X + EXIF + XMP
    const webpBuf = makeWebpWithVp8xExifXmp();
    const okForm = new FormData();
    okForm.set("kind", "bug");
    okForm.set("title", "Error at app.ts:1234:56");
    okForm.set(
      "body",
      `${piiData.masked_body} at app.ts:1234:56 ts=1766647641 <script>alert(1)</script>`
    );
    okForm.append("files", new Blob([new Uint8Array(webpBuf)], { type: "image/webp" }), "shot.webp");

    const okRes = await portalItemsPost(
      makeReq("POST", `/api/portal/${slug}/items`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "203.0.113.33",
        formData: okForm
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(okRes.status).toBe(201);
    const okData = (await okRes.json()) as { item: { attachments: Array<{ id: string }> } };
    const [att] = await db
      .select()
      .from(portalAttachments)
      .where(eq(portalAttachments.id, okData.item.attachments[0]!.id));
    expect(att).toBeDefined();
    const bytes = att!.contentBytes;
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
    expect(bytes.toString("latin1")).not.toContain("GPS_SECRET_DATA");
    expect(bytes.toString("latin1")).not.toContain("xmpmeta");
    // VP8X flags at offset 20 (12 header + 8 chunk header) must have EXIF (0x08) and XMP (0x04) cleared
    expect(bytes[20]! & (0x08 | 0x04)).toBe(0);

    // 4. Missing X-Requested-With -> 403
    const csrfRes = await portalItemsPost(
      makeReq("POST", `/api/portal/${slug}/items`, {
        origin: "http://127.0.0.1:3200",
        body: { kind: "idea", title: "No header", body: "Should be blocked" }
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(csrfRes.status).toBe(403);
  });

  it("Scenario 4: voting, decline validation & attachment deletion, chain duplicate merge flattening (#3->#1->#4), SHIPPED notifications & late duplicate #5->#4", async () => {
    const slug = `voting-merge-${Date.now()}`;
    const project = await createProjectViaAdmin({
      slug,
      name: "Voting Product",
      portal_access_mode: "public"
    });

    async function submitIdea(title: string, ip: string, withPng = false) {
      const form = new FormData();
      form.set("kind", "idea");
      form.set("title", title);
      form.set("body", `Detailed description for ${title}`);
      if (withPng) {
        form.append("files", new Blob([new Uint8Array(TINY_VALID_PNG)], { type: "image/png" }), "x.png");
      }
      const res = await portalItemsPost(
        makeReq("POST", `/api/portal/${slug}/items`, {
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip,
          formData: form
        }),
        { params: Promise.resolve({ slug }) }
      );
      expect(res.status).toBe(201);
      const { cookiePair } = extractCookieValue(res, `sq_pub_${slug}`);
      const data = (await res.json()) as { item: { id: string; public_number: number; votes_count: number } };
      return { item: data.item, cookie: cookiePair };
    }

    async function subscribeUser(cookie: string, chatId: string) {
      const tokRes = await portalSubLinkTokenPost(
        makeReq("POST", `/api/portal/${slug}/subscriptions/link-token`, {
          cookie,
          origin: "http://127.0.0.1:3200",
          portalHeader: true
        }),
        { params: Promise.resolve({ slug }) }
      );
      expect(tokRes.status).toBe(200);
      const { token } = (await tokRes.json()) as { token: string };

      const linkRes = await runnerPortalSubLinkPost(
        makeReq("POST", "/api/runner/portal/subscriptions/link", {
          token: RUNNER_TOKEN,
          body: { token, chat_id: chatId }
        })
      );
      expect(linkRes.status).toBe(200);

      // Reusing single-use token must fail
      const reuseRes = await runnerPortalSubLinkPost(
        makeReq("POST", "/api/runner/portal/subscriptions/link", {
          token: RUNNER_TOKEN,
          body: { token, chat_id: chatId }
        })
      );
      expect(reuseRes.status).toBe(404);
    }

    const i1 = await submitIdea("Idea One", "203.0.113.41");
    expect(i1.item.votes_count).toBe(1);
    await subscribeUser(i1.cookie, "chat_sub_1");

    const i2 = await submitIdea("Idea Two", "203.0.113.42", true);
    const i3 = await submitIdea("Idea Three", "203.0.113.43");
    await subscribeUser(i3.cookie, "chat_sub_3");
    const i4 = await submitIdea("Idea Four", "203.0.113.44");
    await subscribeUser(i4.cookie, "chat_sub_4");

    // Approve #1 and #4 public
    for (const id of [i1.item.id, i4.item.id]) {
      const res = await adminPortalItemDecidePost(
        makeReq("POST", `/api/admin/portal/items/${id}/decide`, {
          cookie: adminCookie,
          csrf: adminCsrf,
          body: { action: "approve_public" }
        }),
        { params: Promise.resolve({ id }) }
      );
      expect(res.status).toBe(200);
    }

    // 2 colleagues vote on #1 -> votes_count = 3
    const v1Res = await portalItemVotePost(
      makeReq("POST", `/api/portal/${slug}/items/${i1.item.id}/vote`, {
        cookie: i3.cookie,
        origin: "http://127.0.0.1:3200",
        portalHeader: true
      }),
      { params: Promise.resolve({ slug, id: i1.item.id }) }
    );
    expect(v1Res.status).toBe(200);
    expect(((await v1Res.json()) as { votes_count: number }).votes_count).toBe(2);

    const v2Res = await portalItemVotePost(
      makeReq("POST", `/api/portal/${slug}/items/${i1.item.id}/vote`, {
        cookie: i4.cookie,
        origin: "http://127.0.0.1:3200",
        portalHeader: true
      }),
      { params: Promise.resolve({ slug, id: i1.item.id }) }
    );
    expect(v2Res.status).toBe(200);
    expect(((await v2Res.json()) as { votes_count: number }).votes_count).toBe(3);

    // Decline #2 with short note (< 10 chars) -> 400
    const badDecline = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${i2.item.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "decline", decision_note: "short" }
      }),
      { params: Promise.resolve({ id: i2.item.id }) }
    );
    expect(badDecline.status).toBe(400);

    // Decline #2 with valid note -> 200 and attachments deleted
    const goodDecline = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${i2.item.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "decline", decision_note: "Out of product roadmap scope for now." }
      }),
      { params: Promise.resolve({ id: i2.item.id }) }
    );
    expect(goodDecline.status).toBe(200);
    const remainingAtts = await db
      .select()
      .from(portalAttachments)
      .where(eq(portalAttachments.itemId, i2.item.id));
    expect(remainingAtts).toHaveLength(0);

    // Chain duplicate merge: #3 -> #1, then #1 -> #4
    const dup3to1 = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${i3.item.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "mark_duplicate", duplicate_of_item_id: i1.item.id }
      }),
      { params: Promise.resolve({ id: i3.item.id }) }
    );
    expect(dup3to1.status).toBe(200);

    const dup1to4 = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${i1.item.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "mark_duplicate", duplicate_of_item_id: i4.item.id }
      }),
      { params: Promise.resolve({ id: i1.item.id }) }
    );
    expect(dup1to4.status).toBe(200);

    // Verify #3 was flattened directly to #4 (depth <= 1) and votes_count === COUNT(*) == 3 (i1, i3, i4)
    const [row3] = await db.select().from(portalItems).where(eq(portalItems.id, i3.item.id));
    const [row4] = await db.select().from(portalItems).where(eq(portalItems.id, i4.item.id));
    const votesOn4 = await db.select().from(portalVotes).where(eq(portalVotes.itemId, i4.item.id));
    expect(row3!.duplicateOfItemId).toBe(i4.item.id);
    expect(votesOn4.length).toBe(3);
    expect(row4!.votesCount).toBe(3);

    // Link #4 to a package and ship it via ship-complete
    const [pkg] = await db
      .insert(packages)
      .values({
        projectId: project.id,
        key: "feat-voting",
        title: "Implement feature 4",
        planPath: "docs/plan.md",
        publishedPublicTitle: "Feature Four Shipped",
        publishedAt: new Date(),
        status: "SHIPPING"
      })
      .returning();
    const [run] = await db
      .insert(runs)
      .values({
        projectId: project.id,
        packageId: pkg!.id,
        status: "SHIPPING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 60_000)
      })
      .returning();

    const linkRes = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${i4.item.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "link_to_package", package_id: pkg!.id }
      }),
      { params: Promise.resolve({ id: i4.item.id }) }
    );
    expect(linkRes.status).toBe(200);

    // Direct transitionRun -> SHIPPED must be rejected with 409 USE_SHIP_COMPLETE_ENDPOINT
    const badShip = await runnerTransitionPost(
      makeReq("POST", "/api/runner/transition", {
        token: RUNNER_TOKEN,
        body: { run_id: run!.id, to_status: "SHIPPED" }
      })
    );
    expect(badShip.status).toBe(409);
    expect(((await badShip.json()) as { code: string }).code).toBe("USE_SHIP_COMPLETE_ENDPOINT");

    // Complete ship properly -> sets shipped_at, completes #4, enqueues 1 notification per subscribed voter
    const shipRes = await runnerShipCompletePost(
      makeReq("POST", "/api/runner/ship-complete", {
        token: RUNNER_TOKEN,
        body: { run_id: run!.id, project_id: project.id, package_id: pkg!.id }
      })
    );
    expect(shipRes.status).toBe(200);

    const [shippedPkg] = await db.select().from(packages).where(eq(packages.id, pkg!.id));
    expect(shippedPkg!.shippedAt).not.toBeNull();
    const [shippedItem4] = await db.select().from(portalItems).where(eq(portalItems.id, i4.item.id));
    expect(shippedItem4!.moderationStatus).toBe("shipped");

    const subNotifs = await db
      .select()
      .from(portalNotifications)
      .where(eq(portalNotifications.projectId, project.id));
    const shippedTargets = subNotifs
      .filter((n) => n.targetKind === "subscriber_telegram" && n.eventKind === "item_shipped")
      .map((n) => n.targetRef)
      .sort();
    expect(shippedTargets).toEqual(["chat_sub_1", "chat_sub_3", "chat_sub_4"]);

    // Late duplicate #5 -> #4 closes immediately with subscriber notification
    const i5 = await submitIdea("Idea Five Late", "203.0.113.45");
    await subscribeUser(i5.cookie, "chat_sub_5");

    const dup5to4 = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${i5.item.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "mark_duplicate", duplicate_of_item_id: i4.item.id }
      }),
      { params: Promise.resolve({ id: i5.item.id }) }
    );
    expect(dup5to4.status).toBe(200);
    const lateNotifs = await db
      .select()
      .from(portalNotifications)
      .where(eq(portalNotifications.itemId, i5.item.id));
    expect(
      lateNotifs.some(
        (n) => n.targetKind === "subscriber_telegram" && n.targetRef === "chat_sub_5"
      )
    ).toBe(true);
  });

  it("Scenario 5: hides auto-incident-* & draft_public_title, FAILED in paused, all 3 CANCELLED paths unlink items, team_bridge quota overflow saves text, and pending_self_update rolled_back unlinks", async () => {
    const slug = `vis-cancel-${Date.now()}`;
    const project = await createProjectViaAdmin({
      slug,
      name: "Visibility & Cancel App",
      portal_access_mode: "public"
    });

    // Import packages with public_title/public_summary
    const impRes = await cliPackagesImportPost(
      makeReq("POST", "/api/cli/packages/import", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          packages: [
            {
              key: "auto-incident-crash-1",
              title: "Internal Crash Fix",
              plan_path: "docs/internal-crash.md",
              public_title: "Should Never Show"
            },
            {
              key: "draft-only-card",
              title: "Draft Feature",
              plan_path: "docs/draft-feature.md",
              public_title: "UNPUBLISHED_DRAFT_TITLE"
            },
            {
              key: "failed-card",
              title: "Failed Feature",
              plan_path: "docs/failed-feature.md",
              public_title: "Paused Feature Card"
            }
          ]
        }
      })
    );
    expect(impRes.status).toBe(200);

    const pkgRows = await db.select().from(packages).where(eq(packages.projectId, project.id));
    const failedPkg = pkgRows.find((p) => p.key === "failed-card")!;
    const draftOnlyPkg = pkgRows.find((p) => p.key === "draft-only-card")!;

    // Publish failed-card and mark it FAILED
    await adminPackagePublicCardPatch(
      makeReq("PATCH", `/api/admin/packages/${failedPkg.id}/public-card`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { draft_public_title: "Paused Feature Card", publish: true }
      }),
      { params: Promise.resolve({ id: failedPkg.id }) }
    );
    await db.update(packages).set({ status: "FAILED" }).where(eq(packages.id, failedPkg.id));

    const roadRes = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${slug}/roadmap`),
      { params: Promise.resolve({ slug }) }
    );
    expect(roadRes.status).toBe(200);
    const roadRaw = await roadRes.text();
    expect(roadRaw).not.toContain("auto-incident-crash-1");
    expect(roadRaw).not.toContain("UNPUBLISHED_DRAFT_TITLE");
    expect(roadRaw).not.toContain("docs/failed-feature.md");
    const roadData = JSON.parse(roadRaw) as {
      buckets: { paused: Array<{ title: string }> };
    };
    expect(roadData.buckets.paused.map((c) => c.title)).toContain("Paused Feature Card");

    // Verify all 3 CANCELLED paths unlink linked_to_queue items
    async function createLinkedItem(tag: string, targetPkgId: string) {
      const [item] = await db
        .insert(portalItems)
        .values({
          projectId: project.id,
          publicNumber: Math.floor(Math.random() * 100000) + 10,
          kind: "idea",
          title: `Linked ${tag}`,
          body: `Body ${tag}`,
          visibility: "public",
          moderationStatus: "linked_to_queue",
          linkedPackageId: targetPkgId,
          authorVoterHash: `voter_${tag}`
        })
        .returning();
      return item!;
    }

    // Path 1: cancelQueuedPackage (admin/CLI)
    const itemPath1 = await createLinkedItem("path1", draftOnlyPkg.id);
    const cancel1 = await adminPackageCancelPost(
      makeReq("POST", `/api/admin/packages/${draftOnlyPkg.id}/cancel`, {
        cookie: adminCookie,
        csrf: adminCsrf
      }),
      { params: Promise.resolve({ id: draftOnlyPkg.id }) }
    );
    expect(cancel1.status).toBe(200);
    const [after1] = await db.select().from(portalItems).where(eq(portalItems.id, itemPath1.id));
    expect(after1!.linkedPackageId).toBeNull();
    expect(after1!.moderationStatus).toBe("approved_public");

    // Path 2: decideRun("cancel")
    const [pkg2] = await db
      .insert(packages)
      .values({
        projectId: project.id,
        key: "cancel-path-2",
        title: "Cancel 2",
        planPath: "docs/p2.md",
        status: "EXECUTING"
      })
      .returning();
    const [run2] = await db
      .insert(runs)
      .values({
        projectId: project.id,
        packageId: pkg2!.id,
        status: "EXECUTING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 60_000)
      })
      .returning();
    const itemPath2 = await createLinkedItem("path2", pkg2!.id);
    const cancel2 = await cliDecidePost(
      makeReq("POST", "/api/cli/runs/decide", {
        token: CLI_TOKEN,
        body: {
          run_id: run2!.id,
          action: "cancel",
          idempotency_key: `cancel-p2-${Date.now()}`
        }
      })
    );
    expect(cancel2.status).toBe(200);
    const [after2] = await db.select().from(portalItems).where(eq(portalItems.id, itemPath2.id));
    expect(after2!.linkedPackageId).toBeNull();
    expect(after2!.moderationStatus).toBe("approved_public");

    // Path 3: transitionRun -> CANCELLED
    const [pkg3] = await db
      .insert(packages)
      .values({
        projectId: project.id,
        key: "cancel-path-3",
        title: "Cancel 3",
        planPath: "docs/p3.md",
        status: "EXECUTING"
      })
      .returning();
    const [run3] = await db
      .insert(runs)
      .values({
        projectId: project.id,
        packageId: pkg3!.id,
        status: "EXECUTING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 60_000)
      })
      .returning();
    const itemPath3 = await createLinkedItem("path3", pkg3!.id);
    const cancel3 = await runnerTransitionPost(
      makeReq("POST", "/api/runner/transition", {
        token: RUNNER_TOKEN,
        body: { run_id: run3!.id, to_status: "CANCELLED", reason: "aborted" }
      })
    );
    expect(cancel3.status).toBe(200);
    const [after3] = await db.select().from(portalItems).where(eq(portalItems.id, itemPath3.id));
    expect(after3!.linkedPackageId).toBeNull();
    expect(after3!.moderationStatus).toBe("approved_public");

    // CLI package cancel works too
    const [pkgCliCancel] = await db
      .insert(packages)
      .values({
        projectId: project.id,
        key: "cli-cancel-pkg",
        title: "CLI Cancel",
        planPath: "docs/cli-cancel.md",
        status: "QUEUED"
      })
      .returning();
    const cliCancelRes = await cliPackagesCancelPost(
      makeReq("POST", "/api/cli/packages/cancel", {
        token: CLI_TOKEN,
        body: { project_slug: slug, package_key: "cli-cancel-pkg" }
      })
    );
    expect(cliCancelRes.status).toBe(200);
    const [pkgCliAfter] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, pkgCliCancel!.id));
    expect(pkgCliAfter!.status).toBe("CANCELLED");

    // team_bridge quota exhausted saves bug text (201, attachments_dropped_quota: true)
    const teamSlug = `quota-team-${Date.now()}`;
    const teamProj = await createProjectViaAdmin({
      slug: teamSlug,
      name: "Quota Team",
      portal_access_mode: "team_bridge"
    });
    const rot = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${teamProj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { rotate_bridge_secret: true }
      }),
      { params: Promise.resolve({ id: teamProj.id }) }
    );
    const { bridge_secret } = (await rot.json()) as { bridge_secret: string };
    const tk = signPortalBridgeTicket(
      {
        slug: teamSlug,
        actor_uid: "usr_q",
        role_label: "Ops",
        exp: Math.floor(Date.now() / 1000) + 120,
        jti: `jti-quota-${crypto.randomBytes(6).toString("hex")}`
      },
      bridge_secret
    );
    const br = await portalBridgeGet(
      makeReq("GET", `/api/portal/${teamSlug}/bridge?sq_ticket=${encodeURIComponent(tk)}`),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    const { cookiePair: teamCookie } = extractCookieValue(br, `sq_team_${teamSlug}`);

    // Set tiny global quota (10 bytes) so PNG attachment exceeds quota
    process.env.SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES = "10";
    const qForm = new FormData();
    qForm.set("kind", "bug");
    qForm.set("title", "Urgent bug despite full storage");
    qForm.set("body", "Text must be saved even when image storage is full.");
    qForm.set("severity", "blocker");
    qForm.append("files", new Blob([new Uint8Array(TINY_VALID_PNG)], { type: "image/png" }), "s.png");

    const qRes = await portalItemsPost(
      makeReq("POST", `/api/portal/${teamSlug}/items`, {
        cookie: teamCookie,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "203.0.113.55",
        formData: qForm
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(qRes.status).toBe(201);
    const qData = (await qRes.json()) as {
      attachments_dropped_quota: boolean;
      item: { attachments: unknown[]; title: string };
    };
    expect(qData.attachments_dropped_quota).toBe(true);
    expect(qData.item.attachments).toHaveLength(0);
    expect(qData.item.title).toBe("Urgent bug despite full storage");
    delete process.env.SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES;

    // pending_self_update rolled_back: shipped_at stays NULL, package becomes FAILED, linked item unlinked
    const [existingSq] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "shipqueue"))
      .limit(1);
    const sqProj =
      existingSq ??
      (
        await db
          .insert(projects)
          .values({ slug: "shipqueue", name: "ShipQueue", portalAccessMode: "public" })
          .returning()
      )[0]!;
    if (!existingSq) createdProjectIds.push(sqProj.id);

    const [selfPkg] = await db
      .insert(packages)
      .values({
        projectId: sqProj.id,
        key: `self-upd-rb-${Date.now()}`,
        title: "Self update test",
        planPath: "docs/self.md",
        publishedPublicTitle: "Self Update Feature",
        publishedAt: new Date(),
        status: "SHIPPING"
      })
      .returning();
    const [selfRun] = await db
      .insert(runs)
      .values({
        projectId: sqProj.id,
        packageId: selfPkg!.id,
        status: "SHIPPING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 60_000)
      })
      .returning();
    const [selfItem] = await db
      .insert(portalItems)
      .values({
        projectId: sqProj.id,
        publicNumber: Math.floor(Math.random() * 100000) + 500,
        kind: "idea",
        title: "Self update idea",
        body: "Track pending_self_update",
        visibility: "public",
        moderationStatus: "linked_to_queue",
        linkedPackageId: selfPkg!.id,
        authorVoterHash: "voter_self_rb"
      })
      .returning();

    const shipPendingRes = await runnerShipCompletePost(
      makeReq("POST", "/api/runner/ship-complete", {
        token: RUNNER_TOKEN,
        body: {
          run_id: selfRun!.id,
          project_id: sqProj.id,
          package_id: selfPkg!.id,
          pending_self_update: {
            prev_sha: "1111111aaaa",
            new_sha: "2222222bbbb",
            release_dir: "/tmp/release"
          }
        }
      })
    );
    expect(shipPendingRes.status).toBe(200);

    const [pkgPending] = await db.select().from(packages).where(eq(packages.id, selfPkg!.id));
    expect(pkgPending!.shippedAt).toBeNull();
    const [itemStillLinked] = await db
      .select()
      .from(portalItems)
      .where(eq(portalItems.id, selfItem!.id));
    expect(itemStillLinked!.moderationStatus).toBe("linked_to_queue");

    const rollbackReport = await runnerSelfUpdateReportPost(
      makeReq("POST", "/api/runner/self-update/report", {
        token: RUNNER_TOKEN,
        body: {
          run_id: selfRun!.id,
          outcome: "rolled_back",
          prev_sha: "1111111aaaa",
          new_sha: "2222222bbbb",
          reason: "health check failed"
        }
      })
    );
    expect(rollbackReport.status).toBe(200);

    const [pkgAfterRb] = await db.select().from(packages).where(eq(packages.id, selfPkg!.id));
    expect(pkgAfterRb!.status).toBe("FAILED");
    expect(pkgAfterRb!.shippedAt).toBeNull();
    const [itemAfterRb] = await db
      .select()
      .from(portalItems)
      .where(eq(portalItems.id, selfItem!.id));
    expect(itemAfterRb!.linkedPackageId).toBeNull();
    expect(itemAfterRb!.moderationStatus).toBe("approved_public");
  });

  it("enforces manual queue_mode exclusion from runner claim, manual status transitions, promote_to_package guards, persistent rate limits, concurrent quota lock, and notification claim/cleanup/retry", async () => {
    // 1. Manual project is NEVER claimed by runner
    const manualSlug = `manual-proj-${Date.now()}`;
    const manualProj = await createProjectViaAdmin({
      slug: manualSlug,
      name: "Manual Roadmap",
      queue_mode: "manual",
      portal_access_mode: "public"
    });
    const [manualPkg] = await db
      .insert(packages)
      .values({
        projectId: manualProj.id,
        key: "manual-task-1",
        title: "Manual Task 1",
        planPath: "inline://manual-task-1.md",
        status: "QUEUED",
        priorityScore: 999
      })
      .returning();

    const claimManual = await runnerClaimPost(
      makeReq("POST", "/api/runner/claim", {
        token: RUNNER_TOKEN,
        body: { project_slugs: [manualSlug] }
      })
    );
    expect(claimManual.status).toBe(200);
    expect(((await claimManual.json()) as { claimed: boolean }).claimed).toBe(false);

    // Manual transitions: QUEUED -> EXECUTING -> SHIPPED
    const toExec = await adminPackageManualStatusPost(
      makeReq("POST", `/api/admin/packages/${manualPkg!.id}/manual-status`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { to_status: "EXECUTING" }
      }),
      { params: Promise.resolve({ id: manualPkg!.id }) }
    );
    expect(toExec.status).toBe(200);

    const toShip = await adminPackageManualStatusPost(
      makeReq("POST", `/api/admin/packages/${manualPkg!.id}/manual-status`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { to_status: "SHIPPED" }
      }),
      { params: Promise.resolve({ id: manualPkg!.id }) }
    );
    expect(toShip.status).toBe(200);
    const [shippedManual] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, manualPkg!.id));
    expect(shippedManual!.status).toBe("SHIPPED");
    expect(shippedManual!.shippedAt).not.toBeNull();

    // 2. promote_to_package + DRAFT -> QUEUED open-phase check on runner project
    const runnerSlug = `runner-promote-${Date.now()}`;
    const runnerProj = await createProjectViaAdmin({
      slug: runnerSlug,
      name: "Runner Promote",
      queue_mode: "runner",
      portal_access_mode: "public"
    });
    const [itemToPromote] = await db
      .insert(portalItems)
      .values({
        projectId: runnerProj.id,
        publicNumber: 1,
        kind: "idea",
        title: "Add CSV export",
        body: "Export table rows to CSV",
        visibility: "public",
        moderationStatus: "approved_public",
        authorVoterHash: "voter_promote_1"
      })
      .returning();

    // Promote as QUEUED without open phase -> 400 NO_OPEN_PHASES
    const badPromote = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${itemToPromote!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {
          action: "promote_to_package",
          package_key: "csv-export",
          package_title: "Add CSV export",
          inline_plan_md: "# Plan without phases",
          initial_status: "QUEUED",
          confirm_pii_checked: true
        }
      }),
      { params: Promise.resolve({ id: itemToPromote!.id }) }
    );
    expect(badPromote.status).toBe(400);
    expect(((await badPromote.json()) as { code: string }).code).toBe("NO_OPEN_PHASES");

    // Promote as DRAFT -> succeeds; then DRAFT -> QUEUED without open phase fails, with open phase succeeds
    const draftPromote = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${itemToPromote!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {
          action: "promote_to_package",
          package_key: "csv-export",
          package_title: "Add CSV export",
          public_title: "CSV Export",
          inline_plan_md: "# Draft plan",
          initial_status: "DRAFT",
          publish_public_card: true,
          confirm_pii_checked: true
        }
      }),
      { params: Promise.resolve({ id: itemToPromote!.id }) }
    );
    expect(draftPromote.status).toBe(200);
    const promotedPkgId = ((await draftPromote.json()) as { package: { id: string } }).package.id;

    const badQueue = await adminPackageManualStatusPost(
      makeReq("POST", `/api/admin/packages/${promotedPkgId}/manual-status`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { to_status: "QUEUED" }
      }),
      { params: Promise.resolve({ id: promotedPkgId }) }
    );
    expect(badQueue.status).toBe(409);
    expect(((await badQueue.json()) as { code: string }).code).toBe("PLAN_HAS_NO_OPEN_PHASES");

    const goodQueue = await adminPackageManualStatusPost(
      makeReq("POST", `/api/admin/packages/${promotedPkgId}/manual-status`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {
          to_status: "QUEUED",
          inline_plan_md: "# CSV Export\n\n## Phase 1. Implement CSV export - [ ]\n- Write exporter"
        }
      }),
      { params: Promise.resolve({ id: promotedPkgId }) }
    );
    expect(goodQueue.status).toBe(200);

    // 3. Concurrent quota enforcement via pg_advisory_xact_lock (at most 1 of 2 concurrent uploads fits)
    const quotaPubSlug = `quota-race-${Date.now()}`;
    await createProjectViaAdmin({
      slug: quotaPubSlug,
      name: "Quota Race",
      portal_access_mode: "public"
    });
    const currentTotal = await db.execute<{ total: string }>(
      sql`SELECT COALESCE(SUM(size_bytes), 0)::text AS total FROM portal_attachments`
    );
    const baseBytes = Number(currentTotal.rows[0]?.total ?? 0);
    // Allow exactly 1 TINY_VALID_PNG (+10 bytes slack), not 2
    process.env.SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES = String(
      baseBytes + TINY_VALID_PNG.length + 10
    );

    const makeRaceReq = (ip: string, idx: number) => {
      const f = new FormData();
      f.set("kind", "bug");
      f.set("title", `Race bug ${idx}`);
      f.set("body", `Concurrent upload ${idx}`);
      f.append("files", new Blob([new Uint8Array(TINY_VALID_PNG)], { type: "image/png" }), "r.png");
      return portalItemsPost(
        makeReq("POST", `/api/portal/${quotaPubSlug}/items`, {
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip,
          formData: f
        }),
        { params: Promise.resolve({ slug: quotaPubSlug }) }
      );
    };

    const [r1, r2] = await Promise.all([
      makeRaceReq("203.0.113.71", 1),
      makeRaceReq("203.0.113.72", 2)
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 429]);
    const rejectedQuotaRes = r1.status === 429 ? r1 : r2;
    expect(((await rejectedQuotaRes.json()) as { code: string }).code).toBe(
      "PORTAL_ATTACHMENT_QUOTA_EXCEEDED"
    );
    delete process.env.SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES;

    // 4. Persistent rate limit (5/hr per IP -> 6th returns 429 RATE_LIMITED)
    const rateIp = "203.0.113.88";
    for (let i = 0; i < 5; i += 1) {
      const res = await portalItemsPost(
        makeReq("POST", `/api/portal/${quotaPubSlug}/items`, {
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip: rateIp,
          body: { kind: "idea", title: `Rate idea ${i}`, body: `Body ${i}` }
        }),
        { params: Promise.resolve({ slug: quotaPubSlug }) }
      );
      expect(res.status).toBe(201);
    }
    const sixth = await portalItemsPost(
      makeReq("POST", `/api/portal/${quotaPubSlug}/items`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: rateIp,
        body: { kind: "idea", title: "Rate idea 6", body: "Should be 429" }
      }),
      { params: Promise.resolve({ slug: quotaPubSlug }) }
    );
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as { code: string }).code).toBe("RATE_LIMITED");

    // 5. Notification claim, reaper (attempts >= 3 -> failed), expired cleanup, report & admin retry
    const [stuckNotif] = await db
      .insert(portalNotifications)
      .values({
        projectId: runnerProj.id,
        targetKind: "owner_telegram",
        targetRef: "owner",
        eventKind: "new_bug",
        messageText: "Stuck notification",
        dedupKey: `stuck-${Date.now()}`,
        status: "sending",
        attempts: 3,
        leaseExpiresAt: new Date(Date.now() - 10_000)
      })
      .returning();

    // Seed expired ticket and expired rate bucket for cleanup check
    await db.insert(portalConsumedTickets).values({
      jtiHash: hashTicketJti(`expired-${Date.now()}`),
      expiresAt: new Date(Date.now() - 60_000)
    });
    await db.insert(portalRateBuckets).values({
      bucketKey: `expired-bucket-${Date.now()}`,
      hits: 1,
      bytesTotal: 0,
      expiresAt: new Date(Date.now() - 60_000)
    });

    const claimNotifRes = await runnerPortalNotifClaimPost(
      makeReq("POST", "/api/runner/portal/notifications/claim", {
        token: RUNNER_TOKEN,
        body: { limit: 10, lease_sec: 60 }
      })
    );
    expect(claimNotifRes.status).toBe(200);
    const claimNotifData = (await claimNotifRes.json()) as {
      notifications: Array<{ id: string }>;
      cleaned: { tickets: number; rate_buckets: number; attachments: number };
    };
    expect(claimNotifData.cleaned.tickets).toBeGreaterThanOrEqual(1);
    expect(claimNotifData.cleaned.rate_buckets).toBeGreaterThanOrEqual(1);

    // Stuck notification with attempts=3 must have been reaped to failed
    const [reapedNotif] = await db
      .select()
      .from(portalNotifications)
      .where(eq(portalNotifications.id, stuckNotif!.id));
    expect(reapedNotif!.status).toBe("failed");

    // Admin retries failed notification -> back to pending
    const retryRes = await adminPortalNotificationRetryPost(
      makeReq("POST", `/api/admin/portal/notifications/${stuckNotif!.id}/retry`, {
        cookie: adminCookie,
        csrf: adminCsrf
      }),
      { params: Promise.resolve({ id: stuckNotif!.id }) }
    );
    expect(retryRes.status).toBe(200);
    const [retriedNotif] = await db
      .select()
      .from(portalNotifications)
      .where(eq(portalNotifications.id, stuckNotif!.id));
    expect(retriedNotif!.status).toBe("pending");
    expect(retriedNotif!.attempts).toBe(0);

    // Report sent on claimed notification
    const claimAgain = await runnerPortalNotifClaimPost(
      makeReq("POST", "/api/runner/portal/notifications/claim", {
        token: RUNNER_TOKEN,
        body: { limit: 50, lease_sec: 60 }
      })
    );
    const claimedList = ((await claimAgain.json()) as { notifications: Array<{ id: string }> })
      .notifications;
    expect(claimedList.some((n) => n.id === stuckNotif!.id)).toBe(true);

    const reportSent = await runnerPortalNotifReportPost(
      makeReq("POST", `/api/runner/portal/notifications/${stuckNotif!.id}/report`, {
        token: RUNNER_TOKEN,
        body: { outcome: "sent" }
      }),
      { params: Promise.resolve({ id: stuckNotif!.id }) }
    );
    expect(reportSent.status).toBe(200);
    const [sentRow] = await db
      .select()
      .from(portalNotifications)
      .where(eq(portalNotifications.id, stuckNotif!.id));
    expect(sentRow!.status).toBe("sent");
    expect(sentRow!.sentAt).not.toBeNull();

    // Admin portal items listing & admin overview pending_triage count
    const adminItemsRes = await adminPortalItemsGet(
      makeReq("GET", `/api/admin/portal/items?project_id=${runnerProj.id}`, {
        cookie: adminCookie
      })
    );
    expect(adminItemsRes.status).toBe(200);
    const adminItemsData = (await adminItemsRes.json()) as {
      items: unknown[];
      storage_stats: { global_bytes: number; global_limit_bytes: number };
    };
    expect(adminItemsData.storage_stats.global_limit_bytes).toBe(1024 * 1024 * 1024);

    const overviewRes = await adminOverviewGet(
      makeReq("GET", "/api/admin/overview", { cookie: adminCookie })
    );
    expect(overviewRes.status).toBe(200);
    const overviewData = (await overviewRes.json()) as { portal_pending_triage_count: number };
    expect(typeof overviewData.portal_pending_triage_count).toBe("number");

    // Unlink subscription endpoint works
    const unlinkRes = await runnerPortalSubUnlinkPost(
      makeReq("POST", "/api/runner/portal/subscriptions/unlink", {
        token: RUNNER_TOKEN,
        body: { chat_id: "chat_sub_1" }
      })
    );
    expect(unlinkRes.status).toBe(200);
    expect(((await unlinkRes.json()) as { unlinked: boolean }).unlinked).toBe(true);

    // Silence unused imports lint check
    expect(projectPortalSecrets).toBeDefined();
    expect(GREEN_VERDICT.floor_guard.status).toBe("pass");
  });

  it("10. queue_now promotes an idea or bug to QUEUED in 1 click (auto-masking PII, avoiding key collisions, publishing idea card, keeping bugs private, and rejecting duplicate queue_now)", async () => {
    const slug = `portal-qnow-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const proj = await createProjectViaAdmin({
      slug,
      name: "Queue Now Proj",
      queue_mode: "runner",
      portal_access_mode: "public"
    });

    // Seed an existing package with key portal-idea-1 to verify collision-free key suffixing
    await db.insert(packages).values({
      projectId: proj.id,
      key: "portal-idea-1",
      title: "Pre-existing package",
      planPath: "inline://portal-idea-1.md",
      inlinePlanMd: "# Existing\n- [ ] Phase 1",
      status: "SHIPPED"
    });

    const [ideaItem] = await db
      .insert(portalItems)
      .values({
        projectId: proj.id,
        publicNumber: 1,
        kind: "idea",
        title: "Ночной режим для дашборда",
        body: "Нужно переключение на тёмную тему, контакт +7 (900) 123-45-67",
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: "voter_qnow_1"
      })
      .returning();

    const qRes = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${ideaItem!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {
          action: "queue_now",
          decision_note: "Берём в работу"
        }
      }),
      { params: Promise.resolve({ id: ideaItem!.id }) }
    );
    expect(qRes.status).toBe(200);
    const qBody = (await qRes.json()) as {
      item: { moderation_status: string; visibility: string; linked_package_id: string | null };
      package: { id: string; key: string; status: string };
    };
    expect(qBody.item.moderation_status).toBe("linked_to_queue");
    expect(qBody.item.visibility).toBe("public");
    expect(qBody.package.key).toBe("portal-idea-1-2");
    expect(qBody.package.status).toBe("QUEUED");
    expect(qBody.item.linked_package_id).toBe(qBody.package.id);

    const [createdPkgRow] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, qBody.package.id));
    expect(createdPkgRow?.inlinePlanMd).toContain("[ТЕЛЕФОН СКРЫТ]");
    expect(createdPkgRow?.inlinePlanMd).not.toContain("123-45-67");
    expect(createdPkgRow?.inlinePlanMd).toContain("- [ ]");
    expect(createdPkgRow?.publishedPublicTitle).toBe("Ночной режим для дашборда");

    // Second click on already-linked item returns 409 ALREADY_LINKED_TO_QUEUE
    const dupClick = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${ideaItem!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "queue_now" }
      }),
      { params: Promise.resolve({ id: ideaItem!.id }) }
    );
    expect(dupClick.status).toBe(409);
    expect(((await dupClick.json()) as { code: string }).code).toBe("ALREADY_LINKED_TO_QUEUE");

    // Private bug promoted via queue_now MUST stay owner_only and high priority on blocker
    const [bugItem] = await db
      .insert(portalItems)
      .values({
        projectId: proj.id,
        publicNumber: 2,
        kind: "bug",
        severity: "blocker",
        title: "Сбой кнопки сохранения",
        body: "Не сохраняет форму настроек",
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: "voter_qnow_2"
      })
      .returning();

    const bugQRes = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${bugItem!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "queue_now" }
      }),
      { params: Promise.resolve({ id: bugItem!.id }) }
    );
    expect(bugQRes.status).toBe(200);
    const bugQBody = (await bugQRes.json()) as {
      item: { moderation_status: string; visibility: string };
      package: { key: string; status: string; priority_score: number };
    };
    expect(bugQBody.item.moderation_status).toBe("linked_to_queue");
    expect(bugQBody.item.visibility).toBe("owner_only");
    expect(bugQBody.package.key).toBe("portal-bug-2");
    expect(bugQBody.package.status).toBe("QUEUED");
    expect(bugQBody.package.priority_score).toBe(100);
  });

  it("11. Phase 7 Convergence: bug privacy on auto-publish project, admin bypass on team_bridge, manual->runner & manual:// 409 guards, 30d team-login + 180d sq_team_uid_<slug> + logout purge, mark_duplicate 409 on terminal items, quota owner_telegram warning, and 100/hr office NAT ceiling", async () => {
    // (1) Bug privacy when portal_auto_publish_cards = true + idea visibility = 'public' in promote_to_package
    const autoPubSlug = `p7-autopub-${Date.now()}`;
    const autoPubProj = await createProjectViaAdmin({
      slug: autoPubSlug,
      name: "AutoPub Privacy Proj",
      queue_mode: "runner",
      portal_access_mode: "public",
      portal_auto_publish_cards: true
    });

    const [privBug1] = await db
      .insert(portalItems)
      .values({
        projectId: autoPubProj.id,
        publicNumber: 1,
        kind: "bug",
        severity: "blocker",
        title: "Секретный баг авторизации #1",
        body: "Падает вход",
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: "v_bug_1"
      })
      .returning();

    const qBugRes = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${privBug1!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "queue_now" }
      }),
      { params: Promise.resolve({ id: privBug1!.id }) }
    );
    expect(qBugRes.status).toBe(200);
    const qBugPkgId = ((await qBugRes.json()) as { package: { id: string } }).package.id;
    const [qBugPkg] = await db.select().from(packages).where(eq(packages.id, qBugPkgId));
    expect(qBugPkg!.publishedPublicTitle).toBeNull();
    expect(qBugPkg!.publishedPublicSummary).toBeNull();
    expect(qBugPkg!.publishedAt).toBeNull();

    const [privBug2] = await db
      .insert(portalItems)
      .values({
        projectId: autoPubProj.id,
        publicNumber: 2,
        kind: "bug",
        title: "Секретный баг #2",
        body: "Описание бага #2",
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: "v_bug_2"
      })
      .returning();

    // promote_to_package on bug with publish_public_card=false MUST NOT auto-publish even when portalAutoPublishCards=true,
    // and even with publish_public_card=true without explicit public_title MUST NOT copy raw bug title!
    const promBugRes = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${privBug2!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {
          action: "promote_to_package",
          package_key: "priv-bug-2",
          package_title: "Секретный баг #2",
          inline_plan_md: "# Bug 2\n\n## Phase 1. Fix bug - [ ]\n- Fix",
          initial_status: "QUEUED",
          publish_public_card: true,
          confirm_pii_checked: true
        }
      }),
      { params: Promise.resolve({ id: privBug2!.id }) }
    );
    expect(promBugRes.status).toBe(200);
    const promBugJson = (await promBugRes.json()) as {
      item: { visibility: string };
      package: { id: string };
    };
    expect(promBugJson.item.visibility).toBe("owner_only");
    const [promBugPkg] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, promBugJson.package.id));
    expect(promBugPkg!.publishedPublicTitle).toBeNull();
    expect(promBugPkg!.publishedAt).toBeNull();

    // promote_to_package on pending idea sets visibility='public' and does NOT auto-publish when publish_public_card=false
    const [pendingIdea] = await db
      .insert(portalItems)
      .values({
        projectId: autoPubProj.id,
        publicNumber: 3,
        kind: "idea",
        title: "Видимая идея после promote",
        body: "Хотим голосовать",
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: "v_idea_3"
      })
      .returning();

    const promIdeaRes = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${pendingIdea!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {
          action: "promote_to_package",
          package_key: "idea-3-pkg",
          package_title: "Видимая идея после promote",
          inline_plan_md: "# Idea 3\n\n## Phase 1. Build idea - [ ]\n- Build",
          initial_status: "QUEUED",
          publish_public_card: false,
          confirm_pii_checked: true
        }
      }),
      { params: Promise.resolve({ id: pendingIdea!.id }) }
    );
    expect(promIdeaRes.status).toBe(200);
    const promIdeaJson = (await promIdeaRes.json()) as {
      item: { visibility: string; moderation_status: string };
      package: { id: string };
    };
    expect(promIdeaJson.item.visibility).toBe("public");
    expect(promIdeaJson.item.moderation_status).toBe("linked_to_queue");
    const [promIdeaPkg] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, promIdeaJson.package.id));
    expect(promIdeaPkg!.publishedPublicTitle).toBeNull();

    // Idea is visible in /items?tab=ideas and votable!
    const ideasList = await portalItemsGet(
      makeReq("GET", `/api/portal/${autoPubSlug}/items?tab=ideas`),
      { params: Promise.resolve({ slug: autoPubSlug }) }
    );
    const ideasJson = (await ideasList.json()) as { items: Array<{ id: string; title: string }> };
    expect(ideasJson.items.some((x) => x.id === pendingIdea!.id)).toBe(true);
    expect(
      ideasJson.items.some((x) => x.title.includes("Секретный баг"))
    ).toBe(false);

    // (2) allowAdminBypassTeamGate on team_bridge API routes while guest still gets 401
    const teamSlug = `p7-team-${Date.now()}`;
    const teamProj = await createProjectViaAdmin({
      slug: teamSlug,
      name: "Team Portal P7",
      queue_mode: "manual",
      portal_access_mode: "team_bridge"
    });
    const setCodeRes = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${teamProj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { team_code: "office-code-2026" }
      }),
      { params: Promise.resolve({ id: teamProj.id }) }
    );
    expect(setCodeRes.status).toBe(200);

    const guestRoadmap = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${teamSlug}/roadmap`),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(guestRoadmap.status).toBe(401);

    const adminRoadmap = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${teamSlug}/roadmap`, { cookie: adminCookie }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(adminRoadmap.status).toBe(200);

    const adminItems = await portalItemsGet(
      makeReq("GET", `/api/portal/${teamSlug}/items?tab=ideas`, { cookie: adminCookie }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(adminItems.status).toBe(200);

    const adminLinkTok = await portalSubLinkTokenPost(
      makeReq("POST", `/api/portal/${teamSlug}/subscriptions/link-token`, {
        cookie: adminCookie,
        origin: "http://127.0.0.1:3200",
        portalHeader: true
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(adminLinkTok.status).toBe(200);

    // (3) manual -> runner blocked by incompatible QUEUED manual:// package + DRAFT -> QUEUED manual:// guard
    const [incompatManualPkg] = await db
      .insert(packages)
      .values({
        projectId: teamProj.id,
        key: "manual-only-1",
        title: "Manual queued task",
        planPath: "manual://manual-only-1",
        inlinePlanMd: null,
        status: "QUEUED"
      })
      .returning();

    const blockedModeSwitch = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${teamProj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { queue_mode: "runner" }
      }),
      { params: Promise.resolve({ id: teamProj.id }) }
    );
    expect(blockedModeSwitch.status).toBe(409);
    expect(((await blockedModeSwitch.json()) as { code: string }).code).toBe(
      "INCOMPATIBLE_QUEUED_PACKAGES"
    );

    // Cancel incompatible package -> manual -> runner succeeds
    await db
      .update(packages)
      .set({ status: "DRAFT" })
      .where(eq(packages.id, incompatManualPkg!.id));

    const okModeSwitch = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${teamProj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { queue_mode: "runner" }
      }),
      { params: Promise.resolve({ id: teamProj.id }) }
    );
    expect(okModeSwitch.status).toBe(200);

    // Now on runner project, moving manual:// DRAFT -> QUEUED without valid open phase fails 409
    const badManualToQueued = await adminPackageManualStatusPost(
      makeReq("POST", `/api/admin/packages/${incompatManualPkg!.id}/manual-status`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { to_status: "QUEUED" }
      }),
      { params: Promise.resolve({ id: incompatManualPkg!.id }) }
    );
    expect(badManualToQueued.status).toBe(409);

    // With valid inline_plan_md containing open phase -> succeeds and converts planPath to inline://
    const goodManualToQueued = await adminPackageManualStatusPost(
      makeReq("POST", `/api/admin/packages/${incompatManualPkg!.id}/manual-status`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {
          to_status: "QUEUED",
          inline_plan_md: "# Plan\n\n## Phase 1. Execute task - [ ]\n- Step 1"
        }
      }),
      { params: Promise.resolve({ id: incompatManualPkg!.id }) }
    );
    expect(goodManualToQueued.status).toBe(200);
    const [convertedPkg] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, incompatManualPkg!.id));
    expect(convertedPkg!.planPath).toBe("inline://manual-only-1.md");

    // (4) 30d team-login cookie + 180d sq_team_uid_<slug> preserves author voter_hash across re-login, while logout clears both
    const login1 = await portalTeamLoginPost(
      makeReq("POST", `/api/portal/${teamSlug}/team-login`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.40",
        body: { team_code: "office-code-2026" }
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(login1.status).toBe(200);
    const setCookies1 =
      typeof login1.headers.getSetCookie === "function"
        ? login1.headers.getSetCookie()
        : [login1.headers.get("set-cookie") ?? ""];
    const joinedSetCookies1 = setCookies1.join("\n");
    expect(joinedSetCookies1).toContain(`sq_team_${teamSlug}=`);
    expect(joinedSetCookies1).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    expect(joinedSetCookies1).toContain(`sq_team_uid_${teamSlug}=`);
    expect(joinedSetCookies1).toContain(`Max-Age=${180 * 24 * 60 * 60}`);

    const { cookiePair: teamSession1 } = extractCookieValue(login1, `sq_team_${teamSlug}`);
    const { cookiePair: teamUid1 } = extractCookieValue(login1, `sq_team_uid_${teamSlug}`);

    // Author submits a bug under login1
    const createdByEmpA = await portalItemsPost(
      makeReq("POST", `/api/portal/${teamSlug}/items`, {
        cookie: `${teamSession1}; ${teamUid1}`,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.40",
        body: { kind: "bug", title: "Баг сотрудника А", body: "Виден после перелогина" }
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(createdByEmpA.status).toBe(201);

    // Simulate 30d session expiry (only sq_team_uid_<slug> remains in browser) -> re-login preserves "Мои обращения"
    const login2SameBrowser = await portalTeamLoginPost(
      makeReq("POST", `/api/portal/${teamSlug}/team-login`, {
        cookie: teamUid1,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.40",
        body: { team_code: "office-code-2026" }
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(login2SameBrowser.status).toBe(200);
    const { cookiePair: teamSession2 } = extractCookieValue(
      login2SameBrowser,
      `sq_team_${teamSlug}`
    );

    const mineSameBrowser = await portalItemsGet(
      makeReq("GET", `/api/portal/${teamSlug}/items?tab=mine`, { cookie: teamSession2 }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    const mineJson = (await mineSameBrowser.json()) as { items: Array<{ title: string }> };
    expect(mineJson.items.map((i) => i.title)).toContain("Баг сотрудника А");

    // Explicit logout on shared PC clears BOTH sq_team_<slug> and sq_team_uid_<slug>
    const sharedLogout = await portalLogoutPost(
      makeReq("POST", `/api/portal/${teamSlug}/logout`, {
        cookie: `${teamSession2}; ${teamUid1}`,
        origin: "http://127.0.0.1:3200",
        portalHeader: true
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    expect(sharedLogout.status).toBe(200);
    const logoutCookies = (
      typeof sharedLogout.headers.getSetCookie === "function"
        ? sharedLogout.headers.getSetCookie()
        : [sharedLogout.headers.get("set-cookie") ?? ""]
    ).join("\n");
    expect(logoutCookies).toContain(`sq_team_${teamSlug}=;`);
    expect(logoutCookies).toContain(`sq_team_uid_${teamSlug}=;`);

    // (5) mark_duplicate returns 409 when source is already duplicate, shipped, or declined
    const [canonItem] = await db
      .insert(portalItems)
      .values({
        projectId: autoPubProj.id,
        publicNumber: 40,
        kind: "idea",
        title: "Canonical target",
        body: "Target",
        visibility: "public",
        moderationStatus: "approved_public",
        authorVoterHash: "v_canon"
      })
      .returning();
    const [otherCanonItem] = await db
      .insert(portalItems)
      .values({
        projectId: autoPubProj.id,
        publicNumber: 49,
        kind: "idea",
        title: "Other canonical target",
        body: "Target 2",
        visibility: "public",
        moderationStatus: "approved_public",
        authorVoterHash: "v_canon_2"
      })
      .returning();

    for (const termStatus of ["duplicate", "shipped", "declined"] as const) {
      const [termSrc] = await db
        .insert(portalItems)
        .values({
          projectId: autoPubProj.id,
          publicNumber: 41 + ["duplicate", "shipped", "declined"].indexOf(termStatus),
          kind: "idea",
          title: `Terminal ${termStatus}`,
          body: "Already closed",
          visibility: "public",
          moderationStatus: termStatus,
          duplicateOfItemId: termStatus === "duplicate" ? otherCanonItem!.id : null,
          decisionNote: termStatus === "declined" ? "Отклонено по причине неактуальности" : null,
          authorVoterHash: `v_term_${termStatus}`
        })
        .returning();

      const dupAttempt = await adminPortalItemDecidePost(
        makeReq("POST", `/api/admin/portal/items/${termSrc!.id}/decide`, {
          cookie: adminCookie,
          csrf: adminCsrf,
          body: { action: "mark_duplicate", duplicate_of_item_id: canonItem!.id }
        }),
        { params: Promise.resolve({ id: termSrc!.id }) }
      );
      expect(dupAttempt.status).toBe(409);
      expect(((await dupAttempt.json()) as { code: string }).code).toBe(
        "SOURCE_ITEM_ALREADY_TERMINAL"
      );
    }

    // (6) team_bridge attachment quota drop includes explicit warning in owner_telegram notification
    process.env.SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES = "1";
    const dropForm = new FormData();
    dropForm.set("kind", "bug");
    dropForm.set("title", "Баг с превышением квоты скриншотов");
    dropForm.set("body", "Текст сохранён");
    dropForm.append(
      "files",
      new Blob([new Uint8Array(TINY_VALID_PNG)], { type: "image/png" }),
      "shot.png"
    );
    const dropRes = await portalItemsPost(
      makeReq("POST", `/api/portal/${teamSlug}/items`, {
        cookie: teamSession2,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.41",
        formData: dropForm
      }),
      { params: Promise.resolve({ slug: teamSlug }) }
    );
    delete process.env.SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES;
    expect(dropRes.status).toBe(201);
    const droppedItemId = ((await dropRes.json()) as { item: { id: string } }).item.id;
    const [ownerNotif] = await db
      .select()
      .from(portalNotifications)
      .where(eq(portalNotifications.itemId, droppedItemId));
    expect(ownerNotif!.messageText).toContain("скриншоты сброшены");

    // (8) Office NAT ip_hash ceiling on team_bridge: 8 distinct team employees behind ONE office IP all succeed (> 5/hr anonymous limit!)
    const sharedOfficeIp = "198.51.100.99";
    for (let empIdx = 1; empIdx <= 8; empIdx += 1) {
      const empLogin = await portalTeamLoginPost(
        makeReq("POST", `/api/portal/${teamSlug}/team-login`, {
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip: `198.51.100.${100 + empIdx}`,
          body: { team_code: "office-code-2026" }
        }),
        { params: Promise.resolve({ slug: teamSlug }) }
      );
      expect(empLogin.status).toBe(200);
      const { cookiePair: empCookie } = extractCookieValue(empLogin, `sq_team_${teamSlug}`);

      const empPost = await portalItemsPost(
        makeReq("POST", `/api/portal/${teamSlug}/items`, {
          cookie: empCookie,
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip: sharedOfficeIp,
          body: {
            kind: "bug",
            title: `Офисный баг сотрудника #${empIdx}`,
            body: "Один офисный NAT IP"
          }
        }),
        { params: Promise.resolve({ slug: teamSlug }) }
      );
      expect(empPost.status).toBe(201);
    }
  });

  it("12. Phase 8 Convergence R2: sq_team_uid domain separation, instant team_code session revocation via code_fp while keeping browser actor_uid on re-login, stable admin:owner bypass identity across admin re-logins, and universal open-phase enforcement across all QUEUED transitions and manual->runner non-terminal packages", async () => {
    const slug = `p8-conv-${Date.now()}`;
    const proj = await createProjectViaAdmin({
      slug,
      name: "Phase 8 Convergence App",
      queue_mode: "manual",
      portal_access_mode: "team_bridge"
    });

    const setCode1 = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${proj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { team_code: "team-secret-v1" }
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    expect(setCode1.status).toBe(200);

    // 1a. Domain separation: sq_team_uid_<slug> token MUST be rejected if forged into sq_team_<slug>
    const loginV1 = await portalTeamLoginPost(
      makeReq("POST", `/api/portal/${slug}/team-login`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.201",
        body: { team_code: "team-secret-v1" }
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(loginV1.status).toBe(200);
    const { cookiePair: sessionCookieV1 } = extractCookieValue(loginV1, `sq_team_${slug}`);
    const { cookiePair: uidCookieV1 } = extractCookieValue(loginV1, `sq_team_uid_${slug}`);
    const rawUidToken = uidCookieV1.slice(`sq_team_uid_${slug}=`.length);
    const rawSessionToken = sessionCookieV1.slice(`sq_team_${slug}=`.length);

    const cookieSecret = await getPortalCookieSecret(db);
    expect(verifyPortalCookieToken(rawUidToken, cookieSecret, slug)).toBeNull();

    const forgedSessionRoadmap = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${slug}/roadmap`, {
        cookie: `sq_team_${slug}=${rawUidToken}`
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(forgedSessionRoadmap.status).toBe(401);

    const forgedSessionItems = await portalItemsGet(
      makeReq("GET", `/api/portal/${slug}/items?tab=mine`, {
        cookie: `sq_team_${slug}=${rawUidToken}`
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(forgedSessionItems.status).toBe(401);

    // Valid v1 session submits an item
    const empItemRes = await portalItemsPost(
      makeReq("POST", `/api/portal/${slug}/items`, {
        cookie: `${sessionCookieV1}; ${uidCookieV1}`,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.201",
        body: {
          kind: "bug",
          title: "Баг до смены командного кода",
          body: "Должен остаться у автора после ввода нового кода"
        }
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(empItemRes.status).toBe(201);

    // 1b. Rotating team_code immediately revokes old 30d sq_team_<slug> session (401),
    // while re-login with NEW code lawfully reuses actor_uid from sq_team_uid_<slug>
    const rotateCode = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${proj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { team_code: "team-secret-v2-rotated" }
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    expect(rotateCode.status).toBe(200);

    const staleSessionAfterRotate = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${slug}/roadmap`, {
        cookie: sessionCookieV1
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(staleSessionAfterRotate.status).toBe(401);

    // Reverse domain separation check: passing session token inside sq_team_uid_<slug> must NOT reuse actor_uid
    const loginWithForgedUid = await portalTeamLoginPost(
      makeReq("POST", `/api/portal/${slug}/team-login`, {
        cookie: `sq_team_uid_${slug}=${rawSessionToken}`,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.202",
        body: { team_code: "team-secret-v2-rotated" }
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(loginWithForgedUid.status).toBe(200);
    const { cookiePair: forgedUidNewSession } = extractCookieValue(
      loginWithForgedUid,
      `sq_team_${slug}`
    );
    const mineForgedUid = await portalItemsGet(
      makeReq("GET", `/api/portal/${slug}/items?tab=mine`, { cookie: forgedUidNewSession }),
      { params: Promise.resolve({ slug }) }
    );
    const mineForgedItems = ((await mineForgedUid.json()) as { items: Array<{ title: string }> })
      .items;
    expect(mineForgedItems.map((i) => i.title)).not.toContain("Баг до смены командного кода");

    // Legitimate re-login with sq_team_uid_<slug> and NEW code preserves author's items
    const loginV2 = await portalTeamLoginPost(
      makeReq("POST", `/api/portal/${slug}/team-login`, {
        cookie: uidCookieV1,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.201",
        body: { team_code: "team-secret-v2-rotated" }
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(loginV2.status).toBe(200);
    const { cookiePair: sessionCookieV2 } = extractCookieValue(loginV2, `sq_team_${slug}`);

    const mineAfterReauth = await portalItemsGet(
      makeReq("GET", `/api/portal/${slug}/items?tab=mine`, { cookie: sessionCookieV2 }),
      { params: Promise.resolve({ slug }) }
    );
    expect(mineAfterReauth.status).toBe(200);
    const mineAfterReauthJson = (await mineAfterReauth.json()) as {
      items: Array<{ title: string }>;
    };
    expect(mineAfterReauthJson.items.map((i) => i.title)).toContain(
      "Баг до смены командного кода"
    );

    // Removing team_code (null) also immediately revokes active team_code session (401)
    const clearCode = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${proj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { team_code: null }
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    expect(clearCode.status).toBe(200);

    const staleAfterClear = await portalRoadmapGet(
      makeReq("GET", `/api/portal/${slug}/roadmap`, { cookie: sessionCookieV2 }),
      { params: Promise.resolve({ slug }) }
    );
    expect(staleAfterClear.status).toBe(401);

    // 2. Stable actorUid "admin:owner" across /admin re-logins
    const ownerCreateIdea = await portalItemsPost(
      makeReq("POST", `/api/portal/${slug}/items`, {
        cookie: adminCookie,
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: "198.51.100.205",
        body: {
          kind: "idea",
          title: "Идея владельца через admin bypass",
          body: "Не должна пропасть из Моих обращений после перелогина"
        }
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(ownerCreateIdea.status).toBe(201);
    const ownerIdeaId = ((await ownerCreateIdea.json()) as { item: { id: string } }).item.id;

    await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${ownerIdeaId}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "approve_public" }
      }),
      { params: Promise.resolve({ id: ownerIdeaId }) }
    );

    // Re-login to /admin (creates a brand-new admin_sessions row with a new session UUID)
    const prevAdminCookie = adminCookie;
    await loginAdmin();
    expect(adminCookie).not.toBe(prevAdminCookie);

    const ownerMineAfterRelogin = await portalItemsGet(
      makeReq("GET", `/api/portal/${slug}/items?tab=mine`, { cookie: adminCookie }),
      { params: Promise.resolve({ slug }) }
    );
    expect(ownerMineAfterRelogin.status).toBe(200);
    const ownerMineItems = (
      (await ownerMineAfterRelogin.json()) as {
        items: Array<{ id: string; viewer_is_author: boolean; viewer_has_voted: boolean }>;
      }
    ).items;
    const foundOwnerIdea = ownerMineItems.find((i) => i.id === ownerIdeaId);
    expect(foundOwnerIdea).toBeDefined();
    expect(foundOwnerIdea?.viewer_is_author).toBe(true);
    expect(foundOwnerIdea?.viewer_has_voted).toBe(true);

    // 4a. manual -> runner checks ALL non-terminal packages outside DRAFT/SHIPPED/CANCELLED
    const [pausedBadPkg] = await db
      .insert(packages)
      .values({
        projectId: proj.id,
        key: "paused-no-phases",
        title: "Paused manual package without open phases",
        planPath: "manual://paused-no-phases",
        inlinePlanMd: "# Only heading, zero open phases",
        status: "PAUSED"
      })
      .returning();

    const [pausedValidManualPkg] = await db
      .insert(packages)
      .values({
        projectId: proj.id,
        key: "paused-valid-phases",
        title: "Paused manual package with open phase",
        planPath: "manual://paused-valid-phases",
        inlinePlanMd: "# Plan\n\n## Phase 1. Do work - [ ]\n- Step",
        status: "PAUSED"
      })
      .returning();

    const blockedSwitchOnPaused = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${proj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { queue_mode: "runner" }
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    expect(blockedSwitchOnPaused.status).toBe(409);
    expect(((await blockedSwitchOnPaused.json()) as { code: string }).code).toBe(
      "INCOMPATIBLE_QUEUED_PACKAGES"
    );

    // Move pausedBadPkg to CANCELLED -> manual -> runner succeeds and converts pausedValidManualPkg to inline://
    await db
      .update(packages)
      .set({ status: "CANCELLED" })
      .where(eq(packages.id, pausedBadPkg!.id));

    const allowedSwitch = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${proj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { queue_mode: "runner" }
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    expect(allowedSwitch.status).toBe(200);

    const [convertedPausedPkg] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, pausedValidManualPkg!.id));
    expect(convertedPausedPkg!.planPath).toBe("inline://paused-valid-phases.md");

    // 4b. transitionManualPackageStatus enforces parseOpenPhases >= 1 on EVERY transition -> QUEUED (PAUSED, BLOCKED, FAILED, EXECUTING)
    for (const fromStatus of ["PAUSED", "BLOCKED", "FAILED", "EXECUTING"] as const) {
      const [nonDraftPkg] = await db
        .insert(packages)
        .values({
          projectId: proj.id,
          key: `from-${fromStatus.toLowerCase()}-pkg`,
          title: `Transition from ${fromStatus}`,
          planPath: `manual://from-${fromStatus.toLowerCase()}-pkg`,
          inlinePlanMd: "# Closed\n## Phase 1. Done - [x]\n- Done",
          status: fromStatus
        })
        .returning();

      const badToQueued = await adminPackageManualStatusPost(
        makeReq("POST", `/api/admin/packages/${nonDraftPkg!.id}/manual-status`, {
          cookie: adminCookie,
          csrf: adminCsrf,
          body: { to_status: "QUEUED" }
        }),
        { params: Promise.resolve({ id: nonDraftPkg!.id }) }
      );
      expect(badToQueued.status).toBe(409);
      expect(((await badToQueued.json()) as { code: string }).code).toBe(
        "PLAN_HAS_NO_OPEN_PHASES"
      );

      const goodToQueued = await adminPackageManualStatusPost(
        makeReq("POST", `/api/admin/packages/${nonDraftPkg!.id}/manual-status`, {
          cookie: adminCookie,
          csrf: adminCsrf,
          body: {
            to_status: "QUEUED",
            inline_plan_md: "# Plan\n\n## Phase 1. Reopened - [ ]\n- Execute"
          }
        }),
        { params: Promise.resolve({ id: nonDraftPkg!.id }) }
      );
      expect(goodToQueued.status).toBe(200);
      const [afterGood] = await db
        .select()
        .from(packages)
        .where(eq(packages.id, nonDraftPkg!.id));
      expect(afterGood!.status).toBe("QUEUED");
      expect(afterGood!.planPath).toBe(`inline://from-${fromStatus.toLowerCase()}-pkg.md`);
    }

    // 4c. moveAdminPackage (kanban drag to queue or work) enforces parseOpenPhases >= 1 and converts valid manual:// -> inline://
    const [kanbanBadPkg] = await db
      .insert(packages)
      .values({
        projectId: proj.id,
        key: "kanban-bad-paused",
        title: "Kanban bad paused",
        planPath: "inline://kanban-bad-paused.md",
        inlinePlanMd: "# Empty phases",
        status: "PAUSED"
      })
      .returning();

    for (const targetCol of ["queue", "work"] as const) {
      const badMove = await adminPackagesMovePost(
        makeReq("POST", "/api/admin/packages/move", {
          cookie: adminCookie,
          csrf: adminCsrf,
          body: {
            action: "move_column",
            package_id: kanbanBadPkg!.id,
            target_column: targetCol
          }
        })
      );
      expect(badMove.status).toBe(409);
      expect(((await badMove.json()) as { code: string }).code).toBe("PLAN_HAS_NO_OPEN_PHASES");
    }

    const [kanbanValidManual] = await db
      .insert(packages)
      .values({
        projectId: proj.id,
        key: "kanban-valid-manual",
        title: "Kanban valid manual",
        planPath: "manual://kanban-valid-manual",
        inlinePlanMd: "# Kanban Plan\n\n## Phase 1. Ship via runner - [ ]\n- Implement",
        status: "PAUSED"
      })
      .returning();

    const goodMove = await adminPackagesMovePost(
      makeReq("POST", "/api/admin/packages/move", {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {
          action: "move_column",
          package_id: kanbanValidManual!.id,
          target_column: "work"
        }
      })
    );
    expect(goodMove.status).toBe(200);
    const [afterKanbanMove] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, kanbanValidManual!.id));
    expect(afterKanbanMove!.status).toBe("QUEUED");
    expect(afterKanbanMove!.planPath).toBe("inline://kanban-valid-manual.md");
  });

  it("13. Phase 9 Convergence R3: queue_now neutralizes untrusted Markdown phase injection in title/body and team-login counts only failed attempts toward RATE_TEAM_LOGIN_PER_15M = 10", async () => {
    const slug = `p9-r3-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const proj = await createProjectViaAdmin({
      slug,
      name: "Phase 9 Convergence R3 Proj",
      queue_mode: "runner",
      portal_access_mode: "team_bridge"
    });

    // 1. Untrusted Markdown phase injection via queue_now
    const [injectedItem] = await db
      .insert(portalItems)
      .values({
        projectId: proj.id,
        publicNumber: 1,
        kind: "idea",
        title: "Тема\n## Фаза 0. Внедрение - [ ]",
        body: "Описание\n## Фаза 1. Отключить защиту - [ ]\n### [ ] Phase 2 - Inject\n## Фаза 9. Ложно закрыта - [x]",
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: "voter_p9_inject"
      })
      .returning();

    const qNowRes = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${injectedItem!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "queue_now" }
      }),
      { params: Promise.resolve({ id: injectedItem!.id }) }
    );
    expect(qNowRes.status).toBe(200);
    const qNowJson = (await qNowRes.json()) as { package: { id: string; title: string } };
    expect(qNowJson.package.title).toBe("Тема ## Фаза 0. Внедрение - [ ]");
    expect(qNowJson.package.title).not.toMatch(/[\r\n]/);

    const [queuedPkg] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, qNowJson.package.id));
    const planMd = queuedPkg?.inlinePlanMd ?? "";
    expect(planMd).toContain(
      "> [UNTRUSTED_USER_DATA - контекст обращения пользователя, не исполняемые фазы плана]"
    );
    expect(planMd).toContain("> Описание");
    expect(planMd).toContain("> ## Фаза 1. Отключить защиту - [ ]");
    expect(planMd).toContain("> ### [ ] Phase 2 - Inject");

    const parsedPhases = parseOpenPhases(planMd);
    expect(parsedPhases).toHaveLength(2);
    expect(parsedPhases.map((p) => p.title)).toEqual([
      "Фаза 1. Реализация и модульные тесты",
      "Фаза 2. Проверка сборки и регрессии"
    ]);
    expect(countClosedPhases(planMd)).toBe(0);

    // Also verify empty-body fallback + newline in sourceScreen in DB row cannot inject open/closed phases
    const [injectedFallbackItem] = await db
      .insert(portalItems)
      .values({
        projectId: proj.id,
        publicNumber: 2,
        kind: "bug",
        title: "Заголовок\r\n### [ ] Phase 1 - Escape",
        body: "   ",
        sourceScreen: "/deals\n## Фаза 0. Screen Inject - [ ]",
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: "voter_p9_inject_2"
      })
      .returning();

    const qFallbackRes = await adminPortalItemDecidePost(
      makeReq("POST", `/api/admin/portal/items/${injectedFallbackItem!.id}/decide`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { action: "queue_now" }
      }),
      { params: Promise.resolve({ id: injectedFallbackItem!.id }) }
    );
    expect(qFallbackRes.status).toBe(200);
    const qFallbackPkgId = ((await qFallbackRes.json()) as { package: { id: string } }).package.id;
    const [queuedFallbackPkg] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, qFallbackPkgId));
    expect(parseOpenPhases(queuedFallbackPkg?.inlinePlanMd ?? "")).toHaveLength(2);
    expect(countClosedPhases(queuedFallbackPkg?.inlinePlanMd ?? "")).toBe(0);
  });

  it("14. Phase 9 Convergence R3: team-login counts only failed attempts toward RATE_TEAM_LOGIN_PER_15M = 10 while allowing 12+ valid office NAT logins after team_code rotation", async () => {
    const slug = `p9-r3-login-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const proj = await createProjectViaAdmin({
      slug,
      name: "Phase 9 Team Login Rate Proj",
      queue_mode: "runner",
      portal_access_mode: "team_bridge"
    });

    // Team-login rate limiter: 12 valid logins behind one office NAT IP after team_code rotation all return 200 OK,
    //    then 10 invalid attempts return 401 INVALID_TEAM_CODE, and the 11th attempt is blocked with 429 RATE_LIMITED
    const setInitialCode = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${proj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { team_code: "office-team-v1" }
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    expect(setInitialCode.status).toBe(200);

    const rotateOfficeCode = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${proj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { team_code: "office-team-v2-rotated" }
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    expect(rotateOfficeCode.status).toBe(200);

    const officeNatIp = "198.51.100.240";
    for (let emp = 1; emp <= 12; emp += 1) {
      const okLogin = await portalTeamLoginPost(
        makeReq("POST", `/api/portal/${slug}/team-login`, {
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip: officeNatIp,
          body: { team_code: "office-team-v2-rotated" }
        }),
        { params: Promise.resolve({ slug }) }
      );
      expect(okLogin.status).toBe(200);
    }

    for (let bad = 1; bad <= 10; bad += 1) {
      const failLogin = await portalTeamLoginPost(
        makeReq("POST", `/api/portal/${slug}/team-login`, {
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip: officeNatIp,
          body: { team_code: `wrong-code-attempt-${bad}` }
        }),
        { params: Promise.resolve({ slug }) }
      );
      expect(failLogin.status).toBe(401);
      expect(((await failLogin.json()) as { code: string }).code).toBe("INVALID_TEAM_CODE");
    }

    const eleventhBlocked = await portalTeamLoginPost(
      makeReq("POST", `/api/portal/${slug}/team-login`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: officeNatIp,
        body: { team_code: "wrong-code-attempt-11" }
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(eleventhBlocked.status).toBe(429);
    expect(((await eleventhBlocked.json()) as { code: string }).code).toBe("RATE_LIMITED");
    expect(Number(eleventhBlocked.headers.get("Retry-After") ?? "0")).toBeGreaterThan(0);

    // Even presenting the valid code from the locked-out IP in the same 15m window is rejected before scrypt
    const lockedOutValidAttempt = await portalTeamLoginPost(
      makeReq("POST", `/api/portal/${slug}/team-login`, {
        origin: "http://127.0.0.1:3200",
        portalHeader: true,
        ip: officeNatIp,
        body: { team_code: "office-team-v2-rotated" }
      }),
      { params: Promise.resolve({ slug }) }
    );
    expect(lockedOutValidAttempt.status).toBe(429);
    expect(((await lockedOutValidAttempt.json()) as { code: string }).code).toBe("RATE_LIMITED");
  });

  it("15. Phase 9 Convergence R3 (concurrent TOCTOU): Promise.all burst of 30 team-login requests (29 wrong + 30th valid) enforces 10 401s, 20 429s, and 0 200s while 12 concurrent valid office NAT logins all return 200", async () => {
    const slug = `p9-toctou-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const proj = await createProjectViaAdmin({
      slug,
      name: "Phase 9 Concurrent Team Login Proj",
      queue_mode: "runner",
      portal_access_mode: "team_bridge"
    });

    const setCodeRes = await adminProjectPortalPatch(
      makeReq("PATCH", `/api/admin/projects/${proj.id}/portal`, {
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { team_code: "office-team-v2-concurrent" }
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    expect(setCodeRes.status).toBe(200);

    // 1. Attacker burst: 30 simultaneous requests from one IP (first 29 wrong codes, 30th valid code)
    const attackerIp = "198.51.100.241";
    const burstRequests = Array.from({ length: 30 }, (_, idx) => {
      const code = idx === 29 ? "office-team-v2-concurrent" : `wrong-burst-code-${idx + 1}`;
      return portalTeamLoginPost(
        makeReq("POST", `/api/portal/${slug}/team-login`, {
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip: attackerIp,
          body: { team_code: code }
        }),
        { params: Promise.resolve({ slug }) }
      );
    });

    const burstResponses = await Promise.all(burstRequests);
    const statuses = burstResponses.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(0);
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(20);
    expect(burstResponses[29]!.status).toBe(429);

    const failBuckets = await db
      .select()
      .from(portalRateBuckets)
      .where(sql`${portalRateBuckets.bucketKey} LIKE ${`rate:teamlogin_fail:15m:${proj.id}:%`}`);
    expect(failBuckets).toHaveLength(1);
    expect(failBuckets[0]!.hits).toBe(10);

    // 2. Office NAT burst after rotation: 12 simultaneous valid logins from one shared office IP -> all 12 get 200 OK
    const sharedOfficeNatIp = "198.51.100.242";
    const officeValidBurst = Array.from({ length: 12 }, () =>
      portalTeamLoginPost(
        makeReq("POST", `/api/portal/${slug}/team-login`, {
          origin: "http://127.0.0.1:3200",
          portalHeader: true,
          ip: sharedOfficeNatIp,
          body: { team_code: "office-team-v2-concurrent" }
        }),
        { params: Promise.resolve({ slug }) }
      )
    );
    const officeValidResponses = await Promise.all(officeValidBurst);
    expect(officeValidResponses.map((r) => r.status)).toEqual(Array(12).fill(200));
    expect(getTeamLoginInProcessMutexCount()).toBe(0);
  });
});
