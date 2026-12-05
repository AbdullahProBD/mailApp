import "server-only";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { ownerProfile } from "@/lib/db/schema";
import {
  READING_PANE_POSITIONS,
  REMOTE_IMAGE_POLICIES,
  REPLY_BEHAVIORS,
  START_PAGES,
  type ReadingPanePosition,
  type RemoteImagePolicy,
  type ReplyBehavior,
  type StartPage,
} from "@/lib/settings/preferences";
import {
  resolveShortcutBindings,
  shortcutOverridesSchema,
  type ShortcutActionId,
} from "@/lib/settings/shortcuts";
import {
  ACCENTS,
  DENSITIES,
  THEMES,
  type Accent,
  type Density,
  type Theme,
} from "@/lib/theme/theme";

function oneOf<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/**
 * The owner row is a singleton: the schema enforces it with a unique index on a
 * constant column, so a second setup can never claim the installation.
 */
export interface OwnerProfile {
  id: string;
  email: string;
  passwordHash: string | null;
  setupCompletedAt: Date | null;
  setupRecoveryConfirmedAt: Date | null;
  nonCriticalSecurityEmails: boolean;
  timezone: string;
  locale: string;
  theme: Theme;
  hourCycle: 12 | 24;
  dateFormat: "dmy" | "mdy" | "ymd";
  weekStartsOn: number;
  accent: Accent;
  density: Density;
  startPage: StartPage;
  remoteImagePolicy: RemoteImagePolicy;
  conversationView: boolean;
  markReadDelaySeconds: number;
  readingPanePosition: ReadingPanePosition;
  replyBehavior: ReplyBehavior;
  undoSendSeconds: number;
  notifyInApp: boolean;
  notifyBrowserPush: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  dripIntervalSeconds: number;
  sendPaused: boolean;
  defaultDailySendCap: number;
  lateSendThresholdMinutes: number;
  maxBatchSize: number;
  keybindings: Record<ShortcutActionId, string>;
  createdAt: Date;
  updatedAt: Date;
}

const claimSchema = z.object({
  email: z.email("Owner email must be a valid address").max(320),
});

const profileUpdateSchema = z
  .object({
    timezone: z.string().min(1).max(64).optional(),
    locale: z.string().min(2).max(35).optional(),
    theme: z.enum(THEMES).optional(),
    hourCycle: z.union([z.literal(12), z.literal(24)]).optional(),
    dateFormat: z.enum(["dmy", "mdy", "ymd"]).optional(),
    weekStartsOn: z.int().min(0).max(6).optional(),
    accent: z.enum(ACCENTS).optional(),
    density: z.enum(DENSITIES).optional(),
    startPage: z.enum(START_PAGES).optional(),
    remoteImagePolicy: z.enum(REMOTE_IMAGE_POLICIES).optional(),
    conversationView: z.boolean().optional(),
    markReadDelaySeconds: z.int().min(0).max(60).optional(),
    readingPanePosition: z.enum(READING_PANE_POSITIONS).optional(),
    replyBehavior: z.enum(REPLY_BEHAVIORS).optional(),
    undoSendSeconds: z.int().min(5).max(30).optional(),
    notifyInApp: z.boolean().optional(),
    notifyBrowserPush: z.boolean().optional(),
    quietHoursEnabled: z.boolean().optional(),
    quietHoursStart: z
      .string()
      .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/u)
      .optional(),
    quietHoursEnd: z
      .string()
      .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/u)
      .optional(),
    dripIntervalSeconds: z.int().min(5).max(3600).optional(),
    sendPaused: z.boolean().optional(),
    defaultDailySendCap: z.int().min(1).max(100_000).optional(),
    lateSendThresholdMinutes: z.int().min(0).max(1440).optional(),
    maxBatchSize: z.int().min(1).max(500).optional(),
    keybindings: shortcutOverridesSchema.optional(),
    nonCriticalSecurityEmails: z.boolean().optional(),
    passwordHash: z.string().min(16).max(512).optional(),
  })
  .strict();

export type OwnerProfileUpdate = z.input<typeof profileUpdateSchema>;

