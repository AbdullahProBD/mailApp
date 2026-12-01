import "server-only";

import { and, desc, eq } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { drafts, mailAccountAliases, mailAccounts } from "@/lib/db/schema";
import {
  createDraftSchema,
  updateDraftSchema,
  recipientListSchema,
  type CreateDraftInput,
  type DraftFields,
  type DraftKind,
  type DraftRecord,
  type DraftSummary,
  type UpdateDraftInput,
} from "@/lib/mail/compose";

function toDraftRecord(row: typeof drafts.$inferSelect): DraftRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    kind: row.kind as DraftKind,
    inReplyToMessageId: row.inReplyToMessageId ?? null,
    fromAliasId: row.fromAliasId ?? null,
    to: recipientListSchema.parse(row.toAddresses),
    cc: recipientListSchema.parse(row.ccAddresses),
    bcc: recipientListSchema.parse(row.bccAddresses),
    subject: row.subject ?? "",
    bodyHtml: row.bodyHtml ?? "",
    bodyText: row.bodyText ?? "",
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function aliasBelongsToAccount(
  aliasId: string,
  accountId: string,
  db: DbExecutor,
): Promise<boolean> {
  const rows = await db
    .select({ id: mailAccountAliases.id })
    .from(mailAccountAliases)
    .where(and(eq(mailAccountAliases.id, aliasId), eq(mailAccountAliases.accountId, accountId)))
    .limit(1);
  return rows.length > 0;
}

export async function listDrafts(
  options: { accountId?: string } = {},
  db: DbExecutor = getDb(),
): Promise<DraftSummary[]> {
  const rows = await db
    .select({
      draft: drafts,
      accountName: mailAccounts.displayName,
      accountAddress: mailAccounts.address,
      accountColor: mailAccounts.iconColor,
    })
    .from(drafts)
    .innerJoin(mailAccounts, eq(mailAccounts.id, drafts.accountId))
    .where(options.accountId ? eq(drafts.accountId, options.accountId) : undefined)
    .orderBy(desc(drafts.updatedAt))
    .limit(100);

  return rows.map(({ draft, accountName, accountAddress, accountColor }) => {
    const to = recipientListSchema.parse(draft.toAddresses);
    const record = toDraftRecord(draft);
    const recipients = [...to, ...record.cc, ...record.bcc].map((recipient) => recipient.address);
    return {
      id: draft.id,
      accountId: draft.accountId,
      accountName,
      accountAddress,
      accountColor: accountColor ?? null,
      kind: record.kind,
      subject: record.subject || "(no subject)",
      recipients,
      updatedAt: record.updatedAt,
    };
  });
}

export async function getDraft(
  draftId: string,
  db: DbExecutor = getDb(),
): Promise<DraftRecord | null> {
  const rows = await db.select().from(drafts).where(eq(drafts.id, draftId)).limit(1);
  const row = rows[0];
  return row ? toDraftRecord(row) : null;
}

export type CreateDraftResult =
  { ok: true; draft: DraftRecord } | { ok: false; error: "account-not-found" | "invalid-alias" };

export async function createDraft(
  input: CreateDraftInput,
  db: DbExecutor = getDb(),
): Promise<CreateDraftResult> {
  const parsed = createDraftSchema.parse(input);
  const account = await db
    .select({ id: mailAccounts.id })
    .from(mailAccounts)
    .where(eq(mailAccounts.id, parsed.accountId))
    .limit(1);
  if (!account[0]) return { ok: false, error: "account-not-found" };

  if (
    parsed.fromAliasId &&
    !(await aliasBelongsToAccount(parsed.fromAliasId, parsed.accountId, db))
  ) {
    return { ok: false, error: "invalid-alias" };
  }

  const rows = await db
    .insert(drafts)
    .values({
      accountId: parsed.accountId,
      kind: parsed.kind,
      inReplyToMessageId: parsed.inReplyToMessageId ?? null,
      fromAliasId: parsed.fromAliasId ?? null,
      toAddresses: [],
      ccAddresses: [],
      bccAddresses: [],
      subject: "",
      bodyHtml: "",
      bodyText: "",
      attachments: [],
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("Draft insert did not return a row");
  return { ok: true, draft: toDraftRecord(row) };
}

export type UpdateDraftResult =
  | { ok: true; draft: DraftRecord }
  | { ok: false; error: "not-found" | "conflict" | "invalid-alias"; current?: DraftRecord };

/** Saves one autosave batch, rejecting a stale version instead of overwriting. */
export async function updateDraft(
  draftId: string,
  input: UpdateDraftInput,
  db: DbExecutor = getDb(),
): Promise<UpdateDraftResult> {
  // The route validates the full payload; re-parsing keeps direct callers safe.
  const parsed = updateDraftSchema.parse(input);

  const currentRows = await db.select().from(drafts).where(eq(drafts.id, draftId)).limit(1);
  const currentRow = currentRows[0];
  if (!currentRow) return { ok: false, error: "not-found" };

  if (
    parsed.fromAliasId &&
    !(await aliasBelongsToAccount(parsed.fromAliasId, currentRow.accountId, db))
  ) {
    return { ok: false, error: "invalid-alias", current: toDraftRecord(currentRow) };
  }

  const fields: DraftFields = {
    to: parsed.to,
    cc: parsed.cc,
    bcc: parsed.bcc,
    subject: parsed.subject,
    bodyHtml: parsed.bodyHtml,
    bodyText: parsed.bodyText,
    fromAliasId: parsed.fromAliasId,
  };

  const rows = await db
    .update(drafts)
    .set({
      toAddresses: fields.to,
      ccAddresses: fields.cc,
      bccAddresses: fields.bcc,
      subject: fields.subject,
      bodyHtml: fields.bodyHtml,
      bodyText: fields.bodyText,
      fromAliasId: fields.fromAliasId,
      version: currentRow.version + 1,
      updatedAt: new Date(),
    })
    .where(and(eq(drafts.id, draftId), eq(drafts.version, parsed.version)))
    .returning();

  const row = rows[0];
  if (!row) {
    const latest = await db.select().from(drafts).where(eq(drafts.id, draftId)).limit(1);
    return {
      ok: false,
      error: "conflict",
      ...(latest[0] ? { current: toDraftRecord(latest[0]) } : {}),
    };
  }
  return { ok: true, draft: toDraftRecord(row) };
}

export async function deleteDraft(draftId: string, db: DbExecutor = getDb()): Promise<boolean> {
  const rows = await db.delete(drafts).where(eq(drafts.id, draftId)).returning({ id: drafts.id });
  return rows.length > 0;
}

/** Deletes only if the draft has not changed since the send snapshot. */
export async function deleteDraftIfVersion(
  draftId: string,
  version: number,
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const rows = await db
    .delete(drafts)
    .where(and(eq(drafts.id, draftId), eq(drafts.version, version)))
    .returning({ id: drafts.id });
  return rows.length > 0;
}
