import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { ShortcutSettingsForm } from "./shortcut-settings";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Keyboard shortcuts" };

export default async function ShortcutSettingsPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const { owner } = authenticated;

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / Keyboard shortcuts
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Keyboard shortcuts</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {owner.email}. View and rebind the shortcuts used across the mailbox.
        </p>
        <SettingsNav active="shortcuts" />
        <div className="mt-8">
          <ShortcutSettingsForm initial={owner.keybindings} />
        </div>
      </div>
    </main>
  );
}
