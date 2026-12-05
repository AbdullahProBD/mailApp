"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { isSupportedTimeZone } from "@/lib/datetime/timezone";
import { logger } from "@/lib/logger";
import { assertSameOrigin } from "@/lib/security/request-context";
import {
  composingPreferencesSchema,
  generalPreferencesSchema,
  notificationPreferencesSchema,
  readingPreferencesSchema,
  schedulingPreferencesSchema,
} from "@/lib/settings/preferences";
import {
  SHORTCUT_ACTION_IDS,
  findShortcutConflict,
  isReservedBinding,
  resolveShortcutBindings,
  shortcutOverridesSchema,
} from "@/lib/settings/shortcuts";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import { updateOwnerProfile } from "@/server/repositories/owner-profile.repository";
import { disallowSenderImages } from "@/server/repositories/reader.repository";
import { SENDER_PROVIDER_KINDS } from "@/server/repositories/mail-sender-providers.repository";
import { updateSchedulingSettings } from "@/server/services/mail-send/send-pause.service";
import {
  beginOwnerStepUp,
  beginOwnerTotpEnrollment,
  changeOwnerPassword,
  completeOwnerStepUp,
  configureOwnerEmailOtp,
  getOwner,
  removeOwnerMfaMethod,
  regenerateOwnerRecoveryCodes,
  revokeAllOwnerSessions,
  revokeOtherOwnerSessions,
  revokeOwnerSession,
  setOwnerPreferredMfaMethod,
  setOwnerNonCriticalSecurityEmailPreference,
  verifyOwnerEmailOtpEnrollment,
  verifyOwnerTotpEnrollment,
} from "@/server/services/auth.service";
import { getCurrentSession } from "@/server/services/session.service";

async function validateMutation() {
  const requestHeaders = await headers();
  try {
    assertSameOrigin(requestHeaders);
  } catch {
    return false;
  }
  return true;
}

export async function beginStepUpAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = z.object({ password: z.string().min(1).max(200) }).safeParse(input);
  if (!parsed.success) return { ok: false as const };
  const challenge = await beginOwnerStepUp(parsed.data.password);
  return challenge ? { ok: true as const, ...challenge } : { ok: false as const };
}

export async function completeStepUpAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = z
    .object({
      challengeId: z.uuid(),
      challengeToken: z.string().min(40).max(128),
      code: z.string().min(1).max(20),
    })
    .safeParse(input);
  if (!parsed.success) return { ok: false as const };
  return { ok: await completeOwnerStepUp(parsed.data) };
}

export async function revokeSessionAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = z.object({ sessionId: z.uuid() }).safeParse(input);
  if (!parsed.success) return { ok: false as const };
  const ok = await revokeOwnerSession(parsed.data.sessionId);
  const current = await getCurrentSession();
  return { ok, currentSessionId: current?.record.id ?? null };
}

export async function revokeOtherSessionsAction() {
  if (!(await validateMutation())) return { ok: false as const, revoked: 0 };
  const current = await getCurrentSession();
  if (!current) return { ok: false as const, revoked: 0 };
  const revoked = await revokeOtherOwnerSessions(current.record.id);
  return { ok: true as const, revoked };
}

export async function revokeAllSessionsAction() {
  if (!(await validateMutation())) return { ok: false as const };
  await revokeAllOwnerSessions();
  return { ok: true as const };
}

export async function removeMfaMethodAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = z.object({ type: z.enum(["totp", "email_otp"]) }).safeParse(input);
  if (!parsed.success) return { ok: false as const };
  return { ok: await removeOwnerMfaMethod(parsed.data.type) };
}

export async function preferredMfaMethodAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = z.object({ type: z.enum(["totp", "email_otp"]) }).safeParse(input);
  if (!parsed.success) return { ok: false as const };
  return { ok: await setOwnerPreferredMfaMethod(parsed.data.type) };
}

