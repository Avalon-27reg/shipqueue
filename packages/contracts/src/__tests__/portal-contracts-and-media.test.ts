import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MANUAL_PACKAGE_TRANSITIONS,
  MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS,
  PACKAGE_RUN_STATUSES,
  canManualPackageTransition,
  classifySqlMigrations,
  computeQueuePositions,
  countClosedPhases,
  derivePortalBucket,
  detectPersonalData,
  hashTicketJti,
  importPackageItemSchema,
  markPhaseCompleted,
  maskPersonalData,
  parseOpenPhases,
  sanitizeImageBuffer,
  sanitizeSourceScreen,
  signPortalBridgeTicket,
  toPublicPackageDto,
  toPublicPortalItemDto,
  toPublicPortalProjectDto,
  toPublicProjectDto,
  toPublicRoadmapCardDto,
  verifyPortalBridgeTicket,
  type PackageRunStatus,
  type PortalBucket
} from "../index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");

// Helper: CRC-32 for building valid synthetic PNG test fixtures
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBytes, Buffer.from(data), crcBuf]);
}

function buildSyntheticPng(extraChunks: Array<{ type: string; data: Uint8Array }> = [], tail?: Buffer): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0); // width = 1
  ihdrData.writeUInt32BE(1, 4); // height = 1
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // color type RGB
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const idatData = Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
  const parts = [
    sig,
    makePngChunk("IHDR", ihdrData),
    ...extraChunks.map((c) => makePngChunk(c.type, c.data)),
    makePngChunk("IDAT", idatData),
    makePngChunk("IEND", Buffer.alloc(0))
  ];
  if (tail) parts.push(tail);
  return Buffer.concat(parts);
}

function makeJpegSegment(marker: number, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = marker;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, Buffer.from(payload)]);
}

function makeWebpChunk(fourcc: string, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, "ascii");
  header.writeUInt32LE(payload.length, 4);
  const pad = payload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  return Buffer.concat([header, Buffer.from(payload), pad]);
}

function buildSyntheticWebp(chunks: Array<{ fourcc: string; payload: Uint8Array }>, tail?: Buffer): Buffer {
  const body = Buffer.concat(chunks.map((c) => makeWebpChunk(c.fourcc, c.payload)));
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, 4, "ascii");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WEBP", 8, 4, "ascii");
  return tail ? Buffer.concat([header, body, tail]) : Buffer.concat([header, body]);
}

describe("Migration 0007 additive DDL allowlist verification", () => {
  it("passes classifySqlMigrations as safe expand-only transactional SQL", () => {
    const migrationPath = path.join(
      REPO_ROOT,
      "packages/db/migrations/0007_portal_ideas_bugs_and_roadmap.sql"
    );
    expect(fs.existsSync(migrationPath)).toBe(true);
    const sqlContent = fs.readFileSync(migrationPath, "utf8");

    const result = classifySqlMigrations([
      { path: "packages/db/migrations/0007_portal_ideas_bugs_and_roadmap.sql", sql: sqlContent }
    ]);

    expect(result.reasons).toEqual([]);
    expect(result.safe).toBe(true);
    expect(result.has_contract_migration).toBe(false);
    expect(result.destructive_gate).toBe(false);
    expect(result.requires_no_tx).toBe(false);
    expect(result.tx_files).toEqual([
      "packages/db/migrations/0007_portal_ideas_bugs_and_roadmap.sql"
    ]);
    expect(sqlContent).not.toMatch(/\bCONCURRENTLY\b/i);
    expect(sqlContent).not.toMatch(/^\s*(?:UPDATE|DROP)\b/im);
  });
});

describe("phase-parser shared in @shipqueue/contracts", () => {
  it("parses open and closed Russian and English phases and marks completion", () => {
    const md = [
      "# Plan",
      "## Фаза 1. База данных - `[x]`",
      "## Фаза 2. Портал и API - `[ ]`",
      "### Phase 3. UI polish - [ ]"
    ].join("\n");

    expect(countClosedPhases(md)).toBe(1);
    const open = parseOpenPhases(md);
    expect(open).toHaveLength(2);
    expect(open[0]?.index).toBe(2);
    expect(open[0]?.title).toBe("Фаза 2. Портал и API");
    expect(open[1]?.index).toBe(3);

    const updated = markPhaseCompleted(md, open[0]!);
    expect(updated).toContain("## Фаза 2. Портал и API - `[x]`");
    expect(countClosedPhases(updated)).toBe(2);
    expect(parseOpenPhases(updated)).toHaveLength(1);
  });
});

describe("importPackageItemSchema public card fields", () => {
  it("accepts optional public_title and public_summary and validates bounds", () => {
    const withPublic = importPackageItemSchema.safeParse({
      key: "PKG-10",
      title: "Internal title",
      plan_path: "plans/pkg-10.md",
      public_title: "Export deals to CSV",
      public_summary: "Adds one-click CSV export on the deals page."
    });
    expect(withPublic.success).toBe(true);

    const withoutPublic = importPackageItemSchema.safeParse({
      key: "PKG-11",
      title: "Internal title",
      plan_path: "plans/pkg-11.md"
    });
    expect(withoutPublic.success).toBe(true);

    const tooLongTitle = importPackageItemSchema.safeParse({
      key: "PKG-12",
      title: "Internal",
      plan_path: "plans/pkg-12.md",
      public_title: "x".repeat(161)
    });
    expect(tooLongTitle.success).toBe(false);

    const emptyTitle = importPackageItemSchema.safeParse({
      key: "PKG-13",
      title: "Internal",
      plan_path: "plans/pkg-13.md",
      public_title: "   "
    });
    expect(emptyTitle.success).toBe(false);

    const tooLongSummary = importPackageItemSchema.safeParse({
      key: "PKG-14",
      title: "Internal",
      plan_path: "plans/pkg-14.md",
      public_summary: "y".repeat(1001)
    });
    expect(tooLongSummary.success).toBe(false);
  });
});

