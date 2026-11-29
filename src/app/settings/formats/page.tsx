import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { TimeFormatsForm } from "./time-formats";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Time zone and formats" };

export default async function FormatsSettingsPage() {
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
          / Settings / Time &amp; formats
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Time &amp; formats</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {owner.email}. These defaults apply everywhere MailApp renders a date or
          time.
        </p>
        <SettingsNav active="formats" />
        <div className="mt-8">
          <TimeFormatsForm
            initial={{
              timezone: owner.timezone,
              hourCycle: owner.hourCycle,
              dateFormat: owner.dateFormat,
              weekStartsOn: owner.weekStartsOn,
            }}
            locale={owner.locale}
            nowIso={new Date().toISOString()}
          />
        </div>
      </div>
    </main>
  );
}
