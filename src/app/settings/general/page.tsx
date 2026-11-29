import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { GeneralSettingsForm } from "./general-settings";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "General settings" };

export default async function GeneralSettingsPage() {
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
          / Settings / General
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">General</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {owner.email}. Appearance, language and the page MailApp opens first.
        </p>
        <SettingsNav active="general" />
        <div className="mt-8">
          <GeneralSettingsForm
            initial={{
              theme: owner.theme,
              accent: owner.accent,
              density: owner.density,
              startPage: owner.startPage,
              locale: owner.locale,
            }}
          />
        </div>
      </div>
    </main>
  );
}
