import { z } from "zod";
import { getWebDbClient } from "../../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../../lib/admin-auth";
import { ignoreAdminIncident } from "../../../../../../lib/self-improve-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();
const ignoreBodySchema = z
  .object({
    note: z.string().trim().max(1000).optional()
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return adminJsonResponse(400, { code: "INVALID_INCIDENT_ID", error: "id must be a valid UUID" });
  }

  let note: string | undefined;
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return adminJsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON body" });
    }
    const parsed = ignoreBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      return adminJsonResponse(400, {
        code: "VALIDATION_ERROR",
        error: "Request validation failed",
        issues: parsed.error.issues
      });
    }
    note = parsed.data.note;
  }

  const res = await ignoreAdminIncident(db, id, note);
  if (!res.ok) {
    return adminJsonResponse(res.status, { code: res.code, error: res.error });
  }

  return adminJsonResponse(200, { incident: res.incident });
}
