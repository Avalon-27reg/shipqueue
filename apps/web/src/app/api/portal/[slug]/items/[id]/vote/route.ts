import { z } from "zod";
import { getWebDbClient } from "../../../../../../../lib/db";
import {
  portalJsonResponse,
  resolvePortalViewer,
  verifyPortalMutationHeaders
} from "../../../../../../../lib/portal-auth";
import { getProjectBySlug, votePortalItem } from "../../../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();
const voteBodySchema = z
  .object({
    action: z.enum(["toggle", "add", "remove"]).default("toggle")
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string; id: string }> }
): Promise<Response> {
  const headerCheck = verifyPortalMutationHeaders(request);
  if (!headerCheck.ok) {
    return portalJsonResponse(headerCheck.status, {
      code: headerCheck.code,
      error: headerCheck.error
    });
  }

  const { slug, id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return portalJsonResponse(400, { code: "INVALID_ITEM_ID", error: "id must be a valid UUID" });
  }

  const { db } = getWebDbClient();
  const project = await getProjectBySlug(db, slug);
  if (!project || project.portalAccessMode === "disabled") {
    return portalJsonResponse(404, { code: "PORTAL_NOT_FOUND", error: "Portal not found" });
  }

  const auth = await resolvePortalViewer(db, request, project, {
    mintPublicCookieIfMissing: true,
    allowAdminBypassTeamGate: true
  });
  if (!auth.ok || !auth.viewer) {
    return portalJsonResponse(auth.ok ? 401 : auth.status, {
      code: auth.ok ? "PORTAL_UNAUTHORIZED" : auth.code,
      error: auth.ok ? "Authentication required" : auth.error
    });
  }

  let action: "toggle" | "add" | "remove" = "toggle";
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    try {
      const parsed = voteBodySchema.safeParse(JSON.parse(rawText));
      if (!parsed.success) {
        return portalJsonResponse(400, {
          code: "VALIDATION_ERROR",
          error: "Invalid vote action"
        });
      }
      action = parsed.data.action;
    } catch {
      return portalJsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON body" });
    }
  }

  const extraHeaders: Record<string, string> = {};
  if (auth.viewer.setCookieHeader) {
    extraHeaders["Set-Cookie"] = auth.viewer.setCookieHeader;
  }

  const result = await votePortalItem(db, project, id, auth.viewer, action);
  if (!result.ok) {
    return portalJsonResponse(
      result.status,
      { code: result.code, error: result.error },
      extraHeaders
    );
  }

  return portalJsonResponse(
    200,
    {
      item_id: result.item_id,
      votes_count: result.votes_count,
      viewer_has_voted: result.viewer_has_voted
    },
    extraHeaders
  );
}
