import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { SchedulingSettingsForm } from "./scheduling-settings";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Scheduling settings" };

export default async function SchedulingSettingsPage() {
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
          / Settings / Scheduling
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Scheduling</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {owner.email}. Defaults for drip spacing, send caps and batch limits.
        </p>
        <SettingsNav active="scheduling" />
        <div className="mt-8">
          <SchedulingSettingsForm
            initial={{
              dripIntervalSeconds: owner.dripIntervalSeconds,
              dailySendCap: owner.defaultDailySendCap,
              lateSendThresholdMinutes: owner.lateSendThresholdMinutes,
              maxBatchSize: owner.maxBatchSize,
              sendPaused: owner.sendPaused,
            }}
          />
        </div>
      </div>
    </main>
  );
}
