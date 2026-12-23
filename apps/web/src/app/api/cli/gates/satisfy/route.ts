import { getWebDbClient } from "../../../../../lib/db";
import { authenticateCli, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import { satisfyExternalGate, satisfyGateBodySchema } from "../../../../../lib/cli-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const caller = await authenticateCli(db, request);
  if (!caller) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing CLI token" });
  }

  const parsed = await parseJsonBody(request, satisfyGateBodySchema);
  if (!parsed.ok) return parsed.response;

  const result = await satisfyExternalGate(db, parsed.data);
  if (!result.ok) {
    return jsonResponse(result.status, result.body);
  }
  return jsonResponse(200, { gate: result.gate });
}
