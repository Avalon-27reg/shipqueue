import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse } from "../../../../lib/auth";
import { listPendingCards } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const url = new URL(request.url);
  const rawSlugs = url.searchParams.getAll("project_slugs");
  const projectSlugs = rawSlugs
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  const rawIncludeFuture = url.searchParams.get("include_future_gates");
  const includeFutureGates = rawIncludeFuture === "1" || rawIncludeFuture === "true";

  const result = await listPendingCards(
    db,
    runner.id,
    projectSlugs.length > 0 ? projectSlugs : undefined,
    { include_future_gates: includeFutureGates }
  );

  return jsonResponse(200, result);
}
