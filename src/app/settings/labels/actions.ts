"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { labelInputSchema } from "@/lib/labels/labels";
import { assertSameOrigin } from "@/lib/security/request-context";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import { createLabel, deleteLabel, updateLabel } from "@/server/repositories/labels.repository";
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
  if (!authenticated) return { ok: false, error: "Sign in to manage labels." };

  const rate = await consumeDistributedRateLimit({
    key: `settings:labels:${authenticated.owner.id}`,
    limit: 60,
    windowSeconds: 15 * 60,
  });
  if (!rate.allowed) return { ok: false, error: "Too many changes. Try again in a few minutes." };

  return { ok: true, ownerId: authenticated.owner.id };
}

function writeError(result: { error: string }): string {
  if (result.error === "duplicate") return "A label with that name already exists.";
  if (result.error === "invalid-parent") return "Choose a top-level label as the parent.";
  return "That label no longer exists.";
}

function revalidateLabels() {
  revalidatePath("/settings/labels");
  revalidatePath("/");
}

export async function createLabelAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = labelInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Enter a name and a valid colour." };

  const result = await createLabel(parsed.data);
  if (!result.ok) return { ok: false as const, error: writeError(result) };

  await appendAuditEntry({
    action: "settings.label.created",
    actor: "owner",
    targetType: "label",
    targetId: result.label.id,
  });
  revalidateLabels();
  return { ok: true as const };
}

export async function updateLabelAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid(), label: labelInputSchema }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the label details." };

  const result = await updateLabel(parsed.data.id, parsed.data.label);
  if (!result.ok) return { ok: false as const, error: writeError(result) };

  await appendAuditEntry({
    action: "settings.label.updated",
    actor: "owner",
    targetType: "label",
    targetId: parsed.data.id,
  });
  revalidateLabels();
  return { ok: true as const };
}

export async function deleteLabelAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  const deleted = await deleteLabel(parsed.data.id);
  if (!deleted) return { ok: false as const, error: "That label no longer exists." };

  await appendAuditEntry({
    action: "settings.label.deleted",
    actor: "owner",
    targetType: "label",
    targetId: parsed.data.id,
  });
  revalidateLabels();
  return { ok: true as const };
}
