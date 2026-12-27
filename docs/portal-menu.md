# Product Portal Menu Integration Guide (`/p/[slug]`)

This guide shows how to add an **"Ideas & Bugs" ("Идеи и баги")** menu item to any web application or Telegram bot so users can report bugs, propose ideas, vote on requests, and follow the live delivery queue at `https://shipqueue.example.com/p/acme-crm`.

## 1. Portal Access Modes & Query Parameters

Each project in `/admin` -> **Portal** can run in one of three access modes:

| Mode | Intended Audience | How Users Authenticate |
|---|---|---|
| `disabled` | Off (default) | `/p/<slug>` and `/api/portal/<slug>/*` return `404`. |
| `public` | External users / open roadmap | Anonymous `HttpOnly` cookie `sq_pub_<slug>` minted on first write; direct link to `/p/<slug>` needs no secrets. |
| `team_bridge` | Internal staff / closed product teams | Short-lived, single-use signed `sq_ticket` exchanged at `/api/portal/<slug>/bridge` into a 2-hour `HttpOnly; Secure; SameSite=Lax; Path=/` cookie `sq_team_<slug>` (plus optional fallback team code). |

### Supported Query Parameters

Both `/p/<slug>` and `/api/portal/<slug>/bridge` accept optional context parameters that prefill the submission form:

| Parameter | Example | Validation & Sanitization |
|---|---|---|
| `from` | `/deals` | Relative screen path or screen label (`<= 120` chars). `sanitizeSourceScreen` strips `?query` and `#hash` and rejects schemes (`http://`, `javascript:`), protocol-relative URLs (`//`), and `..` traversal so host URL tokens/PII are never stored. |
| `v` | `v12` | Build or release tag (`[A-Za-z0-9._+-]`, `<= 64` chars). |
| `type` | `bug` or `idea` | Optional. Opens the submission modal pre-selected to bugs or ideas. |
| `sq_ticket` | `<payload>.<sig>` | Single-use HMAC-SHA256 bridge ticket (used for `team_bridge` portals). |

When `/api/portal/<slug>/bridge` receives a valid `sq_ticket`, it verifies the signature and TTL, atomically burns `jti` in `portal_consumed_tickets`, sets `sq_team_<slug>`, and responds with **`303 See Other`** (`Referrer-Policy: no-referrer`, `Cache-Control: private, no-store`) to `/p/<slug>?from=...&v=...` with `sq_ticket` stripped from the URL.

> Note: Opening `/p/<slug>?sq_ticket=...` directly also works (the page redirects server-side to `/api/portal/<slug>/bridge?...`), but linking straight to `/api/portal/<slug>/bridge` avoids an extra redirect hop.

---

## 2. Bridge Ticket Contract (`sq_ticket`)

For `team_bridge` projects, generate a `bridge_secret` in `/admin` -> **Portal** (shown once on creation or rotation) and store it strictly on your backend (for example `SHIPQUEUE_PORTAL_BRIDGE_SECRET`). Never place `bridge_secret` in client-side code.

### Payload & Signing Rules

1. Build a strict JSON object with these exact keys:

   ```json
   {
     "slug": "acme-crm",
     "actor_uid": "user_42",
     "role_label": "Manager",
     "exp": 1766647941,
     "jti": "8f3c1e7a9b4d2f60a1c3e5b7d9f01234"
   }
   ```

   - `slug`: project slug (`^[a-z0-9-]+$`, 1–80 chars; `project` is also accepted as a backward-compatible alias).
   - `actor_uid`: stable, opaque, non-PII user identifier (1–128 chars, e.g. internal user ID `"user_42"` or `"tg:123456789"`). **Never pass emails, phone numbers, or full names.**
   - `role_label`: short optional role label (`<= 64` chars, e.g. `"Manager"` or `""`).
   - `exp`: integer Unix timestamp in seconds (`now < exp <= now + 300`, maximum TTL is **300 seconds**; an optional `iat` claim is also accepted when `iat < exp` and `exp - iat <= 300`).
   - `jti`: cryptographically random single-use nonce (`8..128` chars). Reusing a ticket returns `401 TICKET_REPLAYED`.

2. Encode the JSON UTF-8 bytes using **unpadded** RFC 4648 `base64url`:

   ```text
   encoded_payload = base64url(utf8(json))
   ```

3. Compute `HMAC-SHA256(key = utf8(bridge_secret), message = utf8(encoded_payload))` and encode the 32-byte MAC as unpadded `base64url`:

   ```text
   sq_ticket = encoded_payload + "." + base64url(hmac_sha256)
   ```

> **Rotation safety:** Rotating `bridge_secret` in `/admin` immediately revokes tickets signed with the old key without breaking existing authors' access to their private bugs, votes, or Telegram subscriptions (ShipQueue derives `voter_hash` from a separate server-side `portal_identity_secret`).

For quick testing or operational scripts, you can also mint a ticket via the ShipQueue CLI (`--ttl` accepts an integer from `10` to `300` seconds):

