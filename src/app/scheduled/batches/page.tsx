import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { MailNav } from "@/components/layout/mail-nav";
import { Icon } from "@/components/icons/icon";
import { BatchList } from "@/features/schedule/batch-list";
import { listScheduleBatchSummaries } from "@/server/repositories/schedule-batches.repository";
import { getOwner } from "@/server/services/auth.service";

export const metadata: Metadata = { title: "Batches" };
export const dynamic = "force-dynamic";

/** Server-rendered batch progress; the client list owns pause/resume/cancel. */
export default async function BatchesPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const items = await listScheduleBatchSummaries();
  const owner = authenticated.owner;

  return (
    <main className="min-h-full bg-surface-2 px-4 py-8 text-foreground sm:px-6 sm:py-12">
      <div className="mx-auto max-w-4xl">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
            <Link className="underline-offset-4 hover:underline" href="/">
              Inbox
            </Link>{" "}
            /{" "}
            <Link className="underline-offset-4 hover:underline" href="/scheduled">
              Scheduled
            </Link>{" "}
            / Batches
          </nav>
          <MailNav active="batches" />
        </div>

        <header className="mt-5 border-b border-border pb-6">
          <h1 className="text-2xl font-semibold tracking-tight">Batches</h1>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
            Drip batches send one private message per recipient at a fixed spacing. Pause or resume
            the remainder, reorder, edit or remove waiting messages, change its spacing or start,
            send the next message now, or cancel every message that has not gone out. Times use{" "}
            {owner.timezone} and never show seconds.
          </p>
        </header>

        <div className="mt-6">
          <BatchList
            initialItems={items}
            timeZone={owner.timezone}
            hourCycle={owner.hourCycle}
            locale={owner.locale}
          />
        </div>

        <p className="mt-6 flex items-center gap-2 text-2xs text-muted-foreground">
          <Icon name="clock" size={13} aria-hidden="true" />
          Pausing stops new claims; one message already with the dispatcher may still finish.
          Cancelling removes the remaining private drafts from Drafts.
        </p>
      </div>
    </main>
  );
}
