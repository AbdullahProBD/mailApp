"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";

import { dataExportSchema } from "@/lib/data/transfer";
import { isSupportedTimeZone } from "@/lib/datetime/timezone";
import { assertSameOrigin } from "@/lib/security/request-context";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import { getOwner, isOwnerStepUpFresh } from "@/server/services/auth.service";
import { deleteAllOwnerData, importOwnerData } from "@/server/services/data-privacy.service";
import { consumeDistributedRateLimit } from "@/server/services/rate-limit.service";

type GuardResult = { ok: true; ownerId: string } | { ok: false; error?: string };

async function guard(bucket: string, limit: number, windowSeconds: number): Promise<GuardResult> {
  try {
    assertSameOrigin(await headers());
  } catch {
    return { ok: false, error: "invalid" };
  }

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false, error: "unauthorized" };

  const rate = await consumeDistributedRateLimit({
    key: `settings:data:${bucket}:${authenticated.owner.id}`,
    limit,
    windowSeconds,
  });
  if (!rate.allowed) return { ok: false, error: "rate" };

  return { ok: true, ownerId: authenticated.owner.id };
}

export async function importDataAction(input: unknown) {
  const access = await guard("import", 5, 60 * 60);
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = dataExportSchema.safeParse(input);
  if (!parsed.success || !isSupportedTimeZone(parsed.data.settings.timezone)) {
    return { ok: false as const, error: "invalid" };
  }

  const summary = await importOwnerData(parsed.data);
  await appendAuditEntry({
    action: "settings.data.imported",
    actor: "owner",
    targetType: "owner_profile",
    targetId: access.ownerId,
    metadata: { ...summary },
  });

  revalidatePath("/settings/data");
  revalidatePath("/settings/labels");
  revalidatePath("/settings/rules");
  revalidatePath("/settings/general");
  revalidatePath("/settings/formats");
  revalidatePath("/settings/reading");
  revalidatePath("/settings/composing");
  revalidatePath("/settings/notifications");
  revalidatePath("/settings/scheduling");
  revalidatePath("/");
  return { ok: true as const, ...summary };
}

export async function deleteAllDataAction(input: unknown) {
  const access = await guard("delete", 3, 60 * 60);
  if (!access.ok) {
    return { ok: false as const, ...(access.error ? { error: access.error } : {}) };
  }

  const parsed = z.object({ confirmEmail: z.email().max(320) }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" };

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" };
  if (authenticated.owner.email.toLowerCase() !== parsed.data.confirmEmail.trim().toLowerCase()) {
    return { ok: false as const, error: "confirm" };
  }

  if (!(await isOwnerStepUpFresh())) {
    return { ok: false as const, error: "step-up" };
  }

  await deleteAllOwnerData();
  await appendAuditEntry({
    action: "settings.data.deleted",
    actor: "owner",
    targetType: "owner_profile",
    targetId: access.ownerId,
  });

  revalidatePath("/settings/data");
  revalidatePath("/settings/labels");
  revalidatePath("/settings/rules");
  revalidatePath("/settings/accounts");
  revalidatePath("/");
  return { ok: true as const };
}
