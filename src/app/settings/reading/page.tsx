import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { ReadingSettingsForm } from "./reading-settings";
import { SenderImagePermissions } from "./sender-image-permissions";
import { listSenderImageAllowlist } from "@/server/repositories/reader.repository";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Reading settings" };

export default async function ReadingSettingsPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const { owner } = authenticated;
  const allowedSenders = await listSenderImageAllowlist();

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / Reading
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Reading</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {owner.email}. These defaults apply to every account.
        </p>
        <SettingsNav active="reading" />
        <div className="mt-8">
          <ReadingSettingsForm
            initial={{
              remoteImagePolicy: owner.remoteImagePolicy,
              conversationView: owner.conversationView,
              markReadDelaySeconds: owner.markReadDelaySeconds,
              readingPanePosition: owner.readingPanePosition,
            }}
          />
        </div>
        <div className="mt-6">
          <SenderImagePermissions initial={allowedSenders} />
        </div>
      </div>
    </main>
  );
}
