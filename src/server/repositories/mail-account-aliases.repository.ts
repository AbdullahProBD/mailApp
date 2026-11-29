import "server-only";

import { and, asc, desc, eq, sql } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { mailAccountAliases, mailAccounts } from "@/lib/db/schema";
import { MAX_ALIASES_PER_ACCOUNT, aliasInputSchema, type AliasInput } from "@/lib/mail/aliases";

export interface MailAccountAlias {
  id: string;
  accountId: string;
  address: string;
  displayName: string | null;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function toAlias(row: typeof mailAccountAliases.$inferSelect): MailAccountAlias {
  return {
    id: row.id,
    accountId: row.accountId,
    address: row.address,
    displayName: row.displayName ?? null,
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listAccountAliases(
  accountId: string,
  db: DbExecutor = getDb(),
): Promise<MailAccountAlias[]> {
  const rows = await db
    .select()
    .from(mailAccountAliases)
    .where(eq(mailAccountAliases.accountId, accountId))
    .orderBy(desc(mailAccountAliases.isDefault), asc(mailAccountAliases.address));
  return rows.map(toAlias);
}

/** All aliases, ordered so the page can group them without extra queries. */
export async function listAllAliases(db: DbExecutor = getDb()): Promise<MailAccountAlias[]> {
  const rows = await db
    .select()
    .from(mailAccountAliases)
    .orderBy(asc(mailAccountAliases.accountId), desc(mailAccountAliases.isDefault));
  return rows.map(toAlias);
}

async function addressTaken(
  accountId: string,
  address: string,
  excludeId: string | null,
  db: DbExecutor,
): Promise<boolean> {
  const rows = await db
    .select({ id: mailAccountAliases.id })
    .from(mailAccountAliases)
    .where(
      and(
        eq(mailAccountAliases.accountId, accountId),
        sql`lower(${mailAccountAliases.address}) = lower(${address})`,
        excludeId ? sql`${mailAccountAliases.id} <> ${excludeId}` : undefined,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export type AliasWriteResult =
  | { ok: true; alias: MailAccountAlias }
  | { ok: false; error: "account-not-found" | "duplicate" | "limit" | "not-found" };

export async function createAlias(
  accountId: string,
  input: AliasInput,
  db: DbExecutor = getDb(),
): Promise<AliasWriteResult> {
  const parsed = aliasInputSchema.parse(input);
  const address = parsed.address.toLowerCase();

  return db.transaction(async (tx) => {
    const account = await tx
      .select({ id: mailAccounts.id })
      .from(mailAccounts)
      .where(eq(mailAccounts.id, accountId))
      .limit(1);
    if (!account[0]) return { ok: false, error: "account-not-found" };

    const existing = await tx
      .select({ id: mailAccountAliases.id })
      .from(mailAccountAliases)
      .where(eq(mailAccountAliases.accountId, accountId));
    if (existing.length >= MAX_ALIASES_PER_ACCOUNT) return { ok: false, error: "limit" };
    if (await addressTaken(accountId, address, null, tx)) {
      return { ok: false, error: "duplicate" };
    }

    const makeDefault = parsed.isDefault || existing.length === 0;
    if (makeDefault) {
      await tx
        .update(mailAccountAliases)
        .set({ isDefault: false })
        .where(
          and(eq(mailAccountAliases.accountId, accountId), eq(mailAccountAliases.isDefault, true)),
        );
    }

    const rows = await tx
      .insert(mailAccountAliases)
      .values({
        accountId,
        address,
        displayName: parsed.displayName,
        isDefault: makeDefault,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error("Alias insert did not return a row");
    return { ok: true, alias: toAlias(row) };
  });
}

export async function updateAlias(
  id: string,
  input: AliasInput,
  db: DbExecutor = getDb(),
): Promise<AliasWriteResult> {
  const parsed = aliasInputSchema.parse(input);
  const address = parsed.address.toLowerCase();

  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ accountId: mailAccountAliases.accountId })
      .from(mailAccountAliases)
      .where(eq(mailAccountAliases.id, id))
      .limit(1);
    const current = existing[0];
    if (!current) return { ok: false, error: "not-found" };
    if (await addressTaken(current.accountId, address, id, tx)) {
      return { ok: false, error: "duplicate" };
    }

    if (parsed.isDefault) {
      await tx
        .update(mailAccountAliases)
        .set({ isDefault: false })
        .where(
          and(
            eq(mailAccountAliases.accountId, current.accountId),
            eq(mailAccountAliases.isDefault, true),
          ),
        );
    }

    const rows = await tx
      .update(mailAccountAliases)
      .set({
        address,
        displayName: parsed.displayName,
        isDefault: parsed.isDefault,
      })
      .where(eq(mailAccountAliases.id, id))
      .returning();
    const row = rows[0];
    if (!row) return { ok: false, error: "not-found" };
    return { ok: true, alias: toAlias(row) };
  });
}

/** Deleting the default promotes the oldest remaining alias. */
export async function deleteAlias(id: string, db: DbExecutor = getDb()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .delete(mailAccountAliases)
      .where(eq(mailAccountAliases.id, id))
      .returning({
        accountId: mailAccountAliases.accountId,
        isDefault: mailAccountAliases.isDefault,
      });
    const deleted = rows[0];
    if (!deleted) return false;

    if (deleted.isDefault) {
      const remaining = await tx
        .select({ id: mailAccountAliases.id })
        .from(mailAccountAliases)
        .where(eq(mailAccountAliases.accountId, deleted.accountId))
        .orderBy(asc(mailAccountAliases.createdAt))
        .limit(1);
      const next = remaining[0];
      if (next) {
        await tx
          .update(mailAccountAliases)
          .set({ isDefault: true })
          .where(eq(mailAccountAliases.id, next.id));
      }
    }
    return true;
  });
}

export async function setDefaultAlias(id: string, db: DbExecutor = getDb()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ accountId: mailAccountAliases.accountId })
      .from(mailAccountAliases)
      .where(eq(mailAccountAliases.id, id))
      .limit(1);
    const alias = rows[0];
    if (!alias) return false;

    await tx
      .update(mailAccountAliases)
      .set({ isDefault: false })
      .where(
        and(
          eq(mailAccountAliases.accountId, alias.accountId),
          eq(mailAccountAliases.isDefault, true),
        ),
      );
    await tx
      .update(mailAccountAliases)
      .set({ isDefault: true })
      .where(eq(mailAccountAliases.id, id));
    return true;
  });
}
