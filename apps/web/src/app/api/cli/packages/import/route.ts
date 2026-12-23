import { importPackagesPayloadSchema } from "@shipqueue/contracts";
import { getWebDbClient } from "../../../../../lib/db";
import { authenticateCli, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import { importPackages } from "../../../../../lib/cli-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const auth = authenticateCli(request);
  if (!auth.ok) {
    return jsonResponse(auth.status, { code: auth.code, error: auth.error });
  }

  const parsed = await parseJsonBody(request, importPackagesPayloadSchema);
  if (!parsed.ok) return parsed.response;

  const { db } = getWebDbClient();
  const result = await importPackages(db, parsed.data);
  if (!result.ok) {
    return jsonResponse(result.status, result.body);
  }
  return jsonResponse(200, result.data);
}
