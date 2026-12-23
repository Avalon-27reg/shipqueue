import { z } from "zod";
import { getWebDbClient } from "../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";
import { getRunArtifactById } from "../../../../../lib/admin-service";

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
    return adminJsonResponse(400, {
      code: "INVALID_ARTIFACT_ID",
      error: "id must be a valid UUID"
    });
  }

  const artifact = await getRunArtifactById(db, id);
  if (!artifact) {
    return adminJsonResponse(404, {
      code: "ARTIFACT_NOT_FOUND",
      error: "Artifact not found"
    });
  }

  return new Response(new Uint8Array(artifact.contentBytes), {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(artifact.contentBytes.length),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex, nofollow"
    }
  });
}
