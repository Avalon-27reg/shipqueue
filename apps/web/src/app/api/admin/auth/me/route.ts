import { getWebDbClient } from "../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request);
  if (!auth.ok) return auth.response;

  return adminJsonResponse(200, {
    authenticated: true,
    csrf_token: auth.session.csrfToken,
    expires_at: auth.session.expiresAt.toISOString()
  });
}