describe("portal-schema: buckets, queue positions, transitions, source screen, DTOs", () => {
  it("exhaustively maps all 26 PackageRunStatus values via derivePortalBucket", () => {
    const expectedMap: Record<PackageRunStatus, PortalBucket> = {
      DRAFT: "hidden",
      CANCELLED: "hidden",
      QUEUED: "next",
      AUDITING: "now",
      AWAITING_OWNER_INPUT: "now",
      EXECUTING: "now",
      VERIFYING: "now",
      PREMERGE: "now",
      READY_FOR_STAGING: "now",
      STAGING: "now",
      AWAITING_ACCEPTANCE: "now",
      REVISION_QUEUED: "now",
      AWAITING_OWNER_MIGRATION: "now",
      SHIPPING: "now",
      WAITING_QUOTA: "now",
      WAITING_SCOPE: "now",
      SHIPPED: "done",
      PAUSED: "paused",
      PAUSED_BUDGET: "paused",
      PAUSED_RECOVERY: "paused",
      CONFLICT_BLOCKED: "paused",
      NEEDS_RESCOPE: "paused",
      SHIP_LOCK_BUSY: "paused",
      DEPLOY_UNKNOWN: "paused",
      BLOCKED: "paused",
      FAILED: "paused"
    };

    expect(Object.keys(expectedMap)).toHaveLength(PACKAGE_RUN_STATUSES.length);
    for (const status of PACKAGE_RUN_STATUSES) {
      expect(derivePortalBucket(status)).toBe(expectedMap[status]);
    }

    expect(derivePortalBucket("SHIPPED", { isPendingSelfUpdate: false })).toBe("done");
    expect(derivePortalBucket("SHIPPED", { isPendingSelfUpdate: true })).toBe("now");
    expect(derivePortalBucket("SHIPPED", null)).toBe("now");
    expect(derivePortalBucket("SHIPPED", "2026-12-31T10:00:00.000Z")).toBe("done");
    expect(derivePortalBucket("SHIPPED", new Date("2026-12-31T10:00:00.000Z"))).toBe("done");
    expect(derivePortalBucket("SHIPPED", { shippedAt: null })).toBe("now");
    expect(derivePortalBucket("SHIPPED", { shippedAt: "2026-12-31T10:00:00.000Z" })).toBe("done");
    expect(
      derivePortalBucket("SHIPPED", { isPendingSelfUpdate: false, shippedAt: null })
    ).toBe("now");
    expect(
      derivePortalBucket("SHIPPED", {
        isPendingSelfUpdate: true,
        shippedAt: "2026-12-31T10:00:00.000Z"
      })
    ).toBe("now");
    expect(
      derivePortalBucket("SHIPPED", {
        isPendingSelfUpdate: false,
        shippedAt: "2026-12-31T10:00:00.000Z"
      })
    ).toBe("done");
  });

  it("computes deterministic 1-based queue positions by priority_score DESC, created_at ASC, key ASC", () => {
    const ordered = computeQueuePositions([
      { id: "id-3", key: "PKG-B", priority_score: 10, created_at: "2026-12-20T10:00:00.000Z" },
      { id: "id-1", key: "PKG-A", priority_score: 10, created_at: "2026-12-20T10:00:00.000Z" },
      { id: "id-4", key: "PKG-Z", priority_score: 50, created_at: "2026-12-25T10:00:00.000Z" },
      { id: "id-2", key: "PKG-C", priority_score: 10, created_at: "2026-12-19T10:00:00.000Z" }
    ]);

    expect(ordered.map((x) => [x.key, x.queue_position])).toEqual([
      ["PKG-Z", 1],
      ["PKG-C", 2],
      ["PKG-A", 3],
      ["PKG-B", 4]
    ]);
  });

  it("defines MANUAL_PACKAGE_TRANSITIONS for manual queue lifecycle", () => {
    expect(canManualPackageTransition("DRAFT", "QUEUED")).toBe(true);
    expect(canManualPackageTransition("QUEUED", "EXECUTING")).toBe(true);
    expect(canManualPackageTransition("EXECUTING", "SHIPPED")).toBe(true);
    expect(canManualPackageTransition("QUEUED", "PAUSED")).toBe(true);
    expect(canManualPackageTransition("PAUSED", "QUEUED")).toBe(true);
    expect(canManualPackageTransition("EXECUTING", "CANCELLED")).toBe(true);
    expect(MANUAL_PACKAGE_TRANSITIONS.SHIPPED).toEqual([]);
    expect(MANUAL_PACKAGE_TRANSITIONS.CANCELLED).toEqual([]);
    expect(canManualPackageTransition("SHIPPED", "QUEUED")).toBe(false);
  });

  it("sanitizes source_screen and rejects open redirects, schemes, and CRLF", () => {
    expect(sanitizeSourceScreen("/deals")).toBe("/deals");
    expect(sanitizeSourceScreen("/deals/123?token=secret#top")).toBe("/deals/123");
    expect(sanitizeSourceScreen("  //deals///list  ")).toBeNull();
    expect(sanitizeSourceScreen("https://evil.example.com/deals")).toBeNull();
    expect(sanitizeSourceScreen("javascript:alert(1)")).toBeNull();
    expect(sanitizeSourceScreen("data:text/html,<h1>x</h1>")).toBeNull();
    expect(sanitizeSourceScreen("/deals\r\nSet-Cookie: a=1")).toBeNull();
    expect(sanitizeSourceScreen("/deals/../../etc/passwd")).toBeNull();
    expect(sanitizeSourceScreen("   ")).toBeNull();
    expect(sanitizeSourceScreen(null)).toBeNull();
  });

  it("strictly allowlists portal DTOs and never leaks hashes or secrets", () => {
    const now = new Date("2026-12-26T00:00:00.000Z");

    const projDto = toPublicProjectDto({
      id: "11111111-1111-4111-8111-111111111111",
      slug: "acme-crm",
      name: "Acme CRM",
      stage_url_template: null,
      active_staging_run_id: null,
      last_event_seq: 1,
      queue_mode: "manual",
      portal_access_mode: "team_bridge",
      portal_auto_publish_cards: true,
      portal_tagline: "Product roadmap",
      portal_team_code_hash: "secret-hash-must-not-leak",
      bridge_secret: "secret-bridge-must-not-leak",
      created_at: now
    });
    expect(projDto.queue_mode).toBe("manual");
    expect(projDto.portal_access_mode).toBe("team_bridge");
    expect("portal_team_code_hash" in projDto).toBe(false);
    expect("bridge_secret" in projDto).toBe(false);

    const portalProj = toPublicPortalProjectDto({
      id: "11111111-1111-4111-8111-111111111111",
      slug: "acme-crm",
      name: "Acme CRM",
      queue_mode: "runner",
      portal_access_mode: "public",
      portal_tagline: "Ideas & Bugs",
      portal_team_code_hash: "hidden",
      bridge_secret: "hidden",
      stage_url_template: "https://internal.example.com"
    });
    expect(Object.keys(portalProj).sort()).toEqual([
      "id",
      "name",
      "portal_access_mode",
      "portal_tagline",
      "queue_mode",
      "slug"
    ]);

    const pkgDto = toPublicPackageDto({
      id: "22222222-2222-4222-8222-222222222222",
      project_id: "11111111-1111-4111-8111-111111111111",
      key: "PKG-01",
      title: "Internal",
      plan_path: "plans/p1.md",
      status: "SHIPPED",
      priority_score: 5,
      destructive_gate: false,
      draft_public_title: "Draft title",
      published_public_title: "Public title",
      shipped_at: now,
      created_at: now,
      updated_at: now
    });
    expect(pkgDto.published_public_title).toBe("Public title");
    expect(pkgDto.shipped_at).toBe(now.toISOString());

    const roadmapCard = toPublicRoadmapCardDto({
      id: "22222222-2222-4222-8222-222222222222",
      title: "Public title",
      summary: "Public summary",
      bucket: "done",
      queue_position: null,
      waiting_on_dependency: false,
      shipped_at: now,
      published_at: now,
      linked_items_count: 2,
      plan_path: "plans/secret.md",
      draft_public_title: "Unpublished draft",
      key: "auto-incident-123"
    });
    expect("plan_path" in roadmapCard).toBe(false);
    expect("draft_public_title" in roadmapCard).toBe(false);
    expect("key" in roadmapCard).toBe(false);

    const portalItem = toPublicPortalItemDto({
      id: "33333333-3333-4333-8333-333333333333",
      public_number: 7,
      kind: "idea",
      title: "Dark mode",
      body: "Add dark theme",
      source_screen: "/settings",
      source_version: "v12",
      severity: null,
      visibility: "public",
      moderation_status: "approved_public",
      decision_note: null,
      duplicate_of_item_id: null,
      linked_package_id: null,
      author_voter_hash: "hash-must-not-leak",
      author_display_label: "Manager",
      votes_count: 3,
      viewer_has_voted: true,
      viewer_is_author: false,
      attachments: [],
      created_at: now,
      updated_at: now
    });
    expect("author_voter_hash" in portalItem).toBe(false);
    expect(portalItem.public_number).toBe(7);
  });
});

