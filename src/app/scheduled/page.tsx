import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { MailNav } from "@/components/layout/mail-nav";
import { Icon } from "@/components/icons/icon";
import { ComposeProvider } from "@/features/compose/compose-provider";
import { ScheduledList } from "@/features/schedule/scheduled-list";
import { listActiveScheduledEmails } from "@/server/repositories/scheduled-emails.repository";
import { getOwner } from "@/server/services/auth.service";
import { getComposeBootstrap } from "@/server/services/compose-bootstrap.service";

export const metadata: Metadata = { title: "Scheduled" };
export const dynamic = "force-dynamic";

/** Server-rendered active scheduled sends; the client list owns the actions. */
export default async function ScheduledPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const [items, composeBootstrap] = await Promise.all([
    listActiveScheduledEmails(),
    getComposeBootstrap(),
  ]);
  const owner = authenticated.owner;

  return (
    <ComposeProvider bootstrap={composeBootstrap}>
      <main className="min-h-full bg-surface-2 px-4 py-8 text-foreground sm:px-6 sm:py-12">
        <div className="mx-auto max-w-4xl">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
              <Link className="underline-offset-4 hover:underline" href="/">
                Inbox
              </Link>{" "}
              / Scheduled
            </nav>
            <MailNav active="scheduled" />
          </div>

          <header className="mt-5 border-b border-border pb-6">
            <h1 className="text-2xl font-semibold tracking-tight">Scheduled</h1>
            <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
              Messages waiting to go out. Times are shown in {owner.timezone}. Edit a message to
              return it to Drafts and open it in the composer, move it to a new time, send it now or
              cancel it.
            </p>
          </header>

          <div className="mt-6">
            <ScheduledList
              initialItems={items}
              now={new Date().toISOString()}
              timeZone={owner.timezone}
              hourCycle={owner.hourCycle}
              locale={owner.locale}
            />
          </div>

          <p className="mt-6 flex items-center gap-2 text-2xs text-muted-foreground">
            <Icon name="clock" size={13} aria-hidden="true" />
            Times never show seconds. A message due now goes out on the next dispatch. Editing
            removes the message from the schedule and returns it to Drafts.
          </p>
        </div>
      </main>
    </ComposeProvider>
  );
}
