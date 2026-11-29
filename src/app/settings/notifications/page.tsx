import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { NotificationSettingsForm } from "./notification-settings";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Notification settings" };

export default async function NotificationSettingsPage() {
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
          / Settings / Notifications
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Notifications</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {owner.email}. Notification channels and quiet hours.
        </p>
        <SettingsNav active="notifications" />
        <div className="mt-8">
          <NotificationSettingsForm
            initial={{
              inApp: owner.notifyInApp,
              browserPush: owner.notifyBrowserPush,
              quietHoursEnabled: owner.quietHoursEnabled,
              quietHoursStart: owner.quietHoursStart,
              quietHoursEnd: owner.quietHoursEnd,
            }}
          />
        </div>
      </div>
    </main>
  );
}
