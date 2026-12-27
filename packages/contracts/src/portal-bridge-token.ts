import { z } from "zod";

export const MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS = 300;
export const MAX_PORTAL_BRIDGE_CLOCK_SKEW_SECONDS = 60;

const portalBridgeSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9-]+$/, "slug must be lowercase alphanumeric with hyphens");

export const portalBridgeTicketPayloadSchema = z
  .object({
    slug: portalBridgeSlugSchema,
    actor_uid: z.string().trim().min(1).max(128),
    role_label: z.string().trim().max(64).default(""),
    exp: z.number().int().positive(),
    jti: z.string().trim().min(8).max(128)
  })
  .strict();

const portalBridgeTicketVerifyInputSchema = z
  .object({
    slug: portalBridgeSlugSchema.optional(),
    project: portalBridgeSlugSchema.optional(),
    actor_uid: z.string().trim().min(1).max(128),
    role_label: z.string().trim().max(64).default(""),
    iat: z.number().int().positive().optional(),
    exp: z.number().int().positive(),
    jti: z.string().trim().min(8).max(128)
  })
  .strict();

export type PortalBridgeTicketPayload = z.infer<typeof portalBridgeTicketPayloadSchema>;

export type PortalBridgeTicketErrorCode =
  | "TICKET_INVALID"
  | "TICKET_INVALID_SIGNATURE"
  | "TICKET_EXPIRED"
  | "TICKET_TTL_EXCEEDED"
  | "TICKET_SLUG_MISMATCH";

export type VerifyPortalBridgeTicketResult =
  | { ok: true; payload: PortalBridgeTicketPayload }
  | { ok: false; code: PortalBridgeTicketErrorCode; error: string };

// --- Pure-TS FIPS 180-4 SHA-256 & RFC 2104 HMAC-SHA256 (runtime-agnostic, zero node:* imports) ---

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