/** Regenerating invalidates every previously issued recovery code. */
export async function regenerateRecoveryCodesAction() {
  if (!(await validateMutation())) return { ok: false as const };
  const codes = await regenerateOwnerRecoveryCodes();
  return codes ? { ok: true as const, codes } : { ok: false as const };
}

/** Adds the authenticator app while the owner is already signed in. */
export async function beginTotpEnrollmentAction() {
  if (!(await validateMutation())) return { ok: false as const };
  const setup = await beginOwnerTotpEnrollment();
  return setup ? { ok: true as const, ...setup } : { ok: false as const };
}

export async function verifyTotpEnrollmentAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = z.object({ code: z.string().min(1).max(20) }).safeParse(input);
  if (!parsed.success) return { ok: false as const };
  return { ok: await verifyOwnerTotpEnrollment(parsed.data.code) };
}

const enrollmentProviderSchema = z.object({
  kind: z.enum(SENDER_PROVIDER_KINDS),
  fromAddress: z.email().max(320),
  fromName: z.string().min(1).max(120).optional(),
  credentials: z.record(z.string(), z.unknown()).refine((value) => Object.keys(value).length > 0),
});

/** Adds the email-code method by delivering a test code to the owner. */
export async function beginEmailEnrollmentAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = enrollmentProviderSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const };
  const challenge = await configureOwnerEmailOtp({
    kind: parsed.data.kind,
    fromAddress: parsed.data.fromAddress,
    credentials: parsed.data.credentials,
    ...(parsed.data.fromName ? { fromName: parsed.data.fromName } : {}),
  });
  return challenge ? { ok: true as const, ...challenge } : { ok: false as const };
}

export async function changePasswordAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };
  const parsed = z
    .object({
      currentPassword: z.string().min(1).max(200),
      newPassword: z.string().min(12).max(200),
    })
    .safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" as const };
  return changeOwnerPassword(parsed.data.currentPassword, parsed.data.newPassword);
}

export async function setNonCriticalSecurityEmailsAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = z.boolean().safeParse(input);
  if (!parsed.success) return { ok: false as const };
  return { ok: await setOwnerNonCriticalSecurityEmailPreference(parsed.data) };
}

export async function verifyEmailEnrollmentAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const };
  const parsed = z
    .object({
      challengeId: z.uuid(),
      challengeToken: z.string().min(40).max(128),
      code: z.string().min(1).max(20),
    })
    .safeParse(input);
  if (!parsed.success) return { ok: false as const };
  return { ok: await verifyOwnerEmailOtpEnrollment(parsed.data) };
}

const timeFormatsSchema = z.object({
  timezone: z.string().min(1).max(64),
  hourCycle: z.union([z.literal(12), z.literal(24)]),
  dateFormat: z.enum(["dmy", "mdy", "ymd"]),
  weekStartsOn: z.int().min(0).max(6),
});

/** Saves the owner's time zone and format preferences. */
export async function updateTimeFormatsAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };

  const parsed = timeFormatsSchema.safeParse(input);
  if (!parsed.success || !isSupportedTimeZone(parsed.data.timezone)) {
    return { ok: false as const, error: "invalid" as const };
  }

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" as const };

  await updateOwnerProfile(authenticated.owner.id, parsed.data);
  await appendAuditEntry({
    action: "settings.time_formats.updated",
    actor: "owner",
    targetType: "owner_profile",
    targetId: authenticated.owner.id,
  });
  revalidatePath("/settings/formats");
  revalidatePath("/");
  return { ok: true as const };
}

/** General appearance and start-page preferences. */
export async function updateGeneralSettingsAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };
  const parsed = generalPreferencesSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" as const };

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" as const };

  await updateOwnerProfile(authenticated.owner.id, parsed.data);
  await appendAuditEntry({
    action: "settings.general.updated",
    actor: "owner",
    targetType: "owner_profile",
    targetId: authenticated.owner.id,
  });
  revalidatePath("/settings/general");
  revalidatePath("/");
  return { ok: true as const };
}

