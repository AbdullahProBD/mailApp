import "server-only";

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { labels } from "@/lib/db/schema";
import { labelInputSchema, type LabelInput } from "@/lib/labels/labels";

export interface Label {
  id: string;
  name: string;
  color: string | null;
  icon: string | null;
  parentId: string | null;
  sortOrder: number;
}

function toLabel(row: typeof labels.$inferSelect): Label {
  return {
    id: row.id,
    name: row.name,
    color: row.color ?? null,
    icon: row.icon ?? null,
    parentId: row.parentId ?? null,
    sortOrder: row.sortOrder,
  };
}

/** Global labels only; provider folders arrive with the Phase 6 mail engine. */
export async function listLabels(db: DbExecutor = getDb()): Promise<Label[]> {
  const rows = await db
    .select()
    .from(labels)
    .where(isNull(labels.accountId))
    .orderBy(asc(labels.sortOrder), asc(labels.name));
  return rows.map(toLabel);
}

async function nameTaken(name: string, excludeId: string | null, db: DbExecutor): Promise<boolean> {
  const rows = await db
    .select({ id: labels.id })
    .from(labels)
    .where(
      and(
        isNull(labels.accountId),
        sql`lower(${labels.name}) = lower(${name})`,
        excludeId ? sql`${labels.id} <> ${excludeId}` : undefined,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Rejects self-parenting and cycles by allowing only one nested level. */
async function validParent(
  parentId: string | null | undefined,
  excludeId: string | null,
  db: DbExecutor,
): Promise<boolean> {
  if (!parentId) return true;
  if (parentId === excludeId) return false;
  const rows = await db
    .select({ parentId: labels.parentId })
    .from(labels)
    .where(and(eq(labels.id, parentId), isNull(labels.accountId)))
    .limit(1);
  const parent = rows[0];
  return Boolean(parent && parent.parentId === null);
}

export type LabelWriteResult =
  { ok: true; label: Label } | { ok: false; error: "duplicate" | "invalid-parent" | "not-found" };

export async function createLabel(
  input: LabelInput,
  db: DbExecutor = getDb(),
): Promise<LabelWriteResult> {
  const parsed = labelInputSchema.parse(input);
  if (await nameTaken(parsed.name, null, db)) return { ok: false, error: "duplicate" };
  if (!(await validParent(parsed.parentId, null, db))) {
    return { ok: false, error: "invalid-parent" };
  }

  const orderRows = await db
    .select({ nextOrder: sql<number>`coalesce(max(${labels.sortOrder}), -1) + 1` })
    .from(labels)
    .where(isNull(labels.accountId));
  const nextOrder = orderRows[0]?.nextOrder ?? 0;

  const rows = await db
    .insert(labels)
    .values({
      name: parsed.name,
      color: parsed.color ?? null,
      icon: parsed.icon ?? null,
      parentId: parsed.parentId ?? null,
      sortOrder: nextOrder,
    })
    .returning();

  const row = rows[0];
  if (!row) throw new Error("Label insert did not return a row");
  return { ok: true, label: toLabel(row) };
}

export async function updateLabel(
  id: string,
  input: LabelInput,
  db: DbExecutor = getDb(),
): Promise<LabelWriteResult> {
  const parsed = labelInputSchema.parse(input);
  if (await nameTaken(parsed.name, id, db)) return { ok: false, error: "duplicate" };
  if (!(await validParent(parsed.parentId, id, db))) {
    return { ok: false, error: "invalid-parent" };
  }

  const rows = await db
    .update(labels)
    .set({
      name: parsed.name,
      color: parsed.color ?? null,
      icon: parsed.icon ?? null,
      parentId: parsed.parentId ?? null,
    })
    .where(and(eq(labels.id, id), isNull(labels.accountId)))
    .returning();

  const row = rows[0];
  if (!row) return { ok: false, error: "not-found" };
  return { ok: true, label: toLabel(row) };
}

/** Deletes the label and promotes its children to top level. */
export async function deleteLabel(id: string, db: DbExecutor = getDb()): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.update(labels).set({ parentId: null }).where(eq(labels.parentId, id));
    const rows = await tx
      .delete(labels)
      .where(and(eq(labels.id, id), isNull(labels.accountId)))
      .returning({ id: labels.id });
    return rows.length === 1;
  });
}
