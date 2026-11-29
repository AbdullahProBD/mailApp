import "server-only";

import { eq } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { accountIcons, mailAccounts } from "@/lib/db/schema";

export interface StoredAccountIcon {
  contentType: string;
  bytes: Buffer;
  updatedAt: Date;
}

/** Replaces an account icon atomically and points the account at the route. */
export async function upsertAccountIcon(
  accountId: string,
  icon: { contentType: string; bytes: Buffer },
  db: DbExecutor = getDb(),
): Promise<string> {
  const version = Date.now();
  const url = `/api/accounts/${accountId}/icon?v=${String(version)}`;

  await db.transaction(async (tx) => {
    await tx.delete(accountIcons).where(eq(accountIcons.accountId, accountId));
    await tx.insert(accountIcons).values({
      accountId,
      contentType: icon.contentType,
      bytes: icon.bytes,
      sizeBytes: icon.bytes.length,
    });
    await tx.update(mailAccounts).set({ icon: url }).where(eq(mailAccounts.id, accountId));
  });

  return url;
}

export async function getAccountIcon(
  accountId: string,
  db: DbExecutor = getDb(),
): Promise<StoredAccountIcon | null> {
  const rows = await db
    .select()
    .from(accountIcons)
    .where(eq(accountIcons.accountId, accountId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return { contentType: row.contentType, bytes: row.bytes, updatedAt: row.updatedAt };
}
