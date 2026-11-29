import { NextResponse } from "next/server";
import { z } from "zod";

import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { syncMailAccount } from "@/server/services/mail-sync/sync.service";
import { consumeDistributedRateLimit } from "@/server/services/rate-limit.service";

export const dynamic = "force-dynamic";

const STATUS: Record<string, number> = {
  locked: 409,
  "account-not-found": 404,
};

/** Manual resync for one account. Expensive, so owner-only and rate-limited. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ accountId: string }> },
) {
  try {
    assertSameOrigin(request.headers);
  } catch {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 403 });
  }

  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const { accountId } = await params;
  if (!z.uuid().safeParse(accountId).success) {
    return NextResponse.json({ ok: false, error: "account-not-found" }, { status: 404 });
  }

  const rate = await consumeDistributedRateLimit({
    key: `mail:sync:manual:${authenticated.owner.id}`,
    limit: 10,
    windowSeconds: 15 * 60,
  });
  if (!rate.allowed) {
    return NextResponse.json(
      { ok: false, error: "rate", message: "Too many syncs. Try again in a few minutes." },
      { status: 429 },
    );
  }

  const result = await syncMailAccount(accountId);
  const status = result.ok ? 200 : (STATUS[result.error] ?? 502);
  return NextResponse.json(result, {
    status,
    headers: { "cache-control": "no-store" },
  });
}
