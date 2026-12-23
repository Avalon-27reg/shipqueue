import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../lib/auth";
import { appendRedactedRunEvent, eventBodySchema } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, eventBodySchema);
  if (!parsed.ok) return parsed.response;

  const result = await appendRedactedRunEvent(db, runner.id, parsed.data);
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }
  const { event } = result;
  return jsonResponse(201, {
    event: {
      id: event.id,
      run_id: event.runId,
      project_id: event.projectId,
      seq: event.seq,
      event_type: event.eventType,
      level: event.level,
      message: event.message,
      payload_json: event.payloadJson,
      created_at: event.createdAt.toISOString()
    }
  });
}
