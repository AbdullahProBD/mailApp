import { NextResponse } from "next/server";
import { z } from "zod";

import { MAILBOX_PAGE_SIZE, MAILBOX_VIEWS, MAX_MAILBOX_PAGE_SIZE } from "@/lib/mail/mailbox";
import {
  listMailboxNavigation,
  listMailboxThreads,
} from "@/server/repositories/mailbox.repository";
import { getOwner } from "@/server/services/auth.service";
import { MailboxCursorError } from "@/server/services/mailbox-cursor";
import { toMailboxPageView } from "@/server/services/mailbox-view.service";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  accountId: z.uuid().optional(),
  folderId: z.uuid().optional(),
  view: z.enum(MAILBOX_VIEWS).optional(),
  cursor: z.string().min(1).max(400).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_MAILBOX_PAGE_SIZE).default(MAILBOX_PAGE_SIZE),
});

function optionalParam(params: URLSearchParams, name: string): string | undefined {
  const value = params.get(name);
  return value && value.length > 0 ? value : undefined;
}

/** Owner-only cursor feed for the virtualised mailbox list. */
export async function GET(request: Request) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const parsed = querySchema.safeParse({
    accountId: optionalParam(url.searchParams, "accountId"),
    folderId: optionalParam(url.searchParams, "folderId"),
    view: optionalParam(url.searchParams, "view"),
    cursor: optionalParam(url.searchParams, "cursor"),
    limit: optionalParam(url.searchParams, "limit"),
  });
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400 });
  }

  try {
    const page = await listMailboxThreads(parsed.data);
    const view = toMailboxPageView(page, authenticated.owner);
    // Counts only change per query scope, so they are refreshed with the first
    // page and skipped for cursor loads.
    const navigation = parsed.data.cursor
      ? undefined
      : await listMailboxNavigation(parsed.data.accountId);
    return NextResponse.json(
      { ok: true, ...view, ...(navigation ? { navigation } : {}) },
      { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
    );
  } catch (error) {
    if (error instanceof MailboxCursorError) {
      return NextResponse.json({ ok: false, error: "invalid-cursor" }, { status: 400 });
    }
    throw error;
  }
}
