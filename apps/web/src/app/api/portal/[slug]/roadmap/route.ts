import { getWebDbClient } from "../../../../../lib/db";
import {
  portalJsonResponse,
  resolvePortalViewer
} from "../../../../../lib/portal-auth";
import { getPortalRoadmap, getProjectBySlug } from "../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const { slug } = await context.params;
  const project = await getProjectBySlug(db, slug);
  if (!project || project.portalAccessMode === "disabled") {
    return portalJsonResponse(404, { code: "PORTAL_NOT_FOUND", error: "Portal not found" });
  }

  const auth = await resolvePortalViewer(db, request, project, {
    allowAdminBypassTeamGate: true
  });
  if (!auth.ok) {
    return portalJsonResponse(auth.status, { code: auth.code, error: auth.error });
  }

  const roadmap = await getPortalRoadmap(db, project);
  return portalJsonResponse(200, roadmap);
}
