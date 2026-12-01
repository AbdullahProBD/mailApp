import { NextResponse } from "next/server";
import { z } from "zod";

import { MAILBOX_PAGE_SIZE, MAX_MAILBOX_PAGE_SIZE } from "@/lib/mail/mailbox";
import { isEmptyMailSearch, MAX_SEARCH_LENGTH, parseMailSearch } from "@/lib/mail/search";
import { listMailboxThreads } from "@/server/repositories/mailbox.repository";
import { getOwner } from "@/server/services/auth.service";
import { MailboxCursorError } from "@/server/services/mailbox-cursor";
import { toMailboxPageView } from "@/server/services/mailbox-view.service";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  q: z.string().min(1).max(MAX_SEARCH_LENGTH),
  accountId: z.uuid().optional(),
  cursor: z.string().min(1).max(400).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_MAILBOX_PAGE_SIZE).default(MAILBOX_PAGE_SIZE),
});

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function optionalParam(params: URLSearchParams, name: string): string | undefined {
  const value = params.get(name);
  return value && value.length > 0 ? value : undefined;
}

/** Owner-only full-text and operator search across synced headers. */
export async function GET(request: Request) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }

  const url = new URL(request.url);
  const parsed = querySchema.safeParse({
    q: optionalParam(url.searchParams, "q"),
    accountId: optionalParam(url.searchParams, "accountId"),
    cursor: optionalParam(url.searchParams, "cursor"),
    limit: optionalParam(url.searchParams, "limit"),
  });
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }

  const search = parseMailSearch(parsed.data.q);
  if (isEmptyMailSearch(search)) {
    return NextResponse.json(
      {
        ok: false,
        error: "empty",
        message: "Enter a word or a supported operator to search.",
        warnings: search.warnings,
      },
      { status: 400, headers: HEADERS },
    );
  }

  try {
    const page = await listMailboxThreads(
      {
        view: "all",
        ...(parsed.data.accountId ? { accountId: parsed.data.accountId } : {}),
        ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
        limit: parsed.data.limit,
        search,
      },
      undefined,
    );
    return NextResponse.json(
      {
        ok: true,
        ...toMailboxPageView(page, authenticated.owner),
        warnings: search.warnings,
      },
      { headers: HEADERS },
    );
  } catch (error) {
    if (error instanceof MailboxCursorError) {
      return NextResponse.json(
        { ok: false, error: "invalid-cursor" },
        { status: 400, headers: HEADERS },
      );
    }
    throw error;
  }
}
