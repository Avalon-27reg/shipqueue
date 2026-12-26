import { authenticateCli, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import { getWebDbClient } from "../../../../../lib/db";
import {
  cliMintTicketBodySchema,
  mintPortalBridgeTicketForCli
} from "../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const auth = authenticateCli(request, { allowBridgeToken: true });
  if (!auth.ok) {
    return jsonResponse(auth.status, { code: auth.code, error: auth.error });
  }

  const parsed = await parseJsonBody(request, cliMintTicketBodySchema);
  if (!parsed.ok) return parsed.response;

  const { db } = getWebDbClient();
  const result = await mintPortalBridgeTicketForCli(db, parsed.data);
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }

  return jsonResponse(200, {
    ticket: result.ticket,
    slug: result.slug,
    expires_at: result.expires_at,
    bridge_path: result.bridge_path
  });
}