describe("PiiGuard: detectPersonalData & maskPersonalData", () => {
  it("detects and masks phone numbers, emails, SNILS, and Russian passport numbers", () => {
    const phoneInput = "Позвоните клиенту +7 (900) 000-00-00 срочно";
    const phoneDetect = detectPersonalData(phoneInput);
    expect(phoneDetect.hasPii).toBe(true);
    expect(phoneDetect.kinds).toContain("phone");
    const phoneMasked = maskPersonalData(phoneInput);
    expect(phoneMasked.masked).toBe("Позвоните клиенту [ТЕЛЕФОН СКРЫТ] срочно");

    const altPhones = maskPersonalData(
      "Тел: 8 (912) 345-67-89, 8 (495) 123-45-67, 8-900-123-4567, +7 (812) 555-01-99, 89991112233 и +1-555-234-5678"
    );
    expect(altPhones.hasPii).toBe(true);
    expect(altPhones.masked).not.toContain("912");
    expect(altPhones.masked).not.toContain("495");
    expect(altPhones.masked).not.toContain("123-4567");
    expect(altPhones.masked).not.toContain("812");
    expect(altPhones.masked).not.toContain("89991112233");
    expect(altPhones.masked).not.toContain("555-234-5678");

    const emailMasked = maskPersonalData("Напишите на ivan.petrov@example.com пожалуйста");
    expect(emailMasked.hasPii).toBe(true);
    expect(emailMasked.kinds).toEqual(["email"]);
    expect(emailMasked.masked).toBe("Напишите на [EMAIL СКРЫТ] пожалуйста");

    const snilsMasked = maskPersonalData(
      "СНИЛС клиента 112-233-445 95 и 112-233-445-95, а также СНИЛС 123-456-789-01 не сохраняется"
    );
    expect(snilsMasked.hasPii).toBe(true);
    expect(snilsMasked.kinds).toContain("snils");
    expect(snilsMasked.masked).toContain("[СНИЛС СКРЫТ]");
    expect(snilsMasked.masked).not.toContain("112-233-445 95");
    expect(snilsMasked.masked).not.toContain("112-233-445-95");
    expect(snilsMasked.masked).not.toContain("123-456-789-01");

    const passportMasked = maskPersonalData("Ошибка при вводе паспорт 4510 123456 и 45 10 654321");
    expect(passportMasked.hasPii).toBe(true);
    expect(passportMasked.kinds).toContain("passport");
    expect(passportMasked.masked).not.toContain("123456");
    expect(passportMasked.masked).not.toContain("654321");
  });

  it("produces zero false positives on stack traces, UUIDs, Unix timestamps, 40-char SHAs, and non-SNILS hyphenated/bare numeric IDs", () => {
    const technicalTexts = [
      "TypeError at apps/web/src/app.ts:1234:56 (renderDeals)",
      "Request failed at Unix timestamp 1766647641 (ms: 1766647641123)",
      "Correlation UUID 550e8400-e29b-41d4-a716-446655440000",
      "Commit SHA 0123456789abcdef0123456789abcdef01234567 and numeric SHA 7900123456789012345678901234567890123456",
      "Package @shipqueue/contracts version 0.1.0 on 2026-12-26T12:34:56Z",
      "Invoice reference 123-456-789-01 and bare numeric order ID 70001234567"
    ];

    for (const text of technicalTexts) {
      const detected = detectPersonalData(text);
      expect(detected.hasPii, `Unexpected PII match in: ${text}`).toBe(false);
      expect(detected.matches).toEqual([]);
      const masked = maskPersonalData(text);
      expect(masked.masked).toBe(text);
      expect(masked.replacementsCount).toBe(0);
    }
  });
});

