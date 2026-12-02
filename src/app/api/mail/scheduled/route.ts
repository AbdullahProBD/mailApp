import { NextResponse } from "next/server";

import { listActiveScheduledEmails } from "@/server/repositories/scheduled-emails.repository";
import { getOwner } from "@/server/services/auth.service";

export const dynamic = "force-dynamic";

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

/**
 * Owner-only list of active scheduled sends.
 *
 * At most 100 rows, ordered by send time then batch position/id. Rows whose
 * draft no longer exists are omitted. The response never includes draft bodies,
 * attachment bytes or provider data.
 */
export async function GET() {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }

  const items = await listActiveScheduledEmails();
  return NextResponse.json({ ok: true, items }, { headers: HEADERS });
}
