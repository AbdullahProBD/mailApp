"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";

import { assertSameOrigin } from "@/lib/security/request-context";
import { signatureInputSchema } from "@/lib/signatures/signatures";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import {
  assignSignatureToAccount,
  createSignature,
  deleteSignature,
  setDefaultSignature,
  updateSignature,
} from "@/server/repositories/signatures.repository";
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
  if (!authenticated) return { ok: false, error: "Sign in to manage signatures." };

  const rate = await consumeDistributedRateLimit({
    key: `settings:signatures:${authenticated.owner.id}`,
    limit: 60,
    windowSeconds: 15 * 60,
  });
  if (!rate.allowed) return { ok: false, error: "Too many changes. Try again in a few minutes." };

  return { ok: true, ownerId: authenticated.owner.id };
}

function writeError(error: "duplicate" | "limit" | "not-found"): string {
  if (error === "duplicate") return "A signature with that name already exists.";
  if (error === "limit") return "You can keep up to 20 signatures.";
  return "That signature no longer exists.";
}

function revalidateSignatures() {
  revalidatePath("/settings/signatures");
  revalidatePath("/settings/accounts");
}

export async function createSignatureAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = signatureInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the signature details." };

  const result = await createSignature(parsed.data);
  if (!result.ok) return { ok: false as const, error: writeError(result.error) };

  await appendAuditEntry({
    action: "settings.signature.created",
    actor: "owner",
    targetType: "signature",
    targetId: result.signature.id,
  });
  revalidateSignatures();
  return { ok: true as const };
}

export async function updateSignatureAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid(), signature: signatureInputSchema }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the signature details." };

  const result = await updateSignature(parsed.data.id, parsed.data.signature);
  if (!result.ok) return { ok: false as const, error: writeError(result.error) };

  await appendAuditEntry({
    action: "settings.signature.updated",
    actor: "owner",
    targetType: "signature",
    targetId: parsed.data.id,
  });
  revalidateSignatures();
  return { ok: true as const };
}

export async function deleteSignatureAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await deleteSignature(parsed.data.id))) {
    return { ok: false as const, error: "That signature no longer exists." };
  }

  await appendAuditEntry({
    action: "settings.signature.deleted",
    actor: "owner",
    targetType: "signature",
    targetId: parsed.data.id,
  });
  revalidateSignatures();
  return { ok: true as const };
}

export async function setDefaultSignatureAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ id: z.uuid() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await setDefaultSignature(parsed.data.id))) {
    return { ok: false as const, error: "That signature no longer exists." };
  }

  await appendAuditEntry({
    action: "settings.signature.defaulted",
    actor: "owner",
    targetType: "signature",
    targetId: parsed.data.id,
  });
  revalidateSignatures();
  return { ok: true as const };
}

export async function assignSignatureAction(input: unknown) {
  const access = await guard();
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z
    .object({ accountId: z.uuid(), signatureId: z.uuid().nullable() })
    .safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid request." };

  if (!(await assignSignatureToAccount(parsed.data.accountId, parsed.data.signatureId))) {
    return { ok: false as const, error: "That account or signature no longer exists." };
  }

  await appendAuditEntry({
    action: "settings.signature.assigned",
    actor: "owner",
    targetType: "mail_account",
    targetId: parsed.data.accountId,
  });
  revalidateSignatures();
  return { ok: true as const };
}
