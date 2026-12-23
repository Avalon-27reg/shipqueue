import { getWebDbClient } from "../../../../../lib/db";
import { authenticateCli, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import { registerProject, registerProjectBodySchema } from "../../../../../lib/cli-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const caller = await authenticateCli(db, request);
  if (!caller) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing CLI token" });
  }

  const parsed = await parseJsonBody(request, registerProjectBodySchema);
  if (!parsed.ok) return parsed.response;

  const project = await registerProject(db, parsed.data);
  return jsonResponse(200, { project });
}
