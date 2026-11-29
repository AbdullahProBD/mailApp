import "server-only";

import { and, asc, eq, sql } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { templates } from "@/lib/db/schema";
import {
  extractTemplateVariables,
  templateInputSchema,
  type TemplateInput,
} from "@/lib/templates/templates";

export interface Template {
  id: string;
  name: string;
  subject: string | null;
  bodyHtml: string;
  bodyText: string | null;
  variables: string[];
  createdAt: Date;
  updatedAt: Date;
}

function toTemplate(row: typeof templates.$inferSelect): Template {
  return {
    id: row.id,
    name: row.name,
    subject: row.subject ?? null,
    bodyHtml: row.bodyHtml,
    bodyText: row.bodyText ?? null,
    variables: Array.isArray(row.variables)
      ? row.variables.filter((value): value is string => typeof value === "string")
      : [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listTemplates(db: DbExecutor = getDb()): Promise<Template[]> {
  const rows = await db.select().from(templates).orderBy(asc(templates.name));
  return rows.map(toTemplate);
}

async function nameTaken(name: string, excludeId: string | null, db: DbExecutor): Promise<boolean> {
  const rows = await db
    .select({ id: templates.id })
    .from(templates)
    .where(
      and(
        sql`lower(${templates.name}) = lower(${name})`,
        excludeId ? sql`${templates.id} <> ${excludeId}` : undefined,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export type TemplateWriteResult =
  { ok: true; template: Template } | { ok: false; error: "duplicate" | "not-found" };

export async function createTemplate(
  input: TemplateInput,
  db: DbExecutor = getDb(),
): Promise<TemplateWriteResult> {
  const parsed = templateInputSchema.parse(input);
  if (await nameTaken(parsed.name, null, db)) return { ok: false, error: "duplicate" };

  const variables = extractTemplateVariables(parsed.subject, parsed.bodyHtml, parsed.bodyText);
  const rows = await db
    .insert(templates)
    .values({
      name: parsed.name,
      subject: parsed.subject,
      bodyHtml: parsed.bodyHtml,
      bodyText: parsed.bodyText,
      variables,
    })
    .returning();

  const row = rows[0];
  if (!row) throw new Error("Template insert did not return a row");
  return { ok: true, template: toTemplate(row) };
}

export async function updateTemplate(
  id: string,
  input: TemplateInput,
  db: DbExecutor = getDb(),
): Promise<TemplateWriteResult> {
  const parsed = templateInputSchema.parse(input);
  if (await nameTaken(parsed.name, id, db)) return { ok: false, error: "duplicate" };

  const variables = extractTemplateVariables(parsed.subject, parsed.bodyHtml, parsed.bodyText);
  const rows = await db
    .update(templates)
    .set({
      name: parsed.name,
      subject: parsed.subject,
      bodyHtml: parsed.bodyHtml,
      bodyText: parsed.bodyText,
      variables,
    })
    .where(eq(templates.id, id))
    .returning();

  const row = rows[0];
  if (!row) return { ok: false, error: "not-found" };
  return { ok: true, template: toTemplate(row) };
}

export async function deleteTemplate(id: string, db: DbExecutor = getDb()): Promise<boolean> {
  const rows = await db
    .delete(templates)
    .where(eq(templates.id, id))
    .returning({ id: templates.id });
  return rows.length === 1;
}