export function sha256Bytes(data: Uint8Array): Uint8Array {
  const len = data.length;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[len] = 0x80;

  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const bitLen = len * 8;
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = (rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function sha256Hex(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = sha256Bytes(bytes);
  let hex = "";
  for (let i = 0; i < digest.length; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function hmacSha256Bytes(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  const keyBlock = new Uint8Array(blockSize);
  if (key.length > blockSize) {
    keyBlock.set(sha256Bytes(key), 0);
  } else {
    keyBlock.set(key, 0);
  }

  const innerInput = new Uint8Array(blockSize + message.length);
  const outerInput = new Uint8Array(blockSize + 32);
  for (let i = 0; i < blockSize; i += 1) {
    innerInput[i] = keyBlock[i]! ^ 0x36;
    outerInput[i] = keyBlock[i]! ^ 0x5c;
  }
  innerInput.set(message, blockSize);
  outerInput.set(sha256Bytes(innerInput), blockSize);
  return sha256Bytes(outerInput);
}

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_DECODE_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64URL_ALPHABET.length; i += 1) {
    table[B64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

function base64UrlEncode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i + 2 < bytes.length) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]! +
      B64URL_ALPHABET[n & 63]!;
    i += 3;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += B64URL_ALPHABET[(n >>> 18) & 63]! + B64URL_ALPHABET[(n >>> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

function base64UrlDecode(str: string): Uint8Array | null {
  if (!str || str.length % 4 === 1) return null;
  const outLen = Math.floor((str.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < str.length; i += 4) {
    const c0 = str.charCodeAt(i);
    const c1 = str.charCodeAt(i + 1);
    const v0 = c0 < 128 ? B64URL_DECODE_TABLE[c0]! : -1;
    const v1 = c1 < 128 ? B64URL_DECODE_TABLE[c1]! : -1;
    if (v0 < 0 || v1 < 0) return null;

    const rem = str.length - i;
    if (rem === 2) {
      // Canonical RFC 4648 base64url: low 4 padding bits must be zero
      if ((v1 & 0x0f) !== 0) return null;
      out[outIdx++] = (v0 << 2) | (v1 >>> 4);
    } else if (rem === 3) {
      const c2 = str.charCodeAt(i + 2);
      const v2 = c2 < 128 ? B64URL_DECODE_TABLE[c2]! : -1;
      // Canonical RFC 4648 base64url: low 2 padding bits must be zero
      if (v2 < 0 || (v2 & 0x03) !== 0) return null;
      out[outIdx++] = (v0 << 2) | (v1 >>> 4);
      out[outIdx++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
    } else {
      const c2 = str.charCodeAt(i + 2);
      const c3 = str.charCodeAt(i + 3);
      const v2 = c2 < 128 ? B64URL_DECODE_TABLE[c2]! : -1;
      const v3 = c3 < 128 ? B64URL_DECODE_TABLE[c3]! : -1;
      if (v2 < 0 || v3 < 0) return null;
      out[outIdx++] = (v0 << 2) | (v1 >>> 4);
      out[outIdx++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
      out[outIdx++] = ((v2 & 0x03) << 6) | v3;
    }
  }
  return out;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function hashTicketJti(jti: string): string {
  return sha256Hex(jti);
}

export interface SignPortalBridgeTicketOptions {
  nowSeconds?: number;
}

/**
 * Signs a single-use portal bridge ticket (`<base64url(payload)>.<base64url(HMAC-SHA256)>`).
 * Strictly enforces TTL <= 300 seconds.
 */
export function signPortalBridgeTicket(
  input: PortalBridgeTicketPayload,
  secret: string,
  options?: SignPortalBridgeTicketOptions
): string {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("Portal bridge secret must be non-empty");
  }
  const parsed = portalBridgeTicketPayloadSchema.parse(input);
  const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = parsed.exp - nowSec;
  if (ttl <= 0) {
    throw new Error("Portal bridge ticket exp must be in the future");
  }
  if (ttl > MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS) {
    throw new Error(
      `Portal bridge ticket TTL (${ttl}s) exceeds maximum allowed ${MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS}s`
    );
  }

  const encoder = new TextEncoder();
  const encodedPayload = base64UrlEncode(encoder.encode(JSON.stringify(parsed)));
  const sig = hmacSha256Bytes(encoder.encode(secret), encoder.encode(encodedPayload));
  return `${encodedPayload}.${base64UrlEncode(sig)}`;
}

export interface VerifyPortalBridgeTicketOptions {
  expectedSlug?: string;
  nowSeconds?: number;
}

export function verifyPortalBridgeTicket(
  ticket: string,
  secret: string,
  options?: VerifyPortalBridgeTicketOptions
): VerifyPortalBridgeTicketResult {
  if (typeof ticket !== "string" || typeof secret !== "string" || secret.length === 0) {
    return { ok: false, code: "TICKET_INVALID", error: "Missing ticket or secret" };
  }

  const parts = ticket.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, code: "TICKET_INVALID", error: "Malformed ticket format" };
  }

  const [encodedPayload, encodedSig] = parts;
  const providedSig = base64UrlDecode(encodedSig);
  if (!providedSig || providedSig.length !== 32) {
    return { ok: false, code: "TICKET_INVALID_SIGNATURE", error: "Invalid ticket signature" };
  }

  const encoder = new TextEncoder();
  const expectedSig = hmacSha256Bytes(encoder.encode(secret), encoder.encode(encodedPayload));
  if (!timingSafeEqualBytes(providedSig, expectedSig)) {
    return { ok: false, code: "TICKET_INVALID_SIGNATURE", error: "Ticket signature mismatch" };
  }

  const payloadBytes = base64UrlDecode(encodedPayload);
  if (!payloadBytes) {
    return { ok: false, code: "TICKET_INVALID", error: "Invalid base64url payload" };
  }

  let rawObj: unknown;
  try {
    rawObj = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes));
  } catch {
    return { ok: false, code: "TICKET_INVALID", error: "Invalid JSON payload" };
  }

  const parsed = portalBridgeTicketVerifyInputSchema.safeParse(rawObj);
  if (!parsed.success) {
    return { ok: false, code: "TICKET_INVALID", error: "Ticket payload failed schema validation" };
  }

  const rawPayload = parsed.data;
  if (rawPayload.slug === undefined && rawPayload.project === undefined) {
    return { ok: false, code: "TICKET_INVALID", error: "Ticket payload failed schema validation" };
  }
  if (
    rawPayload.slug !== undefined &&
    rawPayload.project !== undefined &&
    rawPayload.slug !== rawPayload.project
  ) {
    return {
      ok: false,
      code: "TICKET_INVALID",
      error: "Ticket slug and project fields conflict"
    };
  }

  const resolvedSlug = rawPayload.slug ?? rawPayload.project!;
  if (options?.expectedSlug !== undefined && resolvedSlug !== options.expectedSlug) {
    return { ok: false, code: "TICKET_SLUG_MISMATCH", error: "Ticket slug does not match project" };
  }

  const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (rawPayload.iat !== undefined) {
    if (rawPayload.iat >= rawPayload.exp) {
      return {
        ok: false,
        code: "TICKET_INVALID",
        error: "Ticket iat must be strictly before exp"
      };
    }
    if (rawPayload.iat - nowSec > MAX_PORTAL_BRIDGE_CLOCK_SKEW_SECONDS) {
      return { ok: false, code: "TICKET_INVALID", error: "Ticket iat is in the future" };
    }
    if (rawPayload.exp - rawPayload.iat > MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS) {
      return {
        ok: false,
        code: "TICKET_TTL_EXCEEDED",
        error: `Ticket TTL exceeds maximum allowed ${MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS}s`
      };
    }
  }

  if (rawPayload.exp <= nowSec) {
    return { ok: false, code: "TICKET_EXPIRED", error: "Ticket has expired" };
  }
  if (rawPayload.exp - nowSec > MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS) {
    return {
      ok: false,
      code: "TICKET_TTL_EXCEEDED",
      error: `Ticket TTL exceeds maximum allowed ${MAX_PORTAL_BRIDGE_TICKET_TTL_SECONDS}s`
    };
  }

  const payload: PortalBridgeTicketPayload = {
    slug: resolvedSlug,
    actor_uid: rawPayload.actor_uid,
    role_label: rawPayload.role_label,
    exp: rawPayload.exp,
    jti: rawPayload.jti
  };

  return { ok: true, payload };
}
