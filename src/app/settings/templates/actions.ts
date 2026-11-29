"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";

import { assertSameOrigin } from "@/lib/security/request-context";
import { templateInputSchema } from "@/lib/templates/templates";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import {
  createTemplate,
  deleteTemplate,
  updateTemplate,
} from "@/server/repositories/templates.repository";
import { getOwner } from "@/server/services/auth.service";
import { consumeDistributedRateLimit } from "@/server/services/rate-limit.service";

type GuardResult = { ok: true; ownerId: string } | { ok: false; error?: string };

async function guard(): Promise<GuardResult> {
  try {
    assertSameOrigin(await headers());
  } catch {
    return { ok: false };
  }

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false, error: "Sign in to manage templates." };

  const rate = await consumeDistributedRateLimit({
    key: `settings:templates:${authenticated.owner.id}`,
    limit: 60,
    windowSeconds: 15 * 60,
  });
  if (!rate.allowed) return { ok: false, error: "Too many changes. Try again in a few minutes." };

  return { ok: true, ownerId: authenticated.owner.id };
}

function writeError(error: "duplicate" | "not-found"): string {
  return error === "duplicate"
    ? "A template with that name already exists."
    : "That template no longer exists.";
}

function revalidateTemplates() {
  revalidatePath("/settings/templates");
}

export async function createTemplateAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = templateInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the template details." };

  const result = await createTemplate(parsed.data);
  if (!result.ok) return { ok: false as const, error: writeError(result.error) };

  await appendAuditEntry({
    action: "settings.template.created",
    actor: "owner",
    targetType: "template",
    targetId: result.template.id,
  });
  revalidateTemplates();
  return { ok: true as const };
}

export async function updateTemplateAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid(), template: templateInputSchema }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the template details." };

  const result = await updateTemplate(parsed.data.id, parsed.data.template);
  if (!result.ok) return { ok: false as const, error: writeError(result.error) };

  await appendAuditEntry({
    action: "settings.template.updated",
    actor: "owner",
    targetType: "template",
    targetId: parsed.data.id,
  });
  revalidateTemplates();
  return { ok: true as const };
}

export async function deleteTemplateAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await deleteTemplate(parsed.data.id))) {
    return { ok: false as const, error: "That template no longer exists." };
  }

  await appendAuditEntry({
    action: "settings.template.deleted",
    actor: "owner",
    targetType: "template",
    targetId: parsed.data.id,
  });
  revalidateTemplates();
  return { ok: true as const };
}
