import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";

import { ReaderMessageCard } from "@/app/_components/reader/reader-message-card";
import { ReaderReplyActions } from "@/app/_components/reader/reader-reply-actions";
import { Icon } from "@/components/icons/icon";
import { ComposeProvider } from "@/features/compose/compose-provider";
import { isOwnerSent, normalizeMailAddress } from "@/lib/mail/edit-as-new";
import { getOwnerProfile } from "@/server/repositories/owner-profile.repository";
import { getReaderThread, listReaderMessages } from "@/server/repositories/reader.repository";
import { getOwner } from "@/server/services/auth.service";
import { getComposeBootstrap } from "@/server/services/compose-bootstrap.service";
import { toReaderThreadView } from "@/server/services/reader-view.service";

export const metadata: Metadata = { title: "Conversation" };
export const dynamic = "force-dynamic";

const FALLBACK_ACCOUNT_COLOR = "var(--accent)";

export default async function ConversationPage({
  params,
}: {
  params: Promise<{ threadId: string }>;
}) {
  const profile = await getOwnerProfile();
  if (!profile?.setupCompletedAt) redirect("/setup");
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const { threadId } = await params;
  if (!z.uuid().safeParse(threadId).success) notFound();

  const thread = await getReaderThread(threadId);
  if (!thread) notFound();
  const messages = await listReaderMessages(threadId);
  if (messages.length === 0) notFound();

  const view = toReaderThreadView(thread, messages, authenticated.owner);
  const latest = view.messages.at(-1);
  const collapsible = view.messages.length > 1 && profile.conversationView;
  const composeBootstrap = await getComposeBootstrap();

  const threadAccountKey = normalizeMailAddress(view.accountAddress);
  const threadAccount = composeBootstrap.accounts.find(
    (account) => normalizeMailAddress(account.address) === threadAccountKey,
  );
  const canEditAsNew =
    latest !== undefined &&
    isOwnerSent(latest.senderAddress, {
      accountAddress: view.accountAddress,
      aliases: threadAccount?.aliases ?? [],
      ownerEmail: profile.email,
    });

  return (
    <ComposeProvider bootstrap={composeBootstrap}>
      <main className="min-h-full bg-surface-2 px-4 py-8 text-foreground sm:px-6 sm:py-10">
        <a
          href="#conversation"
          className="sr-only focus:not-sr-only focus:absolute focus:start-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-md"
        >
          Skip to conversation
        </a>

        <div className="mx-auto max-w-4xl">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <Link
              href="/"
              className="inline-flex h-[var(--control-h-sm)] items-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground transition-colors hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
            >
              <Icon name="arrow-left" size={14} />
              Back to inbox
            </Link>
            <div className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{
                  backgroundColor: view.accountColor ?? FALLBACK_ACCOUNT_COLOR,
                }}
              />
              <span className="max-w-52 truncate" dir="auto">
                {view.accountName}
              </span>
              <span className="sr-only">{view.accountAddress}</span>
            </div>
          </header>

          <div id="conversation" tabIndex={-1} className="mt-6 scroll-mt-6">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-5">
              <div className="min-w-0">
                <p className="text-2xs font-semibold uppercase tracking-[0.2em] text-accent">
                  Conversation
                </p>
                <h1
                  className="mt-1 text-2xl font-semibold tracking-tight text-balance break-words"
                  dir="auto"
                >
                  {view.subject}
                </h1>
                <p className="mt-2 text-xs text-muted-foreground">
                  {view.messageCount === 1 ? "1 message" : `${String(view.messageCount)} messages`}
                  {latest ? (
                    <>
                      {" · "}
                      <time dateTime={latest.receivedIso} title={latest.receivedLabel}>
                        {latest.receivedLabel}
                      </time>
                    </>
                  ) : null}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {view.isStarred ? (
                  <p className="inline-flex items-center gap-1.5 rounded-full bg-warning-soft px-2.5 py-1 text-2xs font-medium text-warning">
                    <Icon name="star" size={12} />
                    Starred
                  </p>
                ) : null}
                {latest ? (
                  <ReaderReplyActions messageId={latest.id} canEditAsNew={canEditAsNew} />
                ) : null}
              </div>
            </div>

            <ol className="mt-4 space-y-3" aria-label="Conversation messages">
              {view.messages.map((message) => (
                <li key={message.id}>
                  <ReaderMessageCard
                    message={message}
                    collapsible={collapsible}
                    defaultOpen={!collapsible || message.isLatest}
                  />
                </li>
              ))}
            </ol>
          </div>
        </div>
      </main>
    </ComposeProvider>
  );
}
