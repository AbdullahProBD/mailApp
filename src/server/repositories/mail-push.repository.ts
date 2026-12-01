import "server-only";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { mailPushSubscriptions } from "@/lib/db/schema";

export const PUSH_PROVIDERS = ["gmail", "microsoft"] as const;
export type PushProvider = (typeof PUSH_PROVIDERS)[number];

export const PUSH_STATUSES = ["active", "error"] as const;
export type PushStatus = (typeof PUSH_STATUSES)[number];

export interface PushSubscription {
  id: string;
  accountId: string;
  provider: PushProvider;
  externalId: string;
  resource: string | null;
  secretHash: string | null;
  expiresAt: Date;
  status: PushStatus;
  lastError: string | null;
  lastErrorAt: Date | null;
  nextAttemptAt: Date | null;
  lastRenewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const secretHashSchema = z.string().regex(/^[a-f0-9]{64}$/u);

const upsertSchema = z.object({
  accountId: z.uuid(),
  provider: z.enum(PUSH_PROVIDERS),
  externalId: z.string().min(1).max(320),
  resource: z.string().max(1000).nullish(),
  secretHash: secretHashSchema.nullish(),
  expiresAt: z.date(),
});

export type UpsertPushSubscriptionInput = z.input<typeof upsertSchema>;

function toPushSubscription(row: typeof mailPushSubscriptions.$inferSelect): PushSubscription {
  return {
    id: row.id,
    accountId: row.accountId,
    provider: row.provider as PushProvider,
    externalId: row.externalId,
    resource: row.resource,
    secretHash: row.secretHash,
    expiresAt: row.expiresAt,
    status: (PUSH_STATUSES as readonly string[]).includes(row.status)
      ? (row.status as PushStatus)
      : "error",
    lastError: row.lastError,
    lastErrorAt: row.lastErrorAt,
    nextAttemptAt: row.nextAttemptAt,
    lastRenewedAt: row.lastRenewedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function getPushSubscription(
  accountId: string,
  db: DbExecutor = getDb(),
): Promise<PushSubscription | null> {
  const rows = await db
    .select()
    .from(mailPushSubscriptions)
    .where(eq(mailPushSubscriptions.accountId, accountId))
    .limit(1);
  const row = rows[0];
  return row ? toPushSubscription(row) : null;
}

export async function listPushSubscriptions(db: DbExecutor = getDb()): Promise<PushSubscription[]> {
  const rows = await db.select().from(mailPushSubscriptions);
  return rows.map(toPushSubscription);
}

export async function findPushSubscriptionByExternalId(
  provider: PushProvider,
  externalId: string,
  db: DbExecutor = getDb(),
): Promise<PushSubscription | null> {
  const rows = await db
    .select()
    .from(mailPushSubscriptions)
    .where(
      and(
        eq(mailPushSubscriptions.provider, provider),
        eq(mailPushSubscriptions.externalId, externalId),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row ? toPushSubscription(row) : null;
}

/** Creates or replaces the one subscription belonging to an account. */
export async function upsertPushSubscription(
  input: UpsertPushSubscriptionInput,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<PushSubscription> {
  const parsed = upsertSchema.parse(input);
  const rows = await db
    .insert(mailPushSubscriptions)
    .values({
      accountId: parsed.accountId,
      provider: parsed.provider,
      externalId: parsed.externalId,
      resource: parsed.resource ?? null,
      secretHash: parsed.secretHash ?? null,
      expiresAt: parsed.expiresAt,
      status: "active",
      lastRenewedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: mailPushSubscriptions.accountId,
      set: {
        provider: parsed.provider,
        externalId: parsed.externalId,
        resource: parsed.resource ?? null,
        secretHash: parsed.secretHash ?? null,
        expiresAt: parsed.expiresAt,
        status: "active",
        lastError: null,
        lastErrorAt: null,
        nextAttemptAt: null,
        lastRenewedAt: now,
        updatedAt: now,
      },
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("Push subscription upsert returned no row");
  return toPushSubscription(row);
}

/**
 * Records a failed create or renew without losing an existing subscription id.
 * A first failure inserts a placeholder row so backoff applies instead of
 * retrying the provider on every tick.
 */
export async function markPushSubscriptionFailure(
  accountId: string,
  provider: PushProvider,
  message: string,
  nextAttemptAt: Date,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .insert(mailPushSubscriptions)
    .values({
      accountId,
      provider,
      externalId: accountId,
      resource: null,
      secretHash: null,
      expiresAt: now,
      status: "error",
      lastError: message.slice(0, 500),
      lastErrorAt: now,
      nextAttemptAt,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: mailPushSubscriptions.accountId,
      set: {
        status: "error",
        lastError: message.slice(0, 500),
        lastErrorAt: now,
        nextAttemptAt,
        updatedAt: now,
      },
    });
}

export async function deletePushSubscription(
  accountId: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db.delete(mailPushSubscriptions).where(eq(mailPushSubscriptions.accountId, accountId));
}