describe("sanitizeImageBuffer: structural allowlist sanitizer for PNG, JPEG, WebP", () => {
  it("strips PNG EXIF/tEXt chunks and truncates polyglot tail after first IEND", () => {
    const pngWithExifAndTail = buildSyntheticPng(
      [
        { type: "eXIf", data: Buffer.from("Exif\0\0GPS_SECRET_COORDS", "ascii") },
        { type: "tEXt", data: Buffer.from("Comment\0SecretAuthor", "ascii") },
        { type: "sRGB", data: Buffer.from([0x00]) }
      ],
      Buffer.from("<script>alert(1)</script>", "utf8")
    );

    const res = sanitizeImageBuffer(pngWithExifAndTail);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.mimeType).toBe("image/png");
    expect(res.strippedMetadata).toBe(true);
    expect(res.sizeBytes).toBe(res.bytes.length);
    const outBuf = Buffer.from(res.bytes);
    expect(outBuf.includes(Buffer.from("eXIf"))).toBe(false);
    expect(outBuf.includes(Buffer.from("GPS_SECRET_COORDS"))).toBe(false);
    expect(outBuf.includes(Buffer.from("tEXt"))).toBe(false);
    expect(outBuf.includes(Buffer.from("<script>"))).toBe(false);
    expect(outBuf.includes(Buffer.from("sRGB"))).toBe(true);
    expect(outBuf.includes(Buffer.from("IDAT"))).toBe(true);
    expect(outBuf.subarray(outBuf.length - 8, outBuf.length - 4).toString("ascii")).toBe("IEND");

    // Idempotent second pass
    const second = sanitizeImageBuffer(res.bytes);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.strippedMetadata).toBe(false);
      expect(second.sha256).toBe(res.sha256);
    }
  });

  it("sanitizes progressive JPEG: keeps base 16-byte APP0 JFIF & 12-byte-payload APP14 Adobe, all SOS scans, strips EXIF/COM/thumbnail/tail", () => {
    const soi = Buffer.from([0xff, 0xd8]);
    // Base 16-byte APP0 JFIF (length field = 16 -> 14 payload bytes, Xthumb=0, Ythumb=0)
    const baseApp0Payload = Buffer.from([
      0x4a, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
      0x01, 0x01, // version 1.1
      0x00, // units
      0x00, 0x01, // Xdensity
      0x00, 0x01, // Ydensity
      0x00, 0x00 // Xthumb=0, Ythumb=0
    ]);
    // APP0 with embedded thumbnail (must be stripped)
    const thumbApp0Payload = Buffer.concat([
      Buffer.from([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01]),
      Buffer.from([0xaa, 0xbb, 0xcc])
    ]);
    // APP1 EXIF GPS (must be stripped)
    const app1Exif = Buffer.from("Exif\0\0GPS_COORDINATES_55N_37E", "ascii");
    // APP14 Adobe (12-byte payload, length field = 14)
    const app14Adobe = Buffer.from([
      0x41, 0x64, 0x6f, 0x62, 0x65, // "Adobe"
      0x00, 0x64, // version
      0x00, 0x00, // flags0
      0x00, 0x00, // flags1
      0x01 // color transform
    ]);
    const comment = Buffer.from("CONFIDENTIAL_COMMENT", "ascii");
    const dqtPayload = Buffer.alloc(65, 1);
    // SOF2 progressive frame (1x1, 1 component)
    const sof2Payload = Buffer.from([
      0x08, // precision
      0x00, 0x01, // height = 1
      0x00, 0x01, // width = 1
      0x01, // 1 component
      0x01, 0x11, 0x00
    ]);
    const dhtPayload = Buffer.from([0x00, ...new Array(16).fill(0)]);
    const driSegment = makeJpegSegment(0xdd, Buffer.from([0x00, 0x04])); // DRI restart interval = 4
    const sos1Header = Buffer.from([0x01, 0x01, 0x00, 0x00, 0x00, 0x00]);
    // Byte-stuffed FF 00 + RST0 + fill-prefixed RST1 + RST7 inside scan
    const sos1Entropy = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xff, 0xd1, 0x77, 0xff, 0xd7, 0x88]);
    const sos2Header = Buffer.from([0x01, 0x01, 0x00, 0x01, 0x3f, 0x00]);
    const sos2Entropy = Buffer.from([0x78, 0x9a, 0xff, 0x00, 0xbc]);
    const eoi = Buffer.from([0xff, 0xd9]);
    const tail = Buffer.from("POLYGLOT_TAIL_AFTER_EOI", "ascii");

    const jpeg = Buffer.concat([
      soi,
      makeJpegSegment(0xe0, baseApp0Payload),
      makeJpegSegment(0xe0, thumbApp0Payload),
      makeJpegSegment(0xe1, app1Exif),
      makeJpegSegment(0xee, app14Adobe),
      makeJpegSegment(0xfe, comment),
      makeJpegSegment(0xdb, dqtPayload),
      makeJpegSegment(0xc2, sof2Payload),
      makeJpegSegment(0xc4, dhtPayload),
      driSegment,
      makeJpegSegment(0xda, sos1Header),
      sos1Entropy,
      makeJpegSegment(0xda, sos2Header),
      sos2Entropy,
      eoi,
      tail
    ]);

    const res = sanitizeImageBuffer(jpeg);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.mimeType).toBe("image/jpeg");
    expect(res.strippedMetadata).toBe(true);
    const out = Buffer.from(res.bytes);
    expect(out.includes(Buffer.from("JFIF\0"))).toBe(true);
    expect(out.includes(Buffer.from("Adobe"))).toBe(true);
    expect(out.includes(driSegment)).toBe(true);
    expect(out.includes(Buffer.from("GPS_COORDINATES"))).toBe(false);
    expect(out.includes(Buffer.from("CONFIDENTIAL_COMMENT"))).toBe(false);
    expect(out.includes(Buffer.from("POLYGLOT_TAIL"))).toBe(false);
    expect(out.includes(sos1Entropy)).toBe(true);
    expect(out.includes(sos2Entropy)).toBe(true);
    expect(out[out.length - 2]).toBe(0xff);
    expect(out[out.length - 1]).toBe(0xd9);

    // Malformed DRI segment (length != 4) must be rejected as CORRUPT_IMAGE
    const badDriJpeg = Buffer.concat([
      soi,
      makeJpegSegment(0xc0, sof2Payload),
      makeJpegSegment(0xdd, Buffer.from([0x00, 0x04, 0x00])), // length = 5 != 4
      makeJpegSegment(0xda, sos1Header),
      Buffer.from([0x12, 0x34]),
      eoi
    ]);
    const badDriRes = sanitizeImageBuffer(badDriJpeg);
    expect(badDriRes.ok).toBe(false);
    if (!badDriRes.ok) expect(badDriRes.code).toBe("CORRUPT_IMAGE");
  });

  it("sanitizes animated WebP (VP8X + ANIM + ANMF), strips metadata inside ANMF, and rejects oversized VP8X / corrupt ANMF", () => {
    const vp8xAnim = Buffer.from([
      0x02 | 0x08 | 0x04, 0x00, 0x00, 0x00,
      0x0f, 0x00, 0x00, // width = 16
      0x0f, 0x00, 0x00 // height = 16
    ]);
    const animPayload = Buffer.alloc(6, 0);
    const anmfHeader = Buffer.alloc(16, 0);
    const frameVp8l = Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00]); // odd length (5)
    const smuggledExif = Buffer.from("SMUGGLED_ANMF_EXIF", "ascii");
    const anmfPayload = Buffer.concat([
      anmfHeader,
      makeWebpChunk("VP8L", frameVp8l),
      makeWebpChunk("EXIF", smuggledExif)
    ]);

    const animWebp = buildSyntheticWebp([
      { fourcc: "VP8X", payload: vp8xAnim },
      { fourcc: "ANIM", payload: animPayload },
      { fourcc: "ANMF", payload: anmfPayload }
    ]);

    const res = sanitizeImageBuffer(animWebp);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const out = Buffer.from(res.bytes);
    expect(res.strippedMetadata).toBe(true);
    expect(out.readUInt32LE(4)).toBe(out.length - 8);
    expect(out[20]).toBe(0x02); // Animation bit preserved, EXIF/XMP cleared
    expect(out.includes(Buffer.from("ANMF"))).toBe(true);
    expect(out.includes(Buffer.from("VP8L"))).toBe(true);
    expect(out.includes(Buffer.from("SMUGGLED_ANMF_EXIF"))).toBe(false);

    // Oversized VP8X canvas (> 16384) rejected
    const hugeVp8x = Buffer.from([
      0x00, 0x00, 0x00, 0x00,
      0x00, 0x40, 0x00, // width - 1 = 16384 -> width = 16385
      0x00, 0x00, 0x00
    ]);
    const hugeWebp = buildSyntheticWebp([
      { fourcc: "VP8X", payload: hugeVp8x },
      { fourcc: "VP8L", payload: frameVp8l }
    ]);
    const hugeRes = sanitizeImageBuffer(hugeWebp);
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) expect(hugeRes.code).toBe("CORRUPT_IMAGE");

    // ANMF without valid VP8/VP8L bitstream sub-chunk rejected
    const emptyAnmfWebp = buildSyntheticWebp([
      { fourcc: "VP8X", payload: vp8xAnim },
      { fourcc: "ANIM", payload: animPayload },
      { fourcc: "ANMF", payload: Buffer.concat([anmfHeader, makeWebpChunk("EXIF", smuggledExif)]) }
    ]);
    const emptyAnmfRes = sanitizeImageBuffer(emptyAnmfWebp);
    expect(emptyAnmfRes.ok).toBe(false);
    if (!emptyAnmfRes.ok) expect(emptyAnmfRes.code).toBe("CORRUPT_IMAGE");
  });

  it("sanitizes WebP (RFC 9649): strips EXIF & XMP, clears VP8X bits 0x08|0x04, preserves even padding and recalculates RIFF size", () => {
    // VP8X payload: 10 bytes. Flags = 0x10 (Alpha) | 0x08 (EXIF) | 0x04 (XMP) = 0x1C
    const vp8xPayload = Buffer.from([
      0x1c, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, // width - 1 = 0 -> width 1
      0x00, 0x00, 0x00 // height - 1 = 0 -> height 1
    ]);
    // Odd-length ALPH payload (3 bytes) to verify RFC 9649 even padding
    const alphPayload = Buffer.from([0x00, 0xff, 0xee]);
    const vp8Payload = Buffer.from([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00]);
    const exifPayload = Buffer.from("EXIF_GPS_SECRET", "ascii");
    const xmpPayload = Buffer.from("<x:xmpmeta>SECRET_XMP</x:xmpmeta>", "ascii");

    const webp = buildSyntheticWebp(
      [
        { fourcc: "VP8X", payload: vp8xPayload },
        { fourcc: "ALPH", payload: alphPayload },
        { fourcc: "VP8 ", payload: vp8Payload },
        { fourcc: "EXIF", payload: exifPayload },
        { fourcc: "XMP ", payload: xmpPayload }
      ],
      Buffer.from("TRAILING_JUNK", "ascii")
    );

    const res = sanitizeImageBuffer(webp);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.mimeType).toBe("image/webp");
    expect(res.strippedMetadata).toBe(true);
    const out = Buffer.from(res.bytes);
    expect(out.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(out.subarray(8, 12).toString("ascii")).toBe("WEBP");
    // Recalculated uint32LE RIFF size must match output.length - 8
    expect(out.readUInt32LE(4)).toBe(out.length - 8);
    // VP8X flags at offset 12 (chunk header) + 8 = 20: bits 0x08 | 0x04 cleared, 0x10 preserved
    expect(out.subarray(12, 16).toString("ascii")).toBe("VP8X");
    expect(out[20]).toBe(0x10);
    // EXIF, XMP, and trailing junk removed
    expect(out.includes(Buffer.from("EXIF"))).toBe(false);
    expect(out.includes(Buffer.from("XMP "))).toBe(false);
    expect(out.includes(Buffer.from("SECRET_XMP"))).toBe(false);
    expect(out.includes(Buffer.from("TRAILING_JUNK"))).toBe(false);
    // Odd-length ALPH chunk followed by 0x00 padding byte before VP8
    const alphPos = out.indexOf(Buffer.from("ALPH"));
    expect(alphPos).toBeGreaterThan(0);
    expect(out.readUInt32LE(alphPos + 4)).toBe(3);
    expect(out[alphPos + 8 + 3]).toBe(0x00);
    expect(out.subarray(alphPos + 8 + 4, alphPos + 8 + 8).toString("ascii")).toBe("VP8 ");
  });

  it("rejects SVG, HTML, GIF, empty, oversized, and corrupted buffers", () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgRes = sanitizeImageBuffer(svg);
    expect(svgRes.ok).toBe(false);
    if (!svgRes.ok) expect(svgRes.code).toBe("UNSUPPORTED_IMAGE_FORMAT");

    const htmlRes = sanitizeImageBuffer(Buffer.from("<!doctype html><html><body>hi</body></html>"));
    expect(htmlRes.ok).toBe(false);
    if (!htmlRes.ok) expect(htmlRes.code).toBe("UNSUPPORTED_IMAGE_FORMAT");

    const gifRes = sanitizeImageBuffer(Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;"));
    expect(gifRes.ok).toBe(false);
    if (!gifRes.ok) expect(gifRes.code).toBe("UNSUPPORTED_IMAGE_FORMAT");

    const emptyRes = sanitizeImageBuffer(Buffer.alloc(0));
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.code).toBe("IMAGE_EMPTY");

    const bigRes = sanitizeImageBuffer(Buffer.alloc(3 * 1024 * 1024 + 1));
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.code).toBe("IMAGE_TOO_LARGE");

    const corruptPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const corruptPngRes = sanitizeImageBuffer(corruptPng);
    expect(corruptPngRes.ok).toBe(false);
    if (!corruptPngRes.ok) expect(corruptPngRes.code).toBe("CORRUPT_IMAGE");

    const corruptJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x20, 0x08]);
    const corruptJpegRes = sanitizeImageBuffer(corruptJpeg);
    expect(corruptJpegRes.ok).toBe(false);
    if (!corruptJpegRes.ok) expect(corruptJpegRes.code).toBe("CORRUPT_IMAGE");

    const corruptWebp = Buffer.from("RIFF\x10\x00\x00\x00WEBPEXIF\x04\x00\x00\x00abcd", "ascii");
    const corruptWebpRes = sanitizeImageBuffer(corruptWebp);
    expect(corruptWebpRes.ok).toBe(false);
    if (!corruptWebpRes.ok) expect(corruptWebpRes.code).toBe("CORRUPT_IMAGE");

    // Duplicate PNG IHDR chunk must be rejected
    const dupIhdrData = Buffer.alloc(13);
    dupIhdrData.writeUInt32BE(1, 0);
    dupIhdrData.writeUInt32BE(1, 4);
    dupIhdrData[8] = 8;
    dupIhdrData[9] = 2;
    const dupIhdrPng = buildSyntheticPng([{ type: "IHDR", data: dupIhdrData }]);
    const dupIhdrRes = sanitizeImageBuffer(dupIhdrPng);
    expect(dupIhdrRes.ok).toBe(false);
    if (!dupIhdrRes.ok) expect(dupIhdrRes.code).toBe("CORRUPT_IMAGE");

    // JPEG with SOS before SOF must be rejected
    const sosBeforeSofJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      makeJpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x00, 0x00])),
      Buffer.from([0x12, 0x34, 0xff, 0xd9])
    ]);
    const sosBeforeSofRes = sanitizeImageBuffer(sosBeforeSofJpeg);
    expect(sosBeforeSofRes.ok).toBe(false);
    if (!sosBeforeSofRes.ok) expect(sosBeforeSofRes.code).toBe("CORRUPT_IMAGE");

    // Duplicate WebP VP8X chunk must be rejected
    const validVp8x = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    const dupVp8xWebp = buildSyntheticWebp([
      { fourcc: "VP8X", payload: validVp8x },
      { fourcc: "VP8X", payload: validVp8x },
      { fourcc: "VP8L", payload: Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00]) }
    ]);
    const dupVp8xRes = sanitizeImageBuffer(dupVp8xWebp);
    expect(dupVp8xRes.ok).toBe(false);
    if (!dupVp8xRes.ok) expect(dupVp8xRes.code).toBe("CORRUPT_IMAGE");
  });
});

