import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { listMailAccounts } from "@/server/repositories/mail-accounts.repository";
import { listSignatures } from "@/server/repositories/signatures.repository";
import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { SignaturesPanel, type AccountSignatureView, type SignatureView } from "./signatures-panel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Signatures" };

export default async function SignaturesSettingsPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const [signatures, accounts] = await Promise.all([listSignatures(), listMailAccounts()]);
  const signatureViews: SignatureView[] = signatures.map((signature) => ({
    id: signature.id,
    name: signature.name,
    bodyHtml: signature.bodyHtml,
    isDefault: signature.isDefault,
  }));
  const accountViews: AccountSignatureView[] = accounts.map((account) => ({
    id: account.id,
    label: `${account.displayName} <${account.address}>`,
    signatureId: account.signatureId,
  }));

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / Signatures
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Signatures</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {authenticated.owner.email}. Write reusable sign-offs and choose one per
          account.
        </p>
        <SettingsNav active="signatures" />
        <div className="mt-8">
          <SignaturesPanel signatures={signatureViews} accounts={accountViews} />
        </div>
      </div>
    </main>
  );
}
