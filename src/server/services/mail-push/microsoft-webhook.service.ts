import "server-only";

import { z } from "zod";

import type { DbExecutor } from "@/lib/db/client";
import { getServerEnv } from "@/lib/env";
import { verifyHmac } from "@/lib/crypto/hash";
import { consumeDistributedRateLimit } from "@/server/services/rate-limit.service";
import { findPushSubscriptionByExternalId } from "@/server/repositories/mail-push.repository";

const NOTIFICATION_REPLAY_WINDOW_SECONDS = 15;

// Microsoft Graph notification envelope. Unknown fields are ignored so a new
// provider field cannot break delivery.
const notificationSchema = z.object({
  subscriptionId: z.string().min(1).max(300),
  clientState: z.string().min(1).max(500).optional(),
  changeType: z.string().min(1).max(40),
  resource: z.string().max(2000).optional(),
  tenantId: z.string().max(200).optional(),
});

const notificationBodySchema = z.object({
  value: z.array(notificationSchema).min(1).max(1000),
});

export type MicrosoftNotification = z.infer<typeof notificationSchema>;

export interface MicrosoftNotificationResult {
  /** Accounts that should sync, de-duplicated. */
  accountIds: string[];
  /** Notifications whose clientState matched a live subscription. */
  accepted: number;
  /** Notifications rejected for a missing, expired or mismatched subscription. */
  rejected: number;
  /** Accepted notifications suppressed as replays inside the short window. */
  duplicates: number;
}

export interface ResolveMicrosoftNotificationsOptions {
  now?: Date;
  db?: DbExecutor;
  /** Test seam for the distributed replay counter. */
  claimReplay?: (key: string) => Promise<boolean>;
}

async function claimDefaultReplay(key: string): Promise<boolean> {
  const result = await consumeDistributedRateLimit({
    key,
    limit: 1,
    windowSeconds: NOTIFICATION_REPLAY_WINDOW_SECONDS,
  });
  return result.allowed;
}

/** Parses an untrusted Graph notification body. Returns null on malformed input. */
export function parseMicrosoftNotifications(input: unknown): MicrosoftNotification[] | null {
  const parsed = notificationBodySchema.safeParse(input);
  return parsed.success ? parsed.data.value : null;
}

/**
 * Resolves a Graph notification batch to MailApp accounts.
 *
 * The subscription id is only a lookup key; the notification is accepted only
 * when its clientState proves possession of the secret we generated at
 * subscription creation. Replay counters are short-lived because a repeated
 * notification only triggers an idempotent sync.
 */
export async function resolveMicrosoftNotifications(
  notifications: readonly MicrosoftNotification[],
  options: ResolveMicrosoftNotificationsOptions = {},
): Promise<MicrosoftNotificationResult> {
  const now = options.now ?? new Date();
  const db = options.db;
  const claimReplay = options.claimReplay ?? claimDefaultReplay;
  const pepper = getServerEnv().SESSION_PEPPER;
  const cache = new Map<string, Awaited<ReturnType<typeof findPushSubscriptionByExternalId>>>();
  const accountIds = new Set<string>();
  let accepted = 0;
  let rejected = 0;
  let duplicates = 0;

  for (const notification of notifications) {
    let subscription = cache.get(notification.subscriptionId);
    if (subscription === undefined) {
      subscription = await findPushSubscriptionByExternalId(
        "microsoft",
        notification.subscriptionId,
        db,
      );
      cache.set(notification.subscriptionId, subscription);
    }

    if (
      !subscription ||
      subscription.provider !== "microsoft" ||
      subscription.status !== "active" ||
      subscription.expiresAt.getTime() <= now.getTime() ||
      !subscription.secretHash
    ) {
      rejected += 1;
      continue;
    }

    // A missing state still goes through the HMAC comparison, so the check is
    // never skipped based on the payload shape.
    const clientState = notification.clientState ?? "";
    if (!verifyHmac(clientState, subscription.secretHash, pepper)) {
      rejected += 1;
      continue;
    }

    if (!["created", "updated", "deleted"].includes(notification.changeType)) {
      rejected += 1;
      continue;
    }

    accepted += 1;
    const replayKey = `webhook:microsoft:${subscription.externalId}:${notification.changeType}:${notification.resource ?? ""}`;
    if (!(await claimReplay(replayKey))) {
      duplicates += 1;
      continue;
    }
    accountIds.add(subscription.accountId);
  }

  return { accountIds: [...accountIds], accepted, rejected, duplicates };
}
