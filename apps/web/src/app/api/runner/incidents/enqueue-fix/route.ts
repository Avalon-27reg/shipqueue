import { getWebDbClient } from "../../../../../lib/db";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import {
  enqueueIncidentFix,
  enqueueIncidentFixBodySchema
} from "../../../../../lib/self-improve-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, enqueueIncidentFixBodySchema);
  if (!parsed.ok) return parsed.response;

  const result = await enqueueIncidentFix(db, runner.id, parsed.data);
  return jsonResponse(result.status, result.body);
}
