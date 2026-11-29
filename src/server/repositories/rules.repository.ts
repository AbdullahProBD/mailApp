import "server-only";

import { asc, eq, sql } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { labels, rules } from "@/lib/db/schema";
import {
  ruleActionSchema,
  ruleConditionSchema,
  ruleInputSchema,
  type RuleAction,
  type RuleCondition,
  type RuleInput,
  type RuleMatchMode,
} from "@/lib/rules/rules";

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  match: RuleMatchMode;
  priority: number;
  stopProcessing: boolean;
  conditions: RuleCondition[];
  actions: RuleAction[];
}

function toRule(row: typeof rules.$inferSelect): Rule {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    match: row.matchMode === "any" ? "any" : "all",
    priority: row.priority,
    stopProcessing: row.stopProcessing,
    conditions: ruleConditionSchema.array().parse(row.conditions),
    actions: ruleActionSchema.array().parse(row.actions),
  };
}

export async function listRules(db: DbExecutor = getDb()): Promise<Rule[]> {
  const rows = await db.select().from(rules).orderBy(asc(rules.priority), asc(rules.createdAt));
  return rows.map(toRule);
}

/** Confirms every label action points at a label that still exists. */
async function labelsExist(input: RuleInput, db: DbExecutor): Promise<boolean> {
  const referenced = input.actions.flatMap((action) =>
    "labelId" in action ? [action.labelId] : [],
  );
  if (referenced.length === 0) return true;

  const rows = await db.select({ id: labels.id }).from(labels);
  const known = new Set(rows.map((row) => row.id));
  return referenced.every((id) => known.has(id));
}

export type RuleWriteResult =
  { ok: true; rule: Rule } | { ok: false; error: "missing-label" | "not-found" };

export async function createRule(
  input: RuleInput,
  db: DbExecutor = getDb(),
): Promise<RuleWriteResult> {
  const parsed = ruleInputSchema.parse(input);
  if (!(await labelsExist(parsed, db))) return { ok: false, error: "missing-label" };

  const orderRows = await db
    .select({ nextPriority: sql<number>`coalesce(max(${rules.priority}), -1) + 1` })
    .from(rules);
  const priority = orderRows[0]?.nextPriority ?? 0;

  const rows = await db
    .insert(rules)
    .values({
      name: parsed.name,
      enabled: parsed.enabled,
      matchMode: parsed.match,
      priority,
      stopProcessing: parsed.stopProcessing,
      conditions: parsed.conditions,
      actions: parsed.actions,
    })
    .returning();

  const row = rows[0];
  if (!row) throw new Error("Rule insert did not return a row");
  return { ok: true, rule: toRule(row) };
}

export async function updateRule(
  id: string,
  input: RuleInput,
  db: DbExecutor = getDb(),
): Promise<RuleWriteResult> {
  const parsed = ruleInputSchema.parse(input);
  if (!(await labelsExist(parsed, db))) return { ok: false, error: "missing-label" };

  const rows = await db
    .update(rules)
    .set({
      name: parsed.name,
      enabled: parsed.enabled,
      matchMode: parsed.match,
      stopProcessing: parsed.stopProcessing,
      conditions: parsed.conditions,
      actions: parsed.actions,
    })
    .where(eq(rules.id, id))
    .returning();

  const row = rows[0];
  if (!row) return { ok: false, error: "not-found" };
  return { ok: true, rule: toRule(row) };
}

export async function setRuleEnabled(
  id: string,
  enabled: boolean,
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const rows = await db
    .update(rules)
    .set({ enabled })
    .where(eq(rules.id, id))
    .returning({ id: rules.id });
  return rows.length === 1;
}

export async function deleteRule(id: string, db: DbExecutor = getDb()): Promise<boolean> {
  const rows = await db.delete(rules).where(eq(rules.id, id)).returning({ id: rules.id });
  return rows.length === 1;
}

/**
 * Swaps a rule with its neighbour in priority order. Returns false at the ends
 * so the UI can disable the move buttons.
 */
export async function moveRule(
  id: string,
  direction: "up" | "down",
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const ordered = await db
    .select({ id: rules.id, priority: rules.priority })
    .from(rules)
    .orderBy(asc(rules.priority), asc(rules.createdAt));

  const index = ordered.findIndex((row) => row.id === id);
  if (index === -1) return false;

  const neighbourIndex = direction === "up" ? index - 1 : index + 1;
  const current = ordered[index];
  const neighbour = ordered[neighbourIndex];
  if (!current || !neighbour) return false;

  await db.transaction(async (tx) => {
    await tx.update(rules).set({ priority: neighbour.priority }).where(eq(rules.id, current.id));
    await tx.update(rules).set({ priority: current.priority }).where(eq(rules.id, neighbour.id));
  });
  return true;
}
