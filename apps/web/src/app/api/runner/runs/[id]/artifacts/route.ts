import { z } from "zod";
import { MAX_RUN_ARTIFACT_BYTES, type RunArtifactKind } from "@shipqueue/contracts";
import { getWebDbClient } from "../../../../../../lib/db";
import { authenticateRunner, jsonResponse } from "../../../../../../lib/auth";
import { uploadRunnerRunArtifact } from "../../../../../../lib/admin-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();
const artifactKindSchema = z.enum(["screenshot_desktop", "screenshot_mobile"]);

const jsonArtifactSchema = z
  .object({
    kind: artifactKindSchema,
    content_base64: z.string().min(1)
  })
  .strict();

const MAX_BASE64_JSON_BYTES = Math.ceil((MAX_RUN_ARTIFACT_BYTES * 4) / 3) + 4096;
const MAX_MULTIPART_BODY_BYTES = MAX_RUN_ARTIFACT_BYTES + 65_536;

async function readBodyWithByteLimit(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; bytes: Buffer } | { ok: false; tooLarge: true }> {
  const clHeader = request.headers.get("content-length")?.trim();
  if (clHeader !== undefined && clHeader !== "") {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }

  const stream = request.body;
  if (!stream) {
    return { ok: true, bytes: Buffer.alloc(0) };
  }

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const { id: runId } = await context.params;
  if (!uuidSchema.safeParse(runId).success) {
    return jsonResponse(400, { code: "INVALID_RUN_ID", error: "id must be a valid UUID" });
  }

  const rawContentType = request.headers.get("content-type") ?? "";
  const contentType = rawContentType.toLowerCase();
  let kind: RunArtifactKind;
  let bytes: Buffer;

  if (contentType.includes("multipart/form-data")) {
    const bodyRead = await readBodyWithByteLimit(request, MAX_MULTIPART_BODY_BYTES);
    if (!bodyRead.ok) {
      return jsonResponse(413, {
        code: "ARTIFACT_TOO_LARGE",
        error: `Artifact exceeds maximum size of ${MAX_RUN_ARTIFACT_BYTES} bytes`
      });
    }

    let formData: FormData;
    try {
      const boundedResponse = new Response(new Uint8Array(bodyRead.bytes), {
        headers: { "content-type": rawContentType }
      });
      formData = await boundedResponse.formData();
    } catch {
      return jsonResponse(400, {
        code: "INVALID_MULTIPART",
        error: "Failed to parse multipart/form-data body"
      });
    }

    const rawKind = formData.get("kind");
    const kindParsed = artifactKindSchema.safeParse(typeof rawKind === "string" ? rawKind : "");
    if (!kindParsed.success) {
      return jsonResponse(400, {
        code: "INVALID_ARTIFACT_KIND",
        error: "kind must be screenshot_desktop or screenshot_mobile"
      });
    }
    kind = kindParsed.data;

    const file = formData.get("file");
    if (!file || typeof file === "string") {
      return jsonResponse(400, {
        code: "MISSING_ARTIFACT_FILE",
        error: "file field is required in multipart upload"
      });
    }

    if (file.size > MAX_RUN_ARTIFACT_BYTES) {
      return jsonResponse(413, {
        code: "ARTIFACT_TOO_LARGE",
        error: `Artifact exceeds maximum size of ${MAX_RUN_ARTIFACT_BYTES} bytes`
      });
    }

    bytes = Buffer.from(await file.arrayBuffer());
  } else {
    const bodyRead = await readBodyWithByteLimit(request, MAX_BASE64_JSON_BYTES);
    if (!bodyRead.ok) {
      return jsonResponse(413, {
        code: "ARTIFACT_TOO_LARGE",
        error: `Artifact payload exceeds maximum size of ${MAX_RUN_ARTIFACT_BYTES} bytes`
      });
    }

    const rawText = bodyRead.bytes.toString("utf8");
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText);
    } catch {
      return jsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON request body" });
    }

    const parsed = jsonArtifactSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResponse(400, {
        code: "VALIDATION_ERROR",
        error: "Request validation failed",
        issues: parsed.error.issues
      });
    }
    kind = parsed.data.kind;

    const cleanedB64 = parsed.data.content_base64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedB64) || cleanedB64.length % 4 !== 0) {
      return jsonResponse(400, {
        code: "INVALID_BASE64",
        error: "content_base64 must be valid base64"
      });
    }
    bytes = Buffer.from(cleanedB64, "base64");
  }

  const result = await uploadRunnerRunArtifact(db, runner.id, runId, { kind, bytes });
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }

  return jsonResponse(201, { artifact: result.artifact });
}
