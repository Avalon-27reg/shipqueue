import { z } from "zod";
import {
  portalItemKindSchema,
  portalItemSeveritySchema,
  portalModerationStatusSchema
} from "@shipqueue/contracts";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";
import { getWebDbClient } from "../../../../../lib/db";
import { listAdminPortalItems } from "../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const rawProjectId = url.searchParams.get("project_id")?.trim() || undefined;
  if (rawProjectId && !uuidSchema.safeParse(rawProjectId).success) {
    return adminJsonResponse(400, {
      code: "INVALID_PROJECT_ID",
      error: "project_id must be a valid UUID"
    });
  }

  const rawStatus = url.searchParams.get("status")?.trim() || undefined;
  const parsedStatus = rawStatus ? portalModerationStatusSchema.safeParse(rawStatus) : null;
  if (parsedStatus && !parsedStatus.success) {
    return adminJsonResponse(400, { code: "INVALID_STATUS", error: "Invalid status filter" });
  }

  const rawKind = url.searchParams.get("kind")?.trim() || undefined;
  const parsedKind = rawKind ? portalItemKindSchema.safeParse(rawKind) : null;
  if (parsedKind && !parsedKind.success) {
    return adminJsonResponse(400, { code: "INVALID_KIND", error: "Invalid kind filter" });
  }

  const rawSeverity = url.searchParams.get("severity")?.trim() || undefined;
  const parsedSeverity = rawSeverity ? portalItemSeveritySchema.safeParse(rawSeverity) : null;
  if (parsedSeverity && !parsedSeverity.success) {
    return adminJsonResponse(400, { code: "INVALID_SEVERITY", error: "Invalid severity filter" });
  }

  const data = await listAdminPortalItems(db, {
    projectId: rawProjectId,
    status: parsedStatus?.success ? parsedStatus.data : undefined,
    kind: parsedKind?.success ? parsedKind.data : undefined,
    severity: parsedSeverity?.success ? parsedSeverity.data : undefined
  });

  return adminJsonResponse(200, data);
}
