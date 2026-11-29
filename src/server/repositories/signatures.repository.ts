import "server-only";

import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { mailAccounts, signatures } from "@/lib/db/schema";
import {
  MAX_SIGNATURES,
  signatureInputSchema,
  type SignatureInput,
} from "@/lib/signatures/signatures";

export interface Signature {
  id: string;
  name: string;
  bodyHtml: string;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function toSignature(row: typeof signatures.$inferSelect): Signature {
  return {
    id: row.id,
    name: row.name,
    bodyHtml: row.bodyHtml,
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Global signatures only; per-account variants are assigned from the same list. */
export async function listSignatures(db: DbExecutor = getDb()): Promise<Signature[]> {
  const rows = await db
    .select()
    .from(signatures)
    .where(isNull(signatures.accountId))
    .orderBy(desc(signatures.isDefault), asc(signatures.name));
  return rows.map(toSignature);
}

async function nameTaken(name: string, excludeId: string | null, db: DbExecutor): Promise<boolean> {
  const rows = await db
    .select({ id: signatures.id })
    .from(signatures)
    .where(
      and(
        isNull(signatures.accountId),
        sql`lower(${signatures.name}) = lower(${name})`,
        excludeId ? sql`${signatures.id} <> ${excludeId}` : undefined,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export type SignatureWriteResult =
  { ok: true; signature: Signature } | { ok: false; error: "duplicate" | "limit" | "not-found" };

export async function createSignature(
  input: SignatureInput,
  db: DbExecutor = getDb(),
): Promise<SignatureWriteResult> {
  const parsed = signatureInputSchema.parse(input);

  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: signatures.id })
      .from(signatures)
      .where(isNull(signatures.accountId));
    if (existing.length >= MAX_SIGNATURES) return { ok: false, error: "limit" };
    if (await nameTaken(parsed.name, null, tx)) return { ok: false, error: "duplicate" };

    const makeDefault = parsed.isDefault || existing.length === 0;
    if (makeDefault) {
      await tx
        .update(signatures)
        .set({ isDefault: false })
        .where(and(isNull(signatures.accountId), eq(signatures.isDefault, true)));
    }

    const rows = await tx
      .insert(signatures)
      .values({
        name: parsed.name,
        bodyHtml: parsed.bodyHtml,
        isDefault: makeDefault,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error("Signature insert did not return a row");
    return { ok: true, signature: toSignature(row) };
  });
}

export async function updateSignature(
  id: string,
  input: SignatureInput,
  db: DbExecutor = getDb(),
): Promise<SignatureWriteResult> {
  const parsed = signatureInputSchema.parse(input);

  return db.transaction(async (tx) => {
    if (await nameTaken(parsed.name, id, tx)) return { ok: false, error: "duplicate" };

    if (parsed.isDefault) {
      await tx
        .update(signatures)
        .set({ isDefault: false })
        .where(and(isNull(signatures.accountId), eq(signatures.isDefault, true)));
    }

    const rows = await tx
      .update(signatures)
      .set({
        name: parsed.name,
        bodyHtml: parsed.bodyHtml,
        isDefault: parsed.isDefault,
      })
      .where(and(eq(signatures.id, id), isNull(signatures.accountId)))
      .returning();
    const row = rows[0];
    if (!row) return { ok: false, error: "not-found" };
    return { ok: true, signature: toSignature(row) };
  });
}

/** Deleting the default promotes the next signature so the composer has one. */
export async function deleteSignature(id: string, db: DbExecutor = getDb()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .delete(signatures)
      .where(and(eq(signatures.id, id), isNull(signatures.accountId)))
      .returning({ id: signatures.id, isDefault: signatures.isDefault });
    const deleted = rows[0];
    if (!deleted) return false;

    if (deleted.isDefault) {
      const remaining = await tx
        .select({ id: signatures.id })
        .from(signatures)
        .where(isNull(signatures.accountId))
        .orderBy(asc(signatures.createdAt))
        .limit(1);
      const next = remaining[0];
      if (next) {
        await tx.update(signatures).set({ isDefault: true }).where(eq(signatures.id, next.id));
      }
    }
    return true;
  });
}

export async function setDefaultSignature(id: string, db: DbExecutor = getDb()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: signatures.id })
      .from(signatures)
      .where(and(eq(signatures.id, id), isNull(signatures.accountId)))
      .limit(1);
    if (!rows[0]) return false;

    await tx
      .update(signatures)
      .set({ isDefault: false })
      .where(and(isNull(signatures.accountId), eq(signatures.isDefault, true)));
    await tx.update(signatures).set({ isDefault: true }).where(eq(signatures.id, id));
    return true;
  });
}

/** Assigns a signature to one account, or clears it with `null`. */
export async function assignSignatureToAccount(
  accountId: string,
  signatureId: string | null,
  db: DbExecutor = getDb(),
): Promise<boolean> {
  if (signatureId) {
    const existing = await db
      .select({ id: signatures.id })
      .from(signatures)
      .where(and(eq(signatures.id, signatureId), isNull(signatures.accountId)))
      .limit(1);
    if (!existing[0]) return false;
  }

  const rows = await db
    .update(mailAccounts)
    .set({ signatureId })
    .where(eq(mailAccounts.id, accountId))
    .returning({ id: mailAccounts.id });
  return rows.length === 1;
}