```bash
SHIPQUEUE_API_URL="https://shipqueue.example.com" \
SHIPQUEUE_CLI_TOKEN="your-cli-token" \
node apps/runner/dist/cli.js portal mint-ticket \
  --project acme-crm \
  --uid user_42 \
  --role Manager \
  --ttl 300
```

---

## 3. Integration Templates

### 3.1 Next.js App Router (`team_bridge`)

Use a native **`<a>`** tag (never `next/link` `<Link>`) so Next.js RSC prefetch never calls `/api/portal-bridge` in the background and prematurely mints or consumes a single-use ticket.

**Menu item component (`components/portal-menu-link.tsx`):**

```tsx
"use client";

import { usePathname } from "next/navigation";

export function PortalMenuLink() {
  const pathname = usePathname() || "/";
  const version = process.env.NEXT_PUBLIC_APP_VERSION ?? "v1";
  const href = `/api/portal-bridge?from=${encodeURIComponent(pathname)}&v=${encodeURIComponent(version)}`;

  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      Ideas &amp; Bugs
    </a>
  );
}
```

**Server Route Handler (`app/api/portal-bridge/route.ts`):**

```ts
import crypto from "node:crypto";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const PORTAL_BASE_URL = "https://shipqueue.example.com";
const PROJECT_SLUG = "acme-crm";

function signPortalTicket(
  secret: string,
  actorUid: string,
  roleLabel: string,
  ttlSec = 300
): string {
  const payload = {
    slug: PROJECT_SLUG,
    actor_uid: actorUid,
    role_label: roleLabel,
    exp: Math.floor(Date.now() / 1000) + Math.min(ttlSec, 300),
    jti: crypto.randomBytes(16).toString("hex")
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded, "utf8").digest("base64url");
  return `${encoded}.${sig}`;
}

export async function GET(request: Request) {
  // Replace with your app's authenticated session lookup (never trust client-supplied user IDs)
  const session = await getCurrentUserSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const secret = process.env.SHIPQUEUE_PORTAL_BRIDGE_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Portal bridge is not configured" }, { status: 503 });
  }

  const reqUrl = new URL(request.url);
  const from = reqUrl.searchParams.get("from") ?? "/";
  const version = reqUrl.searchParams.get("v") ?? "";
  const type = reqUrl.searchParams.get("type");

  const ticket = signPortalTicket(secret, String(session.userId), session.roleLabel ?? "");
  const target = new URL(`/api/portal/${PROJECT_SLUG}/bridge`, PORTAL_BASE_URL);
  target.searchParams.set("sq_ticket", ticket);
  if (from) target.searchParams.set("from", from);
  if (version) target.searchParams.set("v", version);
  if (type === "bug" || type === "idea") target.searchParams.set("type", type);

  return new Response(null, {
    status: 303,
    headers: {
      Location: target.toString(),
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer"
    }
  });
}
```

### 3.2 Static SPA (TypeScript / HTML, `public` Portal)

For a `public` portal, keep zero secrets in the frontend bundle and link directly to `/p/<slug>` with the current pathname (excluding query strings and hash fragments).

**TypeScript module (`src/portal-link.ts`, for Vite / React / Vue SPAs):**

```ts
const PORTAL_URL = "https://shipqueue.example.com/p/acme-crm";

export function buildPublicPortalHref(appVersion: string, type?: "bug" | "idea"): string {
  const url = new URL(PORTAL_URL);
  url.searchParams.set("from", window.location.pathname || "/");
  if (appVersion) url.searchParams.set("v", appVersion);
  if (type) url.searchParams.set("type", type);
  return url.toString();
}
```

**Standalone HTML snippet (copy-paste ready, no bundler required):**

```html
<a
  id="portal-menu-link"
  href="https://shipqueue.example.com/p/acme-crm"
  target="_blank"
  rel="noopener noreferrer"
>
  Ideas &amp; Bugs
</a>
<script type="module">
  const link = document.getElementById("portal-menu-link");
  if (link instanceof HTMLAnchorElement) {
    const url = new URL("https://shipqueue.example.com/p/acme-crm");
    url.searchParams.set("from", window.location.pathname || "/");
    url.searchParams.set("v", "v12");
    link.href = url.toString();
  }
</script>
```

> If a static SPA connects to a `team_bridge` portal, point `<a target="_blank" rel="noopener noreferrer">` to a backend `/portal-bridge` redirect endpoint (as in sections 3.1 or 3.3) or enable the optional team access code in `/admin` -> **Portal** — never ship `bridge_secret` in browser code.

### 3.3 Python / Flask (`team_bridge`)

**Menu template (`templates/nav.html`):**

```html
<a
  href="{{ url_for('portal.portal_bridge', from_page=request.path) }}"
  target="_blank"
  rel="noopener noreferrer"
>
  Ideas &amp; Bugs
</a>
```

**Server route (`portal_bridge.py`):**

