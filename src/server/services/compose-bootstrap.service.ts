import "server-only";

import type { DbExecutor } from "@/lib/db/client";
import { getServerEnv } from "@/lib/env";
import { isSupportedTimeZone } from "@/lib/datetime/timezone";
import { MAX_BATCH_RECIPIENTS } from "@/lib/mail/batch";
import type { ComposeBootstrap } from "@/lib/mail/compose";
import { listAllAliases } from "@/server/repositories/mail-account-aliases.repository";
import { listMailAccounts } from "@/server/repositories/mail-accounts.repository";
import { getOwnerProfile } from "@/server/repositories/owner-profile.repository";
import { listSendQuotaUsage } from "@/server/repositories/send-quota.repository";
import { listSignatures } from "@/server/repositories/signatures.repository";
import { listTemplates } from "@/server/repositories/templates.repository";

/**
 * Everything the composer needs for its first paint. Credentials, provider
 * cursor state and raw tokens never cross this boundary.
 */
export async function getComposeBootstrap(db?: DbExecutor): Promise<ComposeBootstrap> {
  const env = getServerEnv();
  const [accounts, aliases, signatures, templates, owner, quota] = await Promise.all([
    listMailAccounts(db),
    listAllAliases(db),
    listSignatures(db),
    listTemplates(db),
    getOwnerProfile(db),
    listSendQuotaUsage(new Date(), db),
  ]);

  // The owner profile cap is authoritative; the environment value only fills in
  // while the install is unclaimed. The step-up threshold is bounded by both the
  // owner's batch cap and the absolute request cap.
  const dailySendCap = owner?.defaultDailySendCap ?? env.SEND_DAILY_CAP;
  const batchStepUpThreshold = Math.min(
    env.BATCH_STEP_UP_THRESHOLD,
    owner?.maxBatchSize ?? env.MAX_BATCH_SIZE,
    MAX_BATCH_RECIPIENTS,
  );

  return {
    timeZone: owner && isSupportedTimeZone(owner.timezone) ? owner.timezone : "UTC",
    locale: owner?.locale ?? "en-GB",
    hourCycle: owner?.hourCycle ?? 24,
    ...(owner ? { dripIntervalSeconds: owner.dripIntervalSeconds } : {}),
    sendPaused: owner?.sendPaused ?? false,
    batchStepUpThreshold,
    accounts: accounts
      .filter((account) => account.status !== "disconnected")
      .map((account) => ({
        id: account.id,
        address: account.address,
        displayName: account.displayName,
        iconColor: account.iconColor,
        providerType: account.providerType,
        signatureId: account.signatureId,
        isDefaultSender: account.isDefaultSender,
        dailySendCap,
        dailySentCount: quota.get(account.id) ?? 0,
        aliases: aliases
          .filter((alias) => alias.accountId === account.id)
          .map((alias) => ({
            id: alias.id,
            address: alias.address,
            displayName: alias.displayName,
            isDefault: alias.isDefault,
          })),
      })),
    signatures: signatures.map((signature) => ({
      id: signature.id,
      name: signature.name,
      bodyHtml: signature.bodyHtml,
      isDefault: signature.isDefault,
    })),
    templates: templates.map((template) => ({
      id: template.id,
      name: template.name,
      subject: template.subject,
      bodyHtml: template.bodyHtml,
      bodyText: template.bodyText,
    })),
  };
}
