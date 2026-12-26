import { sha256Hex } from "./portal-bridge-token.js";
import { MAX_PORTAL_ATTACHMENT_BYTES, type PortalAttachmentMime } from "./portal-schema.js";

export type ImageSanitizeErrorCode =
  | "IMAGE_EMPTY"
  | "IMAGE_TOO_LARGE"
  | "UNSUPPORTED_IMAGE_FORMAT"
  | "CORRUPT_IMAGE";

export type SanitizeImageResult =
  | {
      ok: true;
      mimeType: PortalAttachmentMime;
      bytes: Uint8Array;
      sizeBytes: number;
      sha256: string;
      strippedMetadata: boolean;
    }
  | {
      ok: false;
      code: ImageSanitizeErrorCode;
      error: string;
    };

export interface SanitizeImageOptions {
  maxBytes?: number;
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Strict PNG chunk allowlist. Embedded ICC profiles (`iCCP`) are intentionally omitted
// (alongside JPEG `APP2` ICC and WebP `ICCP`) to avoid compressed-profile parser attack
// surface and profile metadata leakage; standard `sRGB`/`gAMA`/`cHRM` are kept, so
// wide-gamut ICC screenshots may shift slightly toward sRGB.
const PNG_ALLOWED_CHUNKS = new Set([
  "IHDR",
  "PLTE",
  "IDAT",
  "IEND",
  "tRNS",
  "gAMA",
  "cHRM",
  "sRGB",
  "sBIT",
  "bKGD",
  "pHYs"
]);

const WEBP_ALLOWED_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF"]);
const WEBP_ANMF_ALLOWED_SUBCHUNKS = new Set(["ALPH", "VP8 ", "VP8L"]);
const MAX_IMAGE_DIMENSION = 16384;

const CRC32_TABLE = (() => {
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
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[start + i]!);
  }
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function startsWithPng(input: Uint8Array): boolean {
  if (input.length < 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (input[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function startsWithJpeg(input: Uint8Array): boolean {
  return input.length >= 2 && input[0] === 0xff && input[1] === 0xd8;
}

function startsWithWebp(input: Uint8Array): boolean {
  return (
    input.length >= 12 &&
    readAscii(input, 0, 4) === "RIFF" &&
    readAscii(input, 8, 4) === "WEBP"
  );
}

function sanitizePng(input: Uint8Array): SanitizeImageResult {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let offset = 8;
  const keptParts: Uint8Array[] = [PNG_SIGNATURE];
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  let strippedMetadata = false;

  while (offset < input.length) {
    if (offset + 12 > input.length) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Truncated PNG chunk header" };
    }
    const chunkLen = view.getUint32(offset, false);
    if (chunkLen > 0x7fffffff) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid PNG chunk length" };
    }
    const chunkEnd = offset + 12 + chunkLen;
    if (chunkEnd > input.length) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Truncated PNG chunk payload" };
    }

    // Validate 4-byte ASCII chunk type
    for (let i = 0; i < 4; i += 1) {
      const ch = input[offset + 4 + i]!;
      const isAlpha = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
      if (!isAlpha) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid PNG chunk type bytes" };
      }
    }
    const chunkType = readAscii(input, offset + 4, 4);

    // Verify CRC-32 over type + data
    const expectedCrc = view.getUint32(offset + 8 + chunkLen, false);
    const computedCrc = crc32(input.subarray(offset + 4, offset + 8 + chunkLen));
    if (expectedCrc !== computedCrc) {
      return { ok: false, code: "CORRUPT_IMAGE", error: `Invalid CRC in PNG chunk ${chunkType}` };
    }

    if (!sawIhdr) {
      if (chunkType !== "IHDR" || chunkLen !== 13) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "PNG must start with 13-byte IHDR chunk" };
      }
      const width = view.getUint32(offset + 8, false);
      const height = view.getUint32(offset + 12, false);
      if (
        width === 0 ||
        height === 0 ||
        width > MAX_IMAGE_DIMENSION ||
        height > MAX_IMAGE_DIMENSION
      ) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid PNG dimensions" };
      }
      sawIhdr = true;
    } else if (chunkType === "IHDR") {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Duplicate PNG IHDR chunk" };
    }

    if (chunkType === "IDAT") {
      sawIdat = true;
    }

    if (chunkType === "IEND") {
      if (chunkLen !== 0) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "PNG IEND chunk must be empty" };
      }
      keptParts.push(input.subarray(offset, chunkEnd));
      sawIend = true;
      if (chunkEnd < input.length) {
        // Truncate any appended polyglot tail after first IEND
        strippedMetadata = true;
      }
      break;
    }

    if (PNG_ALLOWED_CHUNKS.has(chunkType)) {
      keptParts.push(input.subarray(offset, chunkEnd));
    } else {
      strippedMetadata = true;
    }

    offset = chunkEnd;
  }

  if (!sawIhdr || !sawIdat || !sawIend) {
    return {
      ok: false,
      code: "CORRUPT_IMAGE",
      error: "PNG missing required IHDR, IDAT, or IEND chunk"
    };
  }

  const out = concatBytes(keptParts);
  return {
    ok: true,
    mimeType: "image/png",
    bytes: out,
    sizeBytes: out.length,
    sha256: sha256Hex(out),
    strippedMetadata
  };
}

