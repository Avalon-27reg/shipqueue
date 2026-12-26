import { z } from "zod";
import { authenticateAdminRequest } from "../../../../../../lib/admin-auth";
import { getWebDbClient } from "../../../../../../lib/db";
import {
  portalJsonResponse,
  resolvePortalViewer
} from "../../../../../../lib/portal-auth";
import {
  getPortalAttachmentForViewer,
  getProjectBySlug
} from "../../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string; id: string }> }
): Promise<Response> {
  const { slug, id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return portalJsonResponse(400, {
      code: "INVALID_ATTACHMENT_ID",
      error: "id must be a valid UUID"
    });
  }

  const { db } = getWebDbClient();
  const project = await getProjectBySlug(db, slug);
  if (!project) {
    return portalJsonResponse(404, { code: "PORTAL_NOT_FOUND", error: "Portal not found" });
  }

  const adminSession = await authenticateAdminRequest(db, request);
  const isAdmin = adminSession !== null;

  let viewer = null;
  if (!isAdmin) {
    if (project.portalAccessMode === "disabled") {
      return portalJsonResponse(404, { code: "PORTAL_NOT_FOUND", error: "Portal not found" });
    }
    const auth = await resolvePortalViewer(db, request, project);
    if (!auth.ok) {
      return portalJsonResponse(auth.status, { code: auth.code, error: auth.error });
    }
    viewer = auth.viewer;
  }

  const result = await getPortalAttachmentForViewer(db, project, id, viewer, isAdmin);
  if (!result.ok) {
    return portalJsonResponse(result.status, { code: result.code, error: result.error });
  }

  return new Response(new Uint8Array(result.contentBytes), {
    status: 200,
    headers: {
      "Content-Type": result.mimeType,
      "Content-Length": String(result.contentBytes.length),
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex, nofollow"
    }
  });
}
