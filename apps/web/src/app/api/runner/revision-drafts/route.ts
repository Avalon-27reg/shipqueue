import { z } from "zod";
import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../lib/auth";
import {
  deleteRevisionDraft,
  getRevisionDraft,
  saveRevisionDraft,
  saveRevisionDraftBodySchema
} from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const url = new URL(request.url);
  const runIdParam = url.searchParams.get("run_id")?.trim() || undefined;
  const chatIdParam = url.searchParams.get("chat_id")?.trim() || undefined;

  if (runIdParam && !uuidSchema.safeParse(runIdParam).success) {
    return jsonResponse(400, { code: "INVALID_RUN_ID", error: "run_id must be a valid UUID" });
  }

  const result = await getRevisionDraft(db, {
    runId: runIdParam,
    chatId: chatIdParam,
    runnerId: runner.id
  });
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }
  return jsonResponse(200, result.draft);
}

export async function PUT(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, saveRevisionDraftBodySchema);
  if (!parsed.ok) return parsed.response;

  const result = await saveRevisionDraft(db, runner.id, parsed.data);
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }
  return jsonResponse(200, result.draft);
}

export async function DELETE(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const url = new URL(request.url);
  const runIdParam = url.searchParams.get("run_id")?.trim() || "";
  if (!uuidSchema.safeParse(runIdParam).success) {
    return jsonResponse(400, { code: "INVALID_RUN_ID", error: "run_id must be a valid UUID" });
  }

  const result = await deleteRevisionDraft(db, runner.id, runIdParam);
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }
  return jsonResponse(200, { deleted: result.deleted, run_id: result.run_id });
}
