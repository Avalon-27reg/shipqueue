import { z } from "zod";
import { getWebDbClient } from "../../../../../lib/db";
import { authenticateRunner, jsonResponse } from "../../../../../lib/auth";
import { getRunnerRunContext } from "../../../../../lib/runner-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return jsonResponse(400, { code: "INVALID_RUN_ID", error: "id must be a valid UUID" });
  }

  const result = await getRunnerRunContext(db, runner.id, id);
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }

  return jsonResponse(200, result.data);
}
