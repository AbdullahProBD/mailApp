"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";

import { ruleInputSchema } from "@/lib/rules/rules";
import { assertSameOrigin } from "@/lib/security/request-context";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import {
  createRule,
  deleteRule,
  moveRule,
  setRuleEnabled,
  updateRule,
} from "@/server/repositories/rules.repository";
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
  if (!authenticated) return { ok: false, error: "Sign in to manage rules." };

  const rate = await consumeDistributedRateLimit({
    key: `settings:rules:${authenticated.owner.id}`,
    limit: 60,
    windowSeconds: 15 * 60,
  });
  if (!rate.allowed) return { ok: false, error: "Too many changes. Try again in a few minutes." };

  return { ok: true, ownerId: authenticated.owner.id };
}

function writeError(error: "missing-label" | "not-found"): string {
  return error === "missing-label"
    ? "Pick a label that still exists."
    : "That rule no longer exists.";
}

function revalidateRules() {
  revalidatePath("/settings/rules");
}

export async function createRuleAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = ruleInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: "Add a name, at least one condition and one action." };
  }

  const result = await createRule(parsed.data);
  if (!result.ok) return { ok: false as const, error: writeError(result.error) };

  await appendAuditEntry({
    action: "settings.rule.created",
    actor: "owner",
    targetType: "rule",
    targetId: result.rule.id,
  });
  revalidateRules();
  return { ok: true as const };
}

export async function updateRuleAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid(), rule: ruleInputSchema }).safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: "Check the rule details." };
  }

  const result = await updateRule(parsed.data.id, parsed.data.rule);
  if (!result.ok) return { ok: false as const, error: writeError(result.error) };

  await appendAuditEntry({
    action: "settings.rule.updated",
    actor: "owner",
    targetType: "rule",
    targetId: parsed.data.id,
  });
  revalidateRules();
  return { ok: true as const };
}

export async function setRuleEnabledAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid(), enabled: z.boolean() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await setRuleEnabled(parsed.data.id, parsed.data.enabled))) {
    return { ok: false as const, error: "That rule no longer exists." };
  }

  await appendAuditEntry({
    action: "settings.rule.toggled",
    actor: "owner",
    targetType: "rule",
    targetId: parsed.data.id,
  });
  revalidateRules();
  return { ok: true as const };
}

export async function moveRuleAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid(), direction: z.enum(["up", "down"]) }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await moveRule(parsed.data.id, parsed.data.direction))) {
    return { ok: false as const, error: "That rule is already at the edge." };
  }

  await appendAuditEntry({
    action: "settings.rule.moved",
    actor: "owner",
    targetType: "rule",
    targetId: parsed.data.id,
  });
  revalidateRules();
  return { ok: true as const };
}

export async function deleteRuleAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await deleteRule(parsed.data.id))) {
    return { ok: false as const, error: "That rule no longer exists." };
  }

  await appendAuditEntry({
    action: "settings.rule.deleted",
    actor: "owner",
    targetType: "rule",
    targetId: parsed.data.id,
  });
  revalidateRules();
  return { ok: true as const };
}
