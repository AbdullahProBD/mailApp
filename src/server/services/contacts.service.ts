import "server-only";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { MAX_CONTACT_SUGGESTIONS, type ContactSuggestion } from "@/lib/mail/contacts";
import { listContactSuggestions } from "@/server/repositories/contacts.repository";
import { listAllAliases } from "@/server/repositories/mail-account-aliases.repository";
import { listMailAccounts } from "@/server/repositories/mail-accounts.repository";
import { getOwnerProfile } from "@/server/repositories/owner-profile.repository";

export interface ContactSuggestionOptions {
  db?: DbExecutor;
  limit?: number;
}

/**
 * Suggests recipients the owner has corresponded with, never the owner's own
 * account addresses, aliases or profile email.
 */
export async function getContactSuggestions(
  query: string,
  options: ContactSuggestionOptions = {},
): Promise<ContactSuggestion[]> {
  const db = options.db ?? getDb();
  const [accounts, aliases, profile] = await Promise.all([
    listMailAccounts(db),
    listAllAliases(db),
    getOwnerProfile(db),
  ]);

  const exclude = [
    ...accounts.map((account) => account.address),
    ...aliases.map((alias) => alias.address),
    profile?.email ?? "",
  ];

  return listContactSuggestions(
    {
      query,
      exclude,
      limit: options.limit ?? MAX_CONTACT_SUGGESTIONS,
    },
    db,
  );
}
