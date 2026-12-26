import { adminJsonResponse, requireAdminAuth } from "../../../../lib/admin-auth";
import { parseJsonBody } from "../../../../lib/auth";
import { getWebDbClient } from "../../../../lib/db";
import {
  createAdminProject,
  createAdminProjectSchema
} from "../../../../lib/portal-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody(request, createAdminProjectSchema);
  if (!parsed.ok) return parsed.response;

  const result = await createAdminProject(db, parsed.data);
  if (!result.ok) {
    return adminJsonResponse(result.status, { code: result.code, error: result.error });
  }

  return adminJsonResponse(201, {
    project: result.project,
    ...(result.bridge_secret ? { bridge_secret: result.bridge_secret } : {})
  });
}
