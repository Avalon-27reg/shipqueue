import { z } from "zod";
import { portalSettingsPatchSchema } from "@shipqueue/contracts";
import { adminJsonResponse, requireAdminAuth } from "../../../../../../lib/admin-auth";
import { parseJsonBody } from "../../../../../../lib/auth";
import { getWebDbClient } from "../../../../../../lib/db";
import {
  getAdminProjectPortalConfig,
  patchAdminProjectPortalConfig
} from "../../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return adminJsonResponse(400, { code: "INVALID_PROJECT_ID", error: "id must be a valid UUID" });
  }

  const result = await getAdminProjectPortalConfig(db, id);
  if (!result.ok) {
    return adminJsonResponse(result.status, { code: result.code, error: result.error });
  }

  return adminJsonResponse(200, result.data);
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return adminJsonResponse(400, { code: "INVALID_PROJECT_ID", error: "id must be a valid UUID" });
  }

  const parsed = await parseJsonBody(request, portalSettingsPatchSchema);
  if (!parsed.ok) return parsed.response;

  const result = await patchAdminProjectPortalConfig(db, id, parsed.data);
  if (!result.ok) {
    return adminJsonResponse(result.status, { code: result.code, error: result.error });
  }

  return adminJsonResponse(200, {
    project: result.project,
    has_bridge_secret: result.has_bridge_secret,
    has_team_code: result.has_team_code,
    ...(result.bridge_secret ? { bridge_secret: result.bridge_secret } : {})
  });
}
