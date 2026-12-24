import { getWebDbClient } from "../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../lib/admin-auth";
import { listAdminIncidents } from "../../../../lib/self-improve-service";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request);
  if (!auth.ok) return auth.response;

  const incidents = await listAdminIncidents(db);
  return adminJsonResponse(200, { incidents });
}
