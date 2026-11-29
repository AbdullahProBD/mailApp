import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { formatDateTime } from "@/lib/datetime/format";
import { listMailAccounts } from "@/server/repositories/mail-accounts.repository";
import { listAllAliases } from "@/server/repositories/mail-account-aliases.repository";
import { listSyncStatuses } from "@/server/repositories/mail-sync.repository";
import { getOwner, isOwnerStepUpFresh } from "@/server/services/auth.service";
import { AccountsPanel, type AccountView } from "./accounts-panel";
import { SettingsNav } from "../settings-nav";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Mail accounts" };

/** Status codes the OAuth routes put in the redirect query string. */
const OAUTH_MESSAGES: Readonly<Record<string, string>> = {
  connected: "Account connected.",
  "step-up": "Verify it’s you before connecting a mailbox, then choose the provider again.",
  "not-configured":
    "OAuth is not configured on this deployment for that provider. Use an IMAP app password instead.",
  denied: "Authorization was cancelled at the provider.",
  invalid: "The authorization response was missing or invalid. Start the connection again.",
  invalid_state: "The authorization response expired or did not match this browser. Try again.",
  expired: "The authorization took too long. Start the connection again.",
  token_exchange: "The provider rejected the token exchange. Check the OAuth client configuration.",
  profile: "The provider did not return a mailbox address for that account.",
  unsupported: "That provider is not supported.",
};

export default async function AccountsSettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const params = await searchParams;
  const oauth = typeof params.oauth === "string" ? params.oauth : undefined;
  const [accounts, stepUpFresh, aliases] = await Promise.all([
    listMailAccounts(),
    isOwnerStepUpFresh(),
    listAllAliases(),
  ]);
  const syncStatuses = await listSyncStatuses(accounts.map((account) => account.id));
  const views: AccountView[] = accounts.map((account) => ({
    id: account.id,
    providerType: account.providerType,
    address: account.address,
    displayName: account.displayName,
    icon: account.icon,
    iconColor: account.iconColor,
    status: account.status,
    isDefaultSender: account.isDefaultSender,
    replyTo: account.replyTo,
    syncIntervalMinutes: account.syncIntervalMinutes,
    lastSyncedAt: account.lastSyncedAt?.toISOString() ?? null,
    lastSyncedLabel: account.lastSyncedAt
      ? formatDateTime(account.lastSyncedAt, {
          timeZone: authenticated.owner.timezone,
          hourCycle: authenticated.owner.hourCycle,
          locale: authenticated.owner.locale,
        })
      : null,
    syncError: syncStatuses.get(account.id)?.lastError ?? null,
    hasOauthTokens: account.hasOauthTokens,
    aliases: aliases
      .filter((alias) => alias.accountId === account.id)
      .map((alias) => ({
        id: alias.id,
        address: alias.address,
        displayName: alias.displayName,
        isDefault: alias.isDefault,
      })),
  }));

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / Accounts
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Mail accounts</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {authenticated.owner.email}. Accounts you connect here appear in the unified
          inbox, the account switcher and the composer.
        </p>
        <SettingsNav active="accounts" />
        <div className="mt-8">
          <AccountsPanel
            accounts={views}
            initiallyVerified={stepUpFresh}
            {...(oauth ? { oauthNotice: OAUTH_MESSAGES[oauth] ?? OAUTH_MESSAGES.invalid } : {})}
          />
        </div>
      </div>
    </main>
  );
}