function isJpegSofMarker(marker: number): boolean {
  return (
    marker === 0xc0 ||
    marker === 0xc1 ||
    marker === 0xc2 ||
    marker === 0xc3 ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function isBaseApp0JfifWithoutThumbnail(payload: Uint8Array, segLen: number): boolean {
  // Base JFIF APP0 has 2-byte length = 16 (14-byte payload) and Xthumbnail = Ythumbnail = 0
  if (segLen !== 16 || payload.length !== 14) return false;
  return (
    payload[0] === 0x4a && // J
    payload[1] === 0x46 && // F
    payload[2] === 0x49 && // I
    payload[3] === 0x46 && // F
    payload[4] === 0x00 && // \0
    payload[12] === 0x00 && // Xthumbnail
    payload[13] === 0x00 // Ythumbnail
  );
}

function isBaseApp14Adobe(payload: Uint8Array, segLen: number): boolean {
  // Adobe APP14 has 12-byte payload -> 2-byte length = 14
  if (segLen !== 14 || payload.length !== 12) return false;
  return (
    payload[0] === 0x41 && // A
    payload[1] === 0x64 && // d
    payload[2] === 0x6f && // o
    payload[3] === 0x62 && // b
    payload[4] === 0x65 // e
  );
}

function sanitizeJpeg(input: Uint8Array): SanitizeImageResult {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const keptParts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  let offset = 2;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;
  let strippedMetadata = false;

  while (offset < input.length) {
    if (input[offset] !== 0xff) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Expected JPEG marker 0xFF" };
    }
    // Skip any 0xFF fill bytes before marker code
    while (offset < input.length && input[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= input.length) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Unexpected EOF after 0xFF marker prefix" };
    }

    const marker = input[offset]!;
    offset += 1;

    if (marker === 0x00 || marker === 0xd8) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid JPEG marker in top-level stream" };
    }

    // EOI: stop immediately at first EOI and discard any trailing polyglot bytes
    if (marker === 0xd9) {
      keptParts.push(new Uint8Array([0xff, 0xd9]));
      sawEoi = true;
      if (offset < input.length) {
        strippedMetadata = true;
      }
      break;
    }

    // Standalone markers without length field
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      strippedMetadata = true;
      continue;
    }

    // All remaining markers carry a 2-byte big-endian segment length (including the 2 length bytes)
    if (offset + 2 > input.length) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Truncated JPEG segment length" };
    }
    const segLen = view.getUint16(offset, false);
    if (segLen < 2 || offset + segLen > input.length) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid or truncated JPEG segment" };
    }

    const payload = input.subarray(offset + 2, offset + segLen);
    const segmentBytes = input.subarray(offset, offset + segLen);

    if (marker === 0xda) {
      // SOS (Start of Scan) - supports both baseline and multi-scan progressive JPEGs
      if (!sawSof) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "JPEG SOS encountered before SOF" };
      }
      if (segLen < 6) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid JPEG SOS header length" };
      }
      sawSos = true;
      keptParts.push(new Uint8Array([0xff, 0xda]), segmentBytes);
      offset += segLen;

      // Scan entropy-coded data until the next non-stuffed, non-restart marker
      const entropyStart = offset;
      let foundNextMarker = false;
      while (offset < input.length) {
        if (input[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        let mPos = offset + 1;
        while (mPos < input.length && input[mPos] === 0xff) {
          mPos += 1;
        }
        if (mPos >= input.length) {
          return { ok: false, code: "CORRUPT_IMAGE", error: "Truncated JPEG entropy scan" };
        }
        const nextByte = input[mPos]!;
        if (nextByte === 0x00) {
          if (mPos !== offset + 1) {
            return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid JPEG byte-stuffing" };
          }
          offset = mPos + 1;
          continue;
        }
        if (nextByte >= 0xd0 && nextByte <= 0xd7) {
          // RST0..RST7 restart markers inside scan
          offset = mPos + 1;
          continue;
        }
        // Any other marker ends the entropy scan
        keptParts.push(input.subarray(entropyStart, offset));
        foundNextMarker = true;
        break;
      }

      if (!foundNextMarker) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "JPEG entropy scan missing terminating marker" };
      }
      continue;
    }

    offset += segLen;

    if (isJpegSofMarker(marker)) {
      if (payload.length < 6) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "Truncated JPEG SOF frame header" };
      }
      const sofView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const height = sofView.getUint16(1, false);
      const width = sofView.getUint16(3, false);
      if (
        width === 0 ||
        height === 0 ||
        width > MAX_IMAGE_DIMENSION ||
        height > MAX_IMAGE_DIMENSION
      ) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid JPEG dimensions" };
      }
      sawSof = true;
      keptParts.push(new Uint8Array([0xff, marker]), segmentBytes);
      continue;
    }

    if (marker === 0xdd) {
      // DRI (Define Restart Interval) is strictly 4 bytes (2-byte length + 2-byte interval)
      if (segLen !== 4) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid JPEG DRI segment length" };
      }
      keptParts.push(new Uint8Array([0xff, 0xdd]), segmentBytes);
      continue;
    }

    if (
      marker === 0xc4 || // DHT
      marker === 0xcc || // DAC
      marker === 0xdb || // DQT
      marker === 0xdc // DNL
    ) {
      keptParts.push(new Uint8Array([0xff, marker]), segmentBytes);
      continue;
    }

    if (marker === 0xe0 && isBaseApp0JfifWithoutThumbnail(payload, segLen)) {
      keptParts.push(new Uint8Array([0xff, 0xe0]), segmentBytes);
      continue;
    }

    if (marker === 0xee && isBaseApp14Adobe(payload, segLen)) {
      keptParts.push(new Uint8Array([0xff, 0xee]), segmentBytes);
      continue;
    }

    // All other APPn (including APP1 EXIF/XMP, APP2 ICC, APP0 with thumbnail), COM, and unknown markers are stripped
    strippedMetadata = true;
  }

  if (!sawSof || !sawSos || !sawEoi) {
    return {
      ok: false,
      code: "CORRUPT_IMAGE",
      error: "JPEG missing required SOF, SOS, or EOI segment"
    };
  }

  const out = concatBytes(keptParts);
  return {
    ok: true,
    mimeType: "image/jpeg",
    bytes: out,
    sizeBytes: out.length,
    sha256: sha256Hex(out),
    strippedMetadata
  };
}

