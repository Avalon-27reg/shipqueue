import { z } from "zod";
import { getWebDbClient } from "../../../../../lib/db";
import {
  ADMIN_SESSION_TTL_SEC,
  adminJsonResponse,
  buildSessionSetCookieHeader,
  checkAdminLoginRateLimit,
  clearAdminLoginFailures,
  createAdminSession,
  extractClientIp,
  recordAdminLoginFailure,
  shouldUseSecureCookie,
  verifyAdminPassword
} from "../../../../../lib/admin-auth";

export const dynamic = "force-dynamic";

const loginBodySchema = z
  .object({
    password: z.string().min(1).max(1024)
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const ip = extractClientIp(request);
  const limitCheck = checkAdminLoginRateLimit(ip);
  if (!limitCheck.allowed) {
    return adminJsonResponse(
      429,
      {
        code: "RATE_LIMITED",
        error: "Слишком много неудачных попыток входа. Повторите позже.",
        retry_after_sec: limitCheck.retryAfterSec
      },
      {
        "Retry-After": String(limitCheck.retryAfterSec)
      }
    );
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return adminJsonResponse(400, {
      code: "INVALID_JSON",
      error: "Некорректное тело запроса"
    });
  }

  const parsed = loginBodySchema.safeParse(raw);
  if (!parsed.success) {
    recordAdminLoginFailure(ip);
    return adminJsonResponse(400, {
      code: "VALIDATION_ERROR",
      error: "Введите пароль"
    });
  }

  const configuredHash = process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH?.trim();
  if (!configuredHash) {
    return adminJsonResponse(503, {
      code: "ADMIN_AUTH_NOT_CONFIGURED",
      error: "SHIPQUEUE_ADMIN_PASSWORD_HASH не задан на сервере"
    });
  }

  if (!verifyAdminPassword(parsed.data.password, configuredHash)) {
    recordAdminLoginFailure(ip);
    return adminJsonResponse(401, {
      code: "INVALID_CREDENTIALS",
      error: "Неверный пароль"
    });
  }

  clearAdminLoginFailures(ip);

  const { db } = getWebDbClient();
  const session = await createAdminSession(db);
  const secure = shouldUseSecureCookie(request);

  return adminJsonResponse(
    200,
    {
      authenticated: true,
      csrf_token: session.csrfToken,
      expires_at: session.expiresAt.toISOString()
    },
    {
      "Set-Cookie": buildSessionSetCookieHeader(
        session.sessionToken,
        ADMIN_SESSION_TTL_SEC,
        secure
      )
    }
  );
}
