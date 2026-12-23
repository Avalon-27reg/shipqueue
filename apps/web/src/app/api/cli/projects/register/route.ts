import { getWebDbClient } from "../../../../../lib/db";
import { authenticateCli, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import { registerProject, registerProjectBodySchema } from "../../../../../lib/cli-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const auth = authenticateCli(request);
  if (!auth.ok) {
    return jsonResponse(auth.status, { code: auth.code, error: auth.error });
  }

  const parsed = await parseJsonBody(request, registerProjectBodySchema);
  if (!parsed.ok) return parsed.response;

  const { db } = getWebDbClient();
  const project = await registerProject(db, parsed.data);
  return jsonResponse(200, { project });
}
