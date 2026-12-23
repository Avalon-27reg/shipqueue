import { z } from "zod";
import { getWebDbClient } from "../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../lib/admin-auth";
import { listAdminEvents } from "../../../../lib/admin-service";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  project_id: z.string().uuid(),
  after_seq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100)
});

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const parsed = querySchema.safeParse({
    project_id: url.searchParams.get("project_id") ?? undefined,
    after_seq: url.searchParams.get("after_seq") ?? 0,
    limit: url.searchParams.get("limit") ?? 100
  });

  if (!parsed.success) {
    return adminJsonResponse(400, {
      code: "VALIDATION_ERROR",
      error: "Invalid query parameters",
      issues: parsed.error.issues
    });
  }

  const data = await listAdminEvents(db, {
    projectId: parsed.data.project_id,
    afterSeq: parsed.data.after_seq,
    limit: parsed.data.limit
  });

  return adminJsonResponse(200, data);
}