/** Reading preferences: remote images, threads, read delay and pane position. */
export async function updateReadingSettingsAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };
  const parsed = readingPreferencesSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" as const };

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" as const };

  await updateOwnerProfile(authenticated.owner.id, parsed.data);
  await appendAuditEntry({
    action: "settings.reading.updated",
    actor: "owner",
    targetType: "owner_profile",
    targetId: authenticated.owner.id,
  });
  revalidatePath("/settings/reading");
  return { ok: true as const };
}

/** Removes one sender from the remote-image allowlist. */
export async function revokeSenderImagesAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };
  const parsed = z.object({ address: z.email().max(320) }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" as const };

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" as const };

  await disallowSenderImages(parsed.data.address);
  await appendAuditEntry({
    action: "settings.images.revoked",
    actor: "owner",
    targetType: "sender_image_allowlist",
    metadata: { address: parsed.data.address.toLowerCase() },
  });
  revalidatePath("/settings/reading");
  return { ok: true as const };
}

/** Composing preferences: reply target and undo-send window. */
export async function updateComposingSettingsAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };
  const parsed = composingPreferencesSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" as const };

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" as const };

  await updateOwnerProfile(authenticated.owner.id, parsed.data);
  await appendAuditEntry({
    action: "settings.composing.updated",
    actor: "owner",
    targetType: "owner_profile",
    targetId: authenticated.owner.id,
  });
  revalidatePath("/settings/composing");
  return { ok: true as const };
}

/** Notification channels and quiet hours. */
export async function updateNotificationSettingsAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };
  const parsed = notificationPreferencesSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" as const };

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" as const };

  await updateOwnerProfile(authenticated.owner.id, parsed.data);
  await appendAuditEntry({
    action: "settings.notifications.updated",
    actor: "owner",
    targetType: "owner_profile",
    targetId: authenticated.owner.id,
  });
  revalidatePath("/settings/notifications");
  return { ok: true as const };
}

/** Scheduling defaults: drip spacing, caps and late-send threshold. */
export async function updateSchedulingSettingsAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };
  const parsed = schedulingPreferencesSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" as const };

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" as const };

  await updateSchedulingSettings(authenticated.owner.id, parsed.data);
  // Both entries are best effort: the pause flag is already durable and a
  // logging outage must not make the owner believe the emergency stop failed.
  try {
    await appendAuditEntry({
      action: "settings.scheduling.updated",
      actor: "owner",
      targetType: "owner_profile",
      targetId: authenticated.owner.id,
    });
  } catch {
    logger.warn(
      { event: "settings.scheduling.audit_failed" },
      "Could not append scheduling settings audit entry",
    );
  }
  revalidatePath("/settings/scheduling");
  return { ok: true as const };
}

/** Keyboard shortcut bindings; rejects conflicts and browser-reserved keys. */
export async function updateKeyboardShortcutsAction(input: unknown) {
  if (!(await validateMutation())) return { ok: false as const, error: "invalid" as const };

  const parsed = shortcutOverridesSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "invalid" as const };

  const bindings = resolveShortcutBindings(parsed.data);
  for (const action of SHORTCUT_ACTION_IDS) {
    if (isReservedBinding(bindings[action])) {
      return { ok: false as const, error: "reserved" as const, action };
    }
    const conflict = findShortcutConflict(bindings, action);
    if (conflict) {
      return {
        ok: false as const,
        error: "conflict" as const,
        action,
        conflict,
      };
    }
  }

  const authenticated = await getOwner();
  if (!authenticated) return { ok: false as const, error: "unauthorized" as const };

  await updateOwnerProfile(authenticated.owner.id, { keybindings: bindings });
  await appendAuditEntry({
    action: "settings.shortcuts.updated",
    actor: "owner",
    targetType: "owner_profile",
    targetId: authenticated.owner.id,
  });
  revalidatePath("/settings/shortcuts");
  return { ok: true as const };
}
