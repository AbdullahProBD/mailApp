import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { listLabels } from "@/server/repositories/labels.repository";
import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { LabelsPanel, type LabelView } from "./labels-panel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Labels and folders" };

export default async function LabelsSettingsPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const labels = await listLabels();
  const views: LabelView[] = labels.map((label) => ({
    id: label.id,
    name: label.name,
    color: label.color,
    parentId: label.parentId,
  }));

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / Labels &amp; folders
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Labels &amp; folders</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {authenticated.owner.email}. Create nested labels for organising mail across
          accounts.
        </p>
        <SettingsNav active="labels" />
        <div className="mt-8">
          <LabelsPanel labels={views} />
        </div>
      </div>
    </main>
  );
}
