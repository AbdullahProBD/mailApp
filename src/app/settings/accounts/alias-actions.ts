"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";

import { aliasInputSchema } from "@/lib/mail/aliases";
import { assertSameOrigin } from "@/lib/security/request-context";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import {
  createAlias,
  deleteAlias,
  setDefaultAlias,
  updateAlias,
} from "@/server/repositories/mail-account-aliases.repository";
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
  if (!authenticated) return { ok: false, error: "Sign in to manage aliases." };

  const rate = await consumeDistributedRateLimit({
    key: `settings:aliases:${authenticated.owner.id}`,
    limit: 60,
    windowSeconds: 15 * 60,
  });
  if (!rate.allowed) return { ok: false, error: "Too many changes. Try again in a few minutes." };

  return { ok: true, ownerId: authenticated.owner.id };
}

function writeError(error: "account-not-found" | "duplicate" | "limit" | "not-found"): string {
  if (error === "duplicate") return "That address is already an alias for this account.";
  if (error === "limit") return "An account can have up to 20 aliases.";
  if (error === "account-not-found") return "That account no longer exists.";
  return "That alias no longer exists.";
}

function revalidateAliases() {
  revalidatePath("/settings/accounts");
}

export async function createAliasAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ accountId: z.uuid(), alias: aliasInputSchema }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the alias details." };

  const result = await createAlias(parsed.data.accountId, parsed.data.alias);
  if (!result.ok) return { ok: false as const, error: writeError(result.error) };

  await appendAuditEntry({
    action: "settings.alias.created",
    actor: "owner",
    targetType: "mail_account_alias",
    targetId: result.alias.id,
    metadata: { accountId: parsed.data.accountId },
  });
  revalidateAliases();
  return { ok: true as const };
}

export async function updateAliasAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid(), alias: aliasInputSchema }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the alias details." };

  const result = await updateAlias(parsed.data.id, parsed.data.alias);
  if (!result.ok) return { ok: false as const, error: writeError(result.error) };

  await appendAuditEntry({
    action: "settings.alias.updated",
    actor: "owner",
    targetType: "mail_account_alias",
    targetId: parsed.data.id,
  });
  revalidateAliases();
  return { ok: true as const };
}

export async function deleteAliasAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await deleteAlias(parsed.data.id))) {
    return { ok: false as const, error: "That alias no longer exists." };
  }

  await appendAuditEntry({
    action: "settings.alias.deleted",
    actor: "owner",
    targetType: "mail_account_alias",
    targetId: parsed.data.id,
  });
  revalidateAliases();
  return { ok: true as const };
}

export async function setDefaultAliasAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await setDefaultAlias(parsed.data.id))) {
    return { ok: false as const, error: "That alias no longer exists." };
  }

  await appendAuditEntry({
    action: "settings.alias.defaulted",
    actor: "owner",
    targetType: "mail_account_alias",
    targetId: parsed.data.id,
  });
  revalidateAliases();
  return { ok: true as const };
}
