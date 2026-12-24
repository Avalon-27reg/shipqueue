import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse } from "../../../../lib/auth";
import { reconcileBodySchema, reconcileRunnerRuns } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  let options: { git_sha?: string | null; boot_id?: string | null } | undefined;
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return jsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON request body" });
    }
    const parsed = reconcileBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      return jsonResponse(400, {
        code: "VALIDATION_ERROR",
        error: "Request validation failed",
        issues: parsed.error.issues
      });
    }
    options = parsed.data;
  }

  const result = await reconcileRunnerRuns(db, runner.id, options);
  return jsonResponse(200, result);
}
