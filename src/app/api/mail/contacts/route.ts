import { NextResponse } from "next/server";

import { MAX_CONTACT_QUERY_CHARS, MAX_CONTACT_SUGGESTIONS } from "@/lib/mail/contacts";
import { getOwner } from "@/server/services/auth.service";
import { getContactSuggestions } from "@/server/services/contacts.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

/**
 * Owner-only recipient suggestions from synced correspondence.
 *
 * The response contains only the address and display name that already appear
 * in the owner's own mail. The query is capped and the result count is fixed.
 */
export async function GET(request: Request) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }

  const query = new URL(request.url).searchParams.get("q") ?? "";
  if (query.length > MAX_CONTACT_QUERY_CHARS) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }

  const contacts = await getContactSuggestions(query, { limit: MAX_CONTACT_SUGGESTIONS });
  return NextResponse.json({ ok: true, contacts }, { headers: HEADERS });
}
