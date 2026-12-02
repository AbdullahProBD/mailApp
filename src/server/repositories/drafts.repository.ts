import "server-only";

import { and, desc, eq, inArray, notExists } from "drizzle-orm";
import type { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { drafts, mailAccountAliases, mailAccounts, scheduledEmails } from "@/lib/db/schema";
import type { DraftAttachment } from "@/lib/mail/attachments";
import {
  createDraftSchema,
  draftFieldsSchema,
  updateDraftSchema,
  recipientListSchema,
  type CreateDraftInput,
  type DraftFields,
  type DraftKind,
  type DraftRecord,
  type DraftSummary,
  type UpdateDraftInput,
} from "@/lib/mail/compose";
import { listDraftAttachmentMetadata } from "./draft-attachments.repository";

function toDraftRecord(
  row: typeof drafts.$inferSelect,
  attachments: DraftAttachment[] = [],
): DraftRecord {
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
    attachments,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Loads the current attachment metadata for a draft row. */
async function loadDraftRecord(
  row: typeof drafts.$inferSelect,
  db: DbExecutor,
): Promise<DraftRecord> {
  return toDraftRecord(row, await listDraftAttachmentMetadata(row.id, db));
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
    .where(
      and(
        options.accountId ? eq(drafts.accountId, options.accountId) : undefined,
        // A draft that is actively queued for delivery is not "a draft" to the
        // owner any more. Failed and cancelled rows make it reappear so it can
        // be fixed and scheduled again.
        notExists(
          db
            .select({ id: scheduledEmails.id })
            .from(scheduledEmails)
            .where(
              and(
                eq(scheduledEmails.draftId, drafts.id),
                inArray(scheduledEmails.state, ["scheduled", "sending"]),
              ),
            ),
        ),
      ),
    )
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
  return row ? await loadDraftRecord(row, db) : null;
}

export type CreateDraftResult =
  { ok: true; draft: DraftRecord } | { ok: false; error: "account-not-found" | "invalid-alias" };

const createPopulatedDraftSchema = createDraftSchema.extend(draftFieldsSchema.shape);
export type CreatePopulatedDraftInput = z.input<typeof createPopulatedDraftSchema>;

async function insertDraft(
  values: {
    accountId: string;
    kind: DraftKind;
    inReplyToMessageId: string | null;
    fromAliasId: string | null;
    fields: DraftFields;
  },
  db: DbExecutor,
): Promise<DraftRecord> {
  const rows = await db
    .insert(drafts)
    .values({
      accountId: values.accountId,
      kind: values.kind,
      inReplyToMessageId: values.inReplyToMessageId,
      fromAliasId: values.fromAliasId,
      toAddresses: values.fields.to,
      ccAddresses: values.fields.cc,
      bccAddresses: values.fields.bcc,
      subject: values.fields.subject,
      bodyHtml: values.fields.bodyHtml,
      bodyText: values.fields.bodyText,
      attachments: [],
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("Draft insert did not return a row");
  return toDraftRecord(row);
}

async function assertAccountAndAlias(
  accountId: string,
  fromAliasId: string | null,
  db: DbExecutor,
): Promise<"ok" | "account-not-found" | "invalid-alias"> {
  const account = await db
    .select({ id: mailAccounts.id })
    .from(mailAccounts)
    .where(eq(mailAccounts.id, accountId))
    .limit(1);
  if (!account[0]) return "account-not-found";

  if (fromAliasId && !(await aliasBelongsToAccount(fromAliasId, accountId, db))) {
    return "invalid-alias";
  }
  return "ok";
}

export async function createDraft(
  input: CreateDraftInput,
  db: DbExecutor = getDb(),
): Promise<CreateDraftResult> {
  const parsed = createDraftSchema.parse(input);
  const check = await assertAccountAndAlias(parsed.accountId, parsed.fromAliasId ?? null, db);
  if (check !== "ok") return { ok: false, error: check };

  const draft = await insertDraft(
    {
      accountId: parsed.accountId,
      kind: parsed.kind,
      inReplyToMessageId: parsed.inReplyToMessageId ?? null,
      fromAliasId: parsed.fromAliasId ?? null,
      fields: {
        to: [],
        cc: [],
        bcc: [],
        subject: "",
        bodyHtml: "",
        bodyText: "",
        fromAliasId: parsed.fromAliasId ?? null,
      },
    },
    db,
  );
  return { ok: true, draft };
}

/**
 * Inserts an already populated draft in one write. Reply creation must expose
 * the composer's first version (1), not create an empty row and bump it.
 */
export async function createDraftWithFields(
  input: CreatePopulatedDraftInput,
  db: DbExecutor = getDb(),
): Promise<CreateDraftResult> {
  const parsed = createPopulatedDraftSchema.parse(input);
  const fromAliasId = parsed.fromAliasId ?? null;
  const check = await assertAccountAndAlias(parsed.accountId, fromAliasId, db);
  if (check !== "ok") return { ok: false, error: check };

  const draft = await insertDraft(
    {
      accountId: parsed.accountId,
      kind: parsed.kind,
      inReplyToMessageId: parsed.inReplyToMessageId ?? null,
      fromAliasId,
      fields: {
        to: parsed.to,
        cc: parsed.cc,
        bcc: parsed.bcc,
        subject: parsed.subject,
        bodyHtml: parsed.bodyHtml,
        bodyText: parsed.bodyText,
        fromAliasId,
      },
    },
    db,
  );
  return { ok: true, draft };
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
      ...(latest[0] ? { current: await loadDraftRecord(latest[0], db) } : {}),
    };
  }
  return { ok: true, draft: await loadDraftRecord(row, db) };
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