function sanitizeWebpAnmfPayload(
  payload: Uint8Array
): { ok: true; payload: Uint8Array; strippedMetadata: boolean } | { ok: false; error: string } {
  if (payload.length < 16) {
    return { ok: false, error: "WebP ANMF chunk too short" };
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let offset = 16;
  let hasFrameBitstream = false;
  let strippedMetadata = false;
  const subChunks: Array<{ fourcc: string; data: Uint8Array }> = [];

  while (offset < payload.length) {
    if (offset + 8 > payload.length) {
      return { ok: false, error: "Truncated WebP ANMF sub-chunk header" };
    }
    const fourcc = readAscii(payload, offset, 4);
    const subSize = view.getUint32(offset + 4, true);
    const paddedSubSize = subSize + (subSize % 2);
    const dataStart = offset + 8;
    const dataEnd = dataStart + subSize;
    const subEnd = dataStart + paddedSubSize;
    if (dataEnd > payload.length || subEnd > payload.length) {
      return { ok: false, error: `Truncated WebP ANMF sub-chunk ${fourcc}` };
    }

    if (WEBP_ANMF_ALLOWED_SUBCHUNKS.has(fourcc)) {
      if (subSize === 0) {
        return { ok: false, error: `Empty WebP ANMF ${fourcc} sub-chunk` };
      }
      if (fourcc === "VP8 " || fourcc === "VP8L") {
        hasFrameBitstream = true;
      }
      subChunks.push({ fourcc, data: payload.subarray(dataStart, dataEnd) });
    } else {
      strippedMetadata = true;
    }
    offset = subEnd;
  }

  if (!hasFrameBitstream) {
    return { ok: false, error: "WebP ANMF frame missing VP8/VP8L bitstream sub-chunk" };
  }

  if (!strippedMetadata) {
    return { ok: true, payload: new Uint8Array(payload), strippedMetadata: false };
  }

  let totalLen = 16;
  for (const sub of subChunks) {
    totalLen += 8 + sub.data.length + (sub.data.length % 2);
  }
  const rebuilt = new Uint8Array(totalLen);
  rebuilt.set(payload.subarray(0, 16), 0);
  const rebuiltView = new DataView(rebuilt.buffer);
  let writePos = 16;
  for (const sub of subChunks) {
    for (let i = 0; i < 4; i += 1) {
      rebuilt[writePos + i] = sub.fourcc.charCodeAt(i);
    }
    rebuiltView.setUint32(writePos + 4, sub.data.length, true);
    rebuilt.set(sub.data, writePos + 8);
    writePos += 8 + sub.data.length;
    if (sub.data.length % 2 === 1) {
      rebuilt[writePos] = 0x00;
      writePos += 1;
    }
  }

  return { ok: true, payload: rebuilt, strippedMetadata: true };
}

function sanitizeWebp(input: Uint8Array): SanitizeImageResult {
  if (input.length < 12) {
    return { ok: false, code: "CORRUPT_IMAGE", error: "Truncated WebP RIFF header" };
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const declaredRiffSize = view.getUint32(4, true);
  if (declaredRiffSize < 4 || 8 + declaredRiffSize > input.length) {
    return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid WebP RIFF size" };
  }

  const riffEnd = 8 + declaredRiffSize;
  let strippedMetadata = riffEnd < input.length;
  let offset = 12;
  let sawVp8x = false;
  let hasImageData = false;
  const keptChunks: Array<{ fourcc: string; payload: Uint8Array }> = [];

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      return { ok: false, code: "CORRUPT_IMAGE", error: "Truncated WebP chunk header" };
    }
    const fourcc = readAscii(input, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const paddedSize = chunkSize + (chunkSize % 2);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;
    const chunkEnd = payloadStart + paddedSize;

    if (payloadEnd > riffEnd || chunkEnd > riffEnd) {
      return { ok: false, code: "CORRUPT_IMAGE", error: `Truncated WebP chunk ${fourcc}` };
    }

    if (WEBP_ALLOWED_CHUNKS.has(fourcc)) {
      let payloadCopy: Uint8Array = new Uint8Array(input.subarray(payloadStart, payloadEnd));

      if (fourcc === "VP8X") {
        if (sawVp8x || keptChunks.length > 0) {
          return { ok: false, code: "CORRUPT_IMAGE", error: "Duplicate or misplaced WebP VP8X chunk" };
        }
        sawVp8x = true;
        if (payloadCopy.length !== 10) {
          return { ok: false, code: "CORRUPT_IMAGE", error: "WebP VP8X chunk must be 10 bytes" };
        }
        const canvasWidth = 1 + (payloadCopy[4]! | (payloadCopy[5]! << 8) | (payloadCopy[6]! << 16));
        const canvasHeight =
          1 + (payloadCopy[7]! | (payloadCopy[8]! << 8) | (payloadCopy[9]! << 16));
        if (canvasWidth > MAX_IMAGE_DIMENSION || canvasHeight > MAX_IMAGE_DIMENSION) {
          return { ok: false, code: "CORRUPT_IMAGE", error: "Invalid WebP VP8X canvas dimensions" };
        }
        const origFlags = payloadCopy[0]!;
        // Clear EXIF (0x08), XMP (0x04), and ICCP (0x20) since ICCP/EXIF/XMP chunks are stripped
        const cleanFlags = origFlags & ~(0x20 | 0x08 | 0x04);
        if (cleanFlags !== origFlags) {
          payloadCopy[0] = cleanFlags;
          strippedMetadata = true;
        }
      } else if (fourcc === "ANMF") {
        const anmfRes = sanitizeWebpAnmfPayload(payloadCopy);
        if (!anmfRes.ok) {
          return { ok: false, code: "CORRUPT_IMAGE", error: anmfRes.error };
        }
        payloadCopy = anmfRes.payload;
        if (anmfRes.strippedMetadata) {
          strippedMetadata = true;
        }
        hasImageData = true;
      } else if (fourcc === "VP8 " || fourcc === "VP8L") {
        if (payloadCopy.length === 0) {
          return { ok: false, code: "CORRUPT_IMAGE", error: `Empty WebP ${fourcc} chunk` };
        }
        hasImageData = true;
      } else if (fourcc === "ANIM" && payloadCopy.length !== 6) {
        return { ok: false, code: "CORRUPT_IMAGE", error: "WebP ANIM chunk must be 6 bytes" };
      }

      keptChunks.push({ fourcc, payload: payloadCopy });
    } else {
      strippedMetadata = true;
    }

    offset = chunkEnd;
  }

  if (!hasImageData) {
    return {
      ok: false,
      code: "CORRUPT_IMAGE",
      error: "WebP file contains no valid image bitstream chunk"
    };
  }

  let bodyBytes = 4; // "WEBP"
  for (const chunk of keptChunks) {
    bodyBytes += 8 + chunk.payload.length + (chunk.payload.length & 1);
  }

  const out = new Uint8Array(8 + bodyBytes);
  const outView = new DataView(out.buffer);
  out[0] = 0x52; // R
  out[1] = 0x49; // I
  out[2] = 0x46; // F
  out[3] = 0x46; // F
  outView.setUint32(4, bodyBytes, true);
  out[8] = 0x57; // W
  out[9] = 0x45; // E
  out[10] = 0x42; // B
  out[11] = 0x50; // P

  let writePos = 12;
  for (const chunk of keptChunks) {
    for (let i = 0; i < 4; i += 1) {
      out[writePos + i] = chunk.fourcc.charCodeAt(i);
    }
    outView.setUint32(writePos + 4, chunk.payload.length, true);
    out.set(chunk.payload, writePos + 8);
    writePos += 8 + chunk.payload.length;
    if ((chunk.payload.length & 1) === 1) {
      out[writePos] = 0x00;
      writePos += 1;
    }
  }

  return {
    ok: true,
    mimeType: "image/webp",
    bytes: out,
    sizeBytes: out.length,
    sha256: sha256Hex(out),
    strippedMetadata
  };
}

/**
 * Pure structural allowlist image sanitizer for PNG, JPEG, and WebP (zero external deps).
 * Strips EXIF/GPS/XMP/comments/thumbnails/polyglot tails and rejects SVG, HTML, GIF, and corrupt files.
 */
export function sanitizeImageBuffer(
  input: Uint8Array,
  options?: SanitizeImageOptions
): SanitizeImageResult {
  const maxBytes = options?.maxBytes ?? MAX_PORTAL_ATTACHMENT_BYTES;
  if (input.length === 0) {
    return { ok: false, code: "IMAGE_EMPTY", error: "Image buffer is empty" };
  }
  if (input.length > maxBytes) {
    return {
      ok: false,
      code: "IMAGE_TOO_LARGE",
      error: `Image exceeds maximum allowed size (${maxBytes} bytes)`
    };
  }

  if (startsWithPng(input)) {
    return sanitizePng(input);
  }
  if (startsWithJpeg(input)) {
    return sanitizeJpeg(input);
  }
  if (startsWithWebp(input)) {
    return sanitizeWebp(input);
  }

  return {
    ok: false,
    code: "UNSUPPORTED_IMAGE_FORMAT",
    error: "Only PNG, JPEG, and WebP images are supported"
  };
}
