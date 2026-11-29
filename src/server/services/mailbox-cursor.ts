import "server-only";

/**
 * Opaque keyset cursor for the mailbox list.
 *
 * The cursor contains only the last row's sort tuple (instant + thread id), so
 * it cannot be used to read another account or to inject SQL. Any malformed or
 * oversized value is rejected rather than silently restarting the page.
 */
const MAX_CURSOR_LENGTH = 400;

export class MailboxCursorError extends Error {
  constructor() {
    super("Invalid mailbox cursor");
    this.name = "MailboxCursorError";
  }
}

export interface MailboxCursor {
  lastMessageAt: Date;
  id: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function encodeMailboxCursor(lastMessageAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: lastMessageAt.toISOString(), i: id }), "utf8").toString(
    "base64url",
  );
}

/** Returns null when no cursor was supplied; throws for an unusable cursor. */
export function decodeMailboxCursor(value: string | null | undefined): MailboxCursor | null {
  if (!value) return null;
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH) throw new MailboxCursorError();
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new MailboxCursorError();

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new MailboxCursorError();
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MailboxCursorError();
  }
  const record = parsed as Record<string, unknown>;
  const instant = record.t;
  const id = record.i;
  if (typeof instant !== "string" || typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new MailboxCursorError();
  }
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) throw new MailboxCursorError();

  return { lastMessageAt: date, id };
}