function toOwnerProfile(row: typeof ownerProfile.$inferSelect): OwnerProfile {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.passwordHash ?? null,
    setupCompletedAt: row.setupCompletedAt ?? null,
    setupRecoveryConfirmedAt: row.setupRecoveryConfirmedAt ?? null,
    nonCriticalSecurityEmails: row.nonCriticalSecurityEmails,
    timezone: row.timezone,
    locale: row.locale,
    theme: oneOf(row.theme, THEMES, "system"),
    hourCycle: row.hourCycle === 12 ? 12 : 24,
    dateFormat: row.dateFormat === "mdy" || row.dateFormat === "ymd" ? row.dateFormat : "dmy",
    weekStartsOn: row.weekStartsOn,
    accent: oneOf(row.accent, ACCENTS, "indigo"),
    density: oneOf(row.density, DENSITIES, "comfortable"),
    startPage: oneOf(row.startPage, START_PAGES, "inbox"),
    remoteImagePolicy: oneOf(row.remoteImagePolicy, REMOTE_IMAGE_POLICIES, "block"),
    conversationView: row.conversationView,
    markReadDelaySeconds: row.markReadDelaySeconds,
    readingPanePosition: oneOf(row.readingPanePosition, READING_PANE_POSITIONS, "right"),
    replyBehavior: oneOf(row.replyBehavior, REPLY_BEHAVIORS, "reply"),
    undoSendSeconds: row.undoSendSeconds,
    notifyInApp: row.notifyInApp,
    notifyBrowserPush: row.notifyBrowserPush,
    quietHoursEnabled: row.quietHoursEnabled,
    quietHoursStart: row.quietHoursStart,
    quietHoursEnd: row.quietHoursEnd,
    dripIntervalSeconds: row.dripIntervalSeconds,
    sendPaused: row.sendPaused,
    defaultDailySendCap: row.defaultDailySendCap,
    lateSendThresholdMinutes: row.lateSendThresholdMinutes,
    maxBatchSize: row.maxBatchSize,
    keybindings: resolveShortcutBindings(row.keybindings),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Returns the owner row, or `null` while the installation is unclaimed. */
export async function getOwnerProfile(db: DbExecutor = getDb()): Promise<OwnerProfile | null> {
  const rows = await db.select().from(ownerProfile).limit(1);
  const row = rows[0];
  return row ? toOwnerProfile(row) : null;
}

/**
 * Locks the singleton owner row for the rest of the caller's transaction.
 *
 * Batch creation uses this as its serialization point: only one creation can
 * read the cap counters at a time, so two concurrent batches cannot both take
 * the last slot. Returns null when the profile is missing; the caller must use
 * a database advisory lock in that unclaimed-installation edge case.
 */
export async function lockOwnerProfile(db: DbExecutor = getDb()): Promise<OwnerProfile | null> {
  const rows = await db.select().from(ownerProfile).limit(1).for("update");
  const row = rows[0];
  return row ? toOwnerProfile(row) : null;
}

/** Returns the owner row or throws, for routes that cannot proceed without it. */
export async function requireOwnerProfile(db: DbExecutor = getDb()): Promise<OwnerProfile> {
  const owner = await getOwnerProfile(db);
  if (!owner) {
    throw new Error("Owner profile has not been created yet");
  }
  return owner;
}

/**
 * Creates the owner row if it does not exist.
 *
 * Concurrent first-run attempts converge on the same row because the unique
 * index on `singleton` rejects the loser.
 */
export async function claimOwnerProfile(
  input: z.input<typeof claimSchema>,
  db: DbExecutor = getDb(),
): Promise<OwnerProfile> {
  const { email } = claimSchema.parse(input);

  await db.insert(ownerProfile).values({ email }).onConflictDoNothing();

  const owner = await getOwnerProfile(db);
  if (!owner) {
    throw new Error("Owner profile insert did not produce a row");
  }
  return owner;
}

/** Updates mutable owner settings. Encrypted or secret fields are never accepted. */
export async function updateOwnerProfile(
  ownerId: string,
  input: OwnerProfileUpdate,
  db: DbExecutor = getDb(),
): Promise<OwnerProfile> {
  const patch = profileUpdateSchema.parse(input);

  if (Object.keys(patch).length === 0) {
    return requireOwnerProfile(db);
  }

  const rows = await db
    .update(ownerProfile)
    .set(patch)
    .where(eq(ownerProfile.id, ownerId))
    .returning();

  const row = rows[0];
  if (!row) {
    throw new Error("Owner profile not found");
  }
  return toOwnerProfile(row);
}

export async function setOwnerNonCriticalSecurityEmails(
  ownerId: string,
  enabled: boolean,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(ownerProfile)
    .set({ nonCriticalSecurityEmails: enabled })
    .where(eq(ownerProfile.id, ownerId));
}

/** Marks the first-run wizard complete; setup routes return 404 afterwards. */
export async function setOwnerPasswordHash(
  ownerId: string,
  passwordHash: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  const parsedHash = z.string().min(16).max(512).parse(passwordHash);
  const rows = await db
    .update(ownerProfile)
    .set({ passwordHash: parsedHash })
    .where(and(eq(ownerProfile.id, ownerId), isNull(ownerProfile.setupCompletedAt)))
    .returning({ id: ownerProfile.id });
  if (rows.length !== 1) {
    throw new Error("Owner profile not found");
  }
}

export async function completeOwnerSetup(
  ownerId: string,
  db: DbExecutor = getDb(),
  now: Date = new Date(),
): Promise<OwnerProfile> {
  const rows = await db
    .update(ownerProfile)
    .set({ setupCompletedAt: now })
    .where(and(eq(ownerProfile.id, ownerId), isNull(ownerProfile.setupCompletedAt)))
    .returning();

  const row = rows[0];
  if (!row) {
    throw new Error("Owner profile not found");
  }
  return toOwnerProfile(row);
}

export async function confirmSetupRecoveryCodes(
  ownerId: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(ownerProfile)
    .set({ setupRecoveryConfirmedAt: now })
    .where(and(eq(ownerProfile.id, ownerId), isNull(ownerProfile.setupCompletedAt)));
}

/** Invalidates an earlier save acknowledgement whenever a new code batch is issued. */
export async function clearSetupRecoveryConfirmation(
  ownerId: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(ownerProfile)
    .set({ setupRecoveryConfirmedAt: null })
    .where(and(eq(ownerProfile.id, ownerId), isNull(ownerProfile.setupCompletedAt)));
}
