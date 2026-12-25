import { getWebDbClient } from "../../../../../lib/db";
import { authenticateCli, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import {
  setProjectAutoShipBodySchema,
  setProjectAutoShipPolicy
} from "../../../../../lib/auto-ship-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const auth = authenticateCli(request);
  if (!auth.ok) {
    return jsonResponse(auth.status, { code: auth.code, error: auth.error });
  }

  const parsed = await parseJsonBody(request, setProjectAutoShipBodySchema);
  if (!parsed.ok) return parsed.response;

  const { db } = getWebDbClient();
  const result = await setProjectAutoShipPolicy(db, {
    ...parsed.data,
    actor: "owner:cli"
  });

  if (!result.ok) {
    return jsonResponse(result.status, {
      code: result.code,
      error: result.error
    });
  }

  return jsonResponse(200, result);
}