```python
import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from urllib.parse import urlencode

from flask import Blueprint, abort, g, redirect, request

bp = Blueprint("portal", __name__)

PORTAL_BASE_URL = "https://shipqueue.example.com"
PROJECT_SLUG = "acme-crm"
APP_VERSION = os.environ.get("APP_VERSION", "v12")


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_portal_ticket(secret: str, actor_uid: str, role_label: str = "", ttl_sec: int = 300) -> str:
    payload = {
        "slug": PROJECT_SLUG,
        "actor_uid": actor_uid,
        "role_label": role_label,
        "exp": int(time.time()) + min(ttl_sec, 300),
        "jti": secrets.token_hex(16),
    }
    encoded = _b64url(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    sig = _b64url(hmac.new(secret.encode("utf-8"), encoded.encode("utf-8"), hashlib.sha256).digest())
    return f"{encoded}.{sig}"


@bp.route("/portal-bridge")
def portal_bridge():
    # Replace with your Flask auth check (e.g. flask_login.current_user)
    if not getattr(g, "user", None):
        abort(401)

    secret = os.environ.get("SHIPQUEUE_PORTAL_BRIDGE_SECRET", "")
    if not secret:
        abort(503)

    ticket = sign_portal_ticket(
        secret=secret,
        actor_uid=str(g.user.id),
        role_label=getattr(g.user, "role_label", ""),
    )
    params = {"sq_ticket": ticket, "v": APP_VERSION}
    from_page = request.args.get("from_page", "").strip()
    if from_page:
        params["from"] = from_page

    target = f"{PORTAL_BASE_URL}/api/portal/{PROJECT_SLUG}/bridge?{urlencode(params)}"
    resp = redirect(target, code=303)
    resp.headers["Cache-Control"] = "private, no-store"
    resp.headers["Referrer-Policy"] = "no-referrer"
    return resp
```

### 3.4 Telegram Bot (`/feedback` with Auto-Minted 5-Minute `sq_ticket`)

For closed (`team_bridge`) products with a Telegram bot, mint a fresh 5-minute `sq_ticket` per `/feedback` request and send an inline button (or disable link previews so Telegram's URL preview crawler cannot consume the single-use `jti` before the user taps it):

```ts
import crypto from "node:crypto";

const PORTAL_BASE_URL = "https://shipqueue.example.com";
const PROJECT_SLUG = "acme-crm";

export function buildTelegramFeedbackUrl(input: {
  bridgeSecret: string;
  telegramUserId: number | string;
  roleLabel?: string;
  botVersion?: string;
}): string {
  const payload = {
    slug: PROJECT_SLUG,
    actor_uid: `tg:${input.telegramUserId}`,
    role_label: input.roleLabel ?? "Telegram",
    exp: Math.floor(Date.now() / 1000) + 300,
    jti: crypto.randomBytes(16).toString("hex")
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", input.bridgeSecret)
    .update(encoded, "utf8")
    .digest("base64url");

  const url = new URL(`/api/portal/${PROJECT_SLUG}/bridge`, PORTAL_BASE_URL);
  url.searchParams.set("sq_ticket", `${encoded}.${sig}`);
  url.searchParams.set("from", "telegram-bot");
  if (input.botVersion) url.searchParams.set("v", input.botVersion);
  return url.toString();
}

// Example Telegram Bot API sendMessage payload for `/feedback`:
export function buildFeedbackMessagePayload(chatId: number | string, feedbackUrl: string) {
  return {
    chat_id: chatId,
    text: "Open the Ideas & Bugs portal using this one-time link (valid for 5 minutes):",
    link_preview_options: { is_disabled: true },
    reply_markup: {
      inline_keyboard: [[{ text: "Open Ideas & Bugs", url: feedbackUrl }]]
    }
  };
}
```

> **Built-in ShipQueue runner bot:** When the ShipQueue daemon runs with Telegram enabled, subscribers can also link notifications directly via `/start sub_<token>` (generated in the portal's **My submissions** tab, 30-minute TTL), unlink via `/unsubscribe` or `/stop`, and open the configured portal via `/feedback`. Those private-chat subscriber commands are handled inside `apps/runner/src/telegram/subscriber-commands.ts` without granting access to any owner/runner controls.

---

## 4. Operational Checklist

- **No prefetch / no link previews on `sq_ticket` URLs:** Always use native `<a>` in Next.js and `link_preview_options: { is_disabled: true }` in Telegram so single-use `jti` tokens are not burned before the user opens the portal.
- **No PII in `actor_uid` or `from`:** Pass opaque internal IDs (e.g. `user_42`, `tg:123456`) and bare route paths (`pathname`, never `location.href` with query tokens).
- **Reverse proxy exposure:** Expose `/p/*` and `/api/portal/*` alongside `/admin`, `/api/admin/*`, `/_next/*`, and `/robots.txt`, while keeping `/api/runner/*` and `/api/cli/*` blocked (`404`) on external interfaces.
