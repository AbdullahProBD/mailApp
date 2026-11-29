import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { DataPrivacyPanel } from "./data-privacy-panel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Data and privacy" };

export default async function DataSettingsPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / Data &amp; privacy
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Data &amp; privacy</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {authenticated.owner.email}. Export, import or permanently delete the data
          stored by this installation.
        </p>
        <SettingsNav active="data" />
        <div className="mt-8">
          <DataPrivacyPanel ownerEmail={authenticated.owner.email} />
        </div>
      </div>
    </main>
  );
}
