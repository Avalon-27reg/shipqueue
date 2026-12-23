import { getWebDbClient } from "../../../../../lib/db";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import {
  upsertProviderHealth,
  upsertProviderHealthBodySchema
} from "../../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, upsertProviderHealthBodySchema);
  if (!parsed.ok) return parsed.response;

  const provider = await upsertProviderHealth(db, parsed.data);
  return jsonResponse(200, { provider });
}
