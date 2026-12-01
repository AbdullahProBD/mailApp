import { after, NextResponse } from "next/server";

import { getRequestContext } from "@/lib/security/request-context";
import { consumeDistributedRateLimit } from "@/server/services/rate-limit.service";
import {
  parseMicrosoftNotifications,
  resolveMicrosoftNotifications,
} from "@/server/services/mail-push/microsoft-webhook.service";
import { syncMailAccount } from "@/server/services/mail-sync/sync.service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;
const MAX_BODY_CHARS = 512_000;
const MAX_VALIDATION_TOKEN_CHARS = 2048;

function validationToken(request: Request): string | null {
  const token = new URL(request.url).searchParams.get("validationToken");
  if (!token || token.length > MAX_VALIDATION_TOKEN_CHARS) return null;
  return /[\r\n]/u.test(token) ? null : token;
}

function validationResponse(token: string): NextResponse {
  return new NextResponse(token, {
    status: 200,
    headers: { ...HEADERS, "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * Graph subscription validation uses the same URL as notifications. The token
 * is echoed as plain text only; it is never stored or logged.
 */
export function GET(request: Request): NextResponse {
  const token = validationToken(request);
  return token ? validationResponse(token) : new NextResponse(null, { status: 405 });
}

export async function POST(request: Request): Promise<NextResponse> {
  const token = validationToken(request);
  if (token) return validationResponse(token);

  const { ipHash } = getRequestContext(request.headers);
  try {
    const limit = await consumeDistributedRateLimit({
      key: `webhook:microsoft:ip:${ipHash}`,
      limit: 120,
      windowSeconds: 60,
    });
    if (!limit.allowed) {
      return NextResponse.json(
        { ok: false },
        { status: 429, headers: { ...HEADERS, "retry-after": "60" } },
      );
    }
  } catch {
    // A webhook that cannot prove it is rate-limited is not acknowledged:
    // Graph retries, and the scheduled sync still runs in the meantime.
    return new NextResponse(null, { status: 503, headers: HEADERS });
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_CHARS) {
    return NextResponse.json({ ok: false }, { status: 413, headers: HEADERS });
  }

  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) {
    return NextResponse.json({ ok: false }, { status: 413, headers: HEADERS });
  }

  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400, headers: HEADERS });
  }

  const notifications = parseMicrosoftNotifications(input);
  if (!notifications) {
    return NextResponse.json({ ok: false }, { status: 400, headers: HEADERS });
  }

  let result;
  try {
    result = await resolveMicrosoftNotifications(notifications);
  } catch {
    return new NextResponse(null, { status: 503, headers: HEADERS });
  }

  if (result.accountIds.length > 0) {
    try {
      after(() =>
        Promise.allSettled(
          result.accountIds.map((accountId) => syncMailAccount(accountId, { limit: 100 })),
        ),
      );
    } catch {
      // The notification is still acknowledged; the scheduled sync will catch
      // up if background work cannot be scheduled in this runtime.
    }
  }

  return NextResponse.json(
    {
      ok: true,
      accepted: result.accepted,
      rejected: result.rejected,
      duplicates: result.duplicates,
    },
    { status: 202, headers: HEADERS },
  );
}