describe("portal-bridge-token: HMAC-SHA256 signing and verification", () => {
  const secret = "bridge-secret-example-value-1234567890";
  const nowSec = 1_766_647_600;

  it("signs and verifies a ticket with TTL <= 300s and matches Node.js crypto HMAC-SHA256", () => {
    expect(MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS).toBe(300);

    const ticket = signPortalBridgeTicket(
      {
        slug: "acme-crm",
        actor_uid: "user-42",
        role_label: "Sales Manager",
        exp: nowSec + 300,
        jti: "jti-abc-12345678"
      },
      secret,
      { nowSeconds: nowSec }
    );

    // Cross-check HMAC-SHA256 against node:crypto
    const [encodedPayload, encodedSig] = ticket.split(".");
    expect(encodedPayload).toBeTruthy();
    expect(encodedSig).toBeTruthy();
    const expectedSig = crypto
      .createHmac("sha256", secret)
      .update(encodedPayload!)
      .digest("base64url");
    expect(encodedSig).toBe(expectedSig);

    const verified = verifyPortalBridgeTicket(ticket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec + 10
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload).toEqual({
        slug: "acme-crm",
        actor_uid: "user-42",
        role_label: "Sales Manager",
        exp: nowSec + 300,
        jti: "jti-abc-12345678"
      });
    }

    // hashTicketJti matches node:crypto sha256
    const expectedHash = crypto.createHash("sha256").update("jti-abc-12345678").digest("hex");
    expect(hashTicketJti("jti-abc-12345678")).toBe(expectedHash);
  });

  it("rejects expired tickets, TTL > 300s, wrong slug, and tampered signatures", () => {
    // Reject signing with TTL > 300s
    expect(() =>
      signPortalBridgeTicket(
        {
          slug: "acme-crm",
          actor_uid: "user-42",
          role_label: "Manager",
          exp: nowSec + 301,
          jti: "jti-too-long-ttl"
        },
        secret,
        { nowSeconds: nowSec }
      )
    ).toThrow();

    // Manually forge a ticket with TTL > 300s using the secret -> verify must still reject
    const longPayload = Buffer.from(
      JSON.stringify({
        slug: "acme-crm",
        actor_uid: "user-42",
        role_label: "Manager",
        exp: nowSec + 600,
        jti: "jti-forged-long"
      }),
      "utf8"
    ).toString("base64url");
    const longSig = crypto.createHmac("sha256", secret).update(longPayload).digest("base64url");
    const longRes = verifyPortalBridgeTicket(`${longPayload}.${longSig}`, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec
    });
    expect(longRes.ok).toBe(false);
    if (!longRes.ok) expect(longRes.code).toBe("TICKET_TTL_EXCEEDED");

    const ticket = signPortalBridgeTicket(
      {
        slug: "acme-crm",
        actor_uid: "user-42",
        role_label: "Manager",
        exp: nowSec + 120,
        jti: "jti-valid-123456"
      },
      secret,
      { nowSeconds: nowSec }
    );

    const expired = verifyPortalBridgeTicket(ticket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec + 121
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe("TICKET_EXPIRED");

    const wrongSlug = verifyPortalBridgeTicket(ticket, secret, {
      expectedSlug: "other-proj",
      nowSeconds: nowSec + 10
    });
    expect(wrongSlug.ok).toBe(false);
    if (!wrongSlug.ok) expect(wrongSlug.code).toBe("TICKET_SLUG_MISMATCH");

    const wrongSecret = verifyPortalBridgeTicket(ticket, "different-secret-value-0000", {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec + 10
    });
    expect(wrongSecret.ok).toBe(false);
    if (!wrongSecret.ok) expect(wrongSecret.code).toBe("TICKET_INVALID_SIGNATURE");

    // Non-canonical base64url signature (non-zero trailing padding bits on 43-char 32-byte digest) must be rejected
    const [validPayload, validSig] = ticket.split(".");
    const b64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastCharIdx = b64Alphabet.indexOf(validSig![validSig!.length - 1]!);
    expect(lastCharIdx & 0x03).toBe(0);
    const nonCanonicalSig = `${validSig!.slice(0, -1)}${b64Alphabet[lastCharIdx | 0x01]!}`;
    const nonCanonicalRes = verifyPortalBridgeTicket(`${validPayload}.${nonCanonicalSig}`, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec + 10
    });
    expect(nonCanonicalRes.ok).toBe(false);
    if (!nonCanonicalRes.ok) expect(nonCanonicalRes.code).toBe("TICKET_INVALID_SIGNATURE");
  });

  it("verifies host bridge tickets using project alias, composite actor_uid, Cyrillic role_label, and optional iat while rejecting invalid iat or conflicting slug/project", () => {
    const signRaw = (obj: Record<string, unknown>) => {
      const encoded = Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
      const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
      return `${encoded}.${sig}`;
    };

    // Valid JWT-style host bridge ticket with `project` + `iat` + composite UUID `actor_uid` + Cyrillic `role_label`
    const validAliasTicket = signRaw({
      project: "acme-crm",
      actor_uid: "aaaaaaaa-0000-4000-8000-000000000001:aaaaaaaa-0000-4000-8000-000000000002",
      role_label: "Директор",
      iat: nowSec,
      exp: nowSec + 60,
      jti: "06b42236-ce41-466f-b925-d2ba343a6c8f"
    });
    const okRes = verifyPortalBridgeTicket(validAliasTicket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec + 5
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.payload).toEqual({
        slug: "acme-crm",
        actor_uid: "aaaaaaaa-0000-4000-8000-000000000001:aaaaaaaa-0000-4000-8000-000000000002",
        role_label: "Директор",
        exp: nowSec + 60,
        jti: "06b42236-ce41-466f-b925-d2ba343a6c8f"
      });
    }

    // Wrong expectedSlug with `project` alias -> TICKET_SLUG_MISMATCH
    const mismatchRes = verifyPortalBridgeTicket(validAliasTicket, secret, {
      expectedSlug: "other-app",
      nowSeconds: nowSec + 5
    });
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) expect(mismatchRes.code).toBe("TICKET_SLUG_MISMATCH");

    // Conflicting `slug` and `project` -> TICKET_INVALID
    const conflictTicket = signRaw({
      slug: "acme-crm",
      project: "other-app",
      actor_uid: "user-42",
      role_label: "Admin",
      exp: nowSec + 60,
      jti: "jti-conflict-1234"
    });
    const conflictRes = verifyPortalBridgeTicket(conflictTicket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec
    });
    expect(conflictRes.ok).toBe(false);
    if (!conflictRes.ok) expect(conflictRes.code).toBe("TICKET_INVALID");

    // Missing both `slug` and `project` -> TICKET_INVALID
    const missingSlugTicket = signRaw({
      actor_uid: "user-42",
      role_label: "Admin",
      exp: nowSec + 60,
      jti: "jti-missing-slug-1"
    });
    const missingSlugRes = verifyPortalBridgeTicket(missingSlugTicket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec
    });
    expect(missingSlugRes.ok).toBe(false);
    if (!missingSlugRes.ok) expect(missingSlugRes.code).toBe("TICKET_INVALID");

    // `iat >= exp` -> TICKET_INVALID
    const badIatOrderTicket = signRaw({
      project: "acme-crm",
      actor_uid: "user-42",
      iat: nowSec + 60,
      exp: nowSec + 60,
      jti: "jti-bad-iat-order"
    });
    const badIatOrderRes = verifyPortalBridgeTicket(badIatOrderTicket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec
    });
    expect(badIatOrderRes.ok).toBe(false);
    if (!badIatOrderRes.ok) expect(badIatOrderRes.code).toBe("TICKET_INVALID");

    // `iat` far in the future (> 60s clock skew) -> TICKET_INVALID
    const futureIatTicket = signRaw({
      project: "acme-crm",
      actor_uid: "user-42",
      iat: nowSec + 120,
      exp: nowSec + 180,
      jti: "jti-future-iat-123"
    });
    const futureIatRes = verifyPortalBridgeTicket(futureIatTicket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec
    });
    expect(futureIatRes.ok).toBe(false);
    if (!futureIatRes.ok) expect(futureIatRes.code).toBe("TICKET_INVALID");

    // `exp - iat > 300s` even if `exp - now <= 300s` -> TICKET_TTL_EXCEEDED
    const stretchedIatTicket = signRaw({
      project: "acme-crm",
      actor_uid: "user-42",
      iat: nowSec - 250,
      exp: nowSec + 100,
      jti: "jti-stretched-ttl"
    });
    const stretchedIatRes = verifyPortalBridgeTicket(stretchedIatTicket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec
    });
    expect(stretchedIatRes.ok).toBe(false);
    if (!stretchedIatRes.ok) expect(stretchedIatRes.code).toBe("TICKET_TTL_EXCEEDED");

    // Unknown extra field still rejected (.strict()) -> TICKET_INVALID
    const extraFieldTicket = signRaw({
      project: "acme-crm",
      actor_uid: "user-42",
      exp: nowSec + 60,
      jti: "jti-extra-field-1",
      unexpected_claim: true
    });
    const extraFieldRes = verifyPortalBridgeTicket(extraFieldTicket, secret, {
      expectedSlug: "acme-crm",
      nowSeconds: nowSec
    });
    expect(extraFieldRes.ok).toBe(false);
    if (!extraFieldRes.ok) expect(extraFieldRes.code).toBe("TICKET_INVALID");
  });
});
