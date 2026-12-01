import "server-only";

import type { DbExecutor } from "@/lib/db/client";
import type { ComposeBootstrap } from "@/lib/mail/compose";
import { listAllAliases } from "@/server/repositories/mail-account-aliases.repository";
import { listMailAccounts } from "@/server/repositories/mail-accounts.repository";
import { listSignatures } from "@/server/repositories/signatures.repository";
import { listTemplates } from "@/server/repositories/templates.repository";

/**
 * Everything the composer needs for its first paint. Credentials, provider
 * cursor state and raw tokens never cross this boundary.
 */
export async function getComposeBootstrap(db?: DbExecutor): Promise<ComposeBootstrap> {
  const [accounts, aliases, signatures, templates] = await Promise.all([
    listMailAccounts(db),
    listAllAliases(db),
    listSignatures(db),
    listTemplates(db),
  ]);

  return {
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
