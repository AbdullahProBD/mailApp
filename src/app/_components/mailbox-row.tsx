"use client";

import Link from "next/link";

import { Avatar } from "@/components/ui/avatar";
import { Icon, type IconName } from "@/components/icons/icon";
import type { MailboxThreadView } from "@/lib/mail/mailbox";
import type { MailActionKind } from "@/lib/mail/sync";
import { cn } from "@/lib/utils/cn";

const FALLBACK_ACCOUNT_COLOR = "var(--accent)";

export interface MailboxRowProps {
  thread: MailboxThreadView;
  showAccountName: boolean;
  selected: boolean;
  busy: boolean;
  onSelect: (threadId: string, shiftKey: boolean) => void;
  onAction: (threadId: string, kind: MailActionKind) => void;
}

export function MailboxRow({
  thread,
  showAccountName,
  selected,
  busy,
  onSelect,
  onAction,
}: MailboxRowProps) {
  const sender = thread.senderName ?? thread.senderAddress;
  const readAction: MailActionKind = thread.isRead ? "unread" : "read";
  const starAction: MailActionKind = thread.isStarred ? "unstar" : "star";

  return (
    <li
      className={cn(
        "group relative flex items-start gap-1 px-2 py-3 transition-colors",
        "hover:bg-surface-2 focus-within:bg-surface-2",
        selected && "bg-accent-soft/40",
        !thread.isRead && !selected && "bg-accent-soft/20",
      )}
    >
      <label className="mt-1 flex size-6 shrink-0 cursor-pointer items-center justify-center">
        <input
          type="checkbox"
          checked={selected}
          disabled={busy}
          onChange={(event) => {
            const nativeEvent = event.nativeEvent as MouseEvent | KeyboardEvent;
            onSelect(thread.id, nativeEvent.shiftKey);
          }}
          aria-label={`Select conversation from ${sender}: ${thread.subject}`}
          className="size-4 cursor-pointer rounded border-border accent-[var(--accent)] disabled:cursor-not-allowed"
        />
      </label>

      <Link
        href={`/mail/${thread.id}`}
        className="min-w-0 flex-1 rounded-sm px-1 py-0.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ring)]"
      >
        <span className="flex min-w-0 items-start gap-3">
          <span aria-hidden="true" className="mt-0.5 shrink-0">
            <Avatar name={sender} size="sm" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2">
              <span
                className={cn(
                  "min-w-0 truncate text-sm",
                  thread.isRead ? "font-medium" : "font-semibold",
                )}
                title={sender}
                dir="auto"
              >
                {sender}
              </span>
              {thread.messageCount > 1 ? (
                <span
                  className="shrink-0 rounded-full bg-surface-3 px-1.5 text-2xs text-muted-foreground"
                  aria-label={`${String(thread.messageCount)} messages`}
                >
                  {formatCount(thread.messageCount)}
                </span>
              ) : null}
              <time
                dateTime={thread.receivedIso}
                title={thread.receivedFullLabel}
                className="ms-auto shrink-0 text-2xs text-muted-foreground"
              >
                {thread.receivedLabel}
              </time>
            </span>
            <span className="mt-0.5 flex items-center gap-1.5">
              {!thread.isRead ? (
                <>
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />
                  <span className="sr-only">Unread.</span>
                </>
              ) : null}
              <span
                className={cn(
                  "min-w-0 truncate text-sm",
                  thread.isRead ? "text-foreground" : "font-semibold text-foreground",
                )}
                title={thread.subject}
                dir="auto"
              >
                {thread.subject}
              </span>
              {thread.hasAttachments ? (
                <>
                  <Icon name="paperclip" size={14} className="shrink-0 text-muted-foreground" />
                  <span className="sr-only">Has attachments.</span>
                </>
              ) : null}
              {thread.isStarred ? (
                <>
                  <Icon name="star" size={14} className="shrink-0 text-warning" />
                  <span className="sr-only">Starred.</span>
                </>
              ) : null}
              <span className="ms-auto flex shrink-0 items-center gap-1.5">
                {showAccountName ? (
                  <span
                    aria-hidden="true"
                    className="hidden max-w-24 truncate text-2xs text-muted-foreground sm:inline"
                    dir="auto"
                  >
                    {thread.accountName}
                  </span>
                ) : null}
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: thread.accountColor ?? FALLBACK_ACCOUNT_COLOR }}
                />
                <span className="sr-only">{thread.accountName}</span>
              </span>
            </span>
            {thread.snippet ? (
              <span
                className="mt-0.5 line-clamp-1 block text-xs text-muted-foreground"
                title={thread.snippet}
                dir="auto"
              >
                {thread.snippet}
              </span>
            ) : null}
          </span>
        </span>
      </Link>

      <div
        className={cn(
          "flex shrink-0 items-center gap-0.5 pt-0.5 transition-opacity",
          "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-sm:opacity-100",
        )}
      >
        <RowAction
          icon="star"
          label={thread.isStarred ? `Unstar ${thread.subject}` : `Star ${thread.subject}`}
          disabled={busy}
          onClick={() => {
            onAction(thread.id, starAction);
          }}
          className={thread.isStarred ? "text-warning" : undefined}
        />
        <RowAction
          icon="mail"
          label={thread.isRead ? `Mark unread ${thread.subject}` : `Mark read ${thread.subject}`}
          disabled={busy}
          onClick={() => {
            onAction(thread.id, readAction);
          }}
          displayClass="hidden sm:inline-flex"
        />
        <RowAction
          icon="archive"
          label={`Archive ${thread.subject}`}
          disabled={busy}
          onClick={() => {
            onAction(thread.id, "archive");
          }}
          displayClass="hidden sm:inline-flex"
        />
        <RowAction
          icon="trash"
          label={`Move ${thread.subject} to trash`}
          disabled={busy}
          onClick={() => {
            onAction(thread.id, "trash");
          }}
          className="hover:text-danger"
        />
      </div>
    </li>
  );
}

function RowAction({
  icon,
  label,
  disabled,
  onClick,
  displayClass = "inline-flex",
  className,
}: {
  icon: IconName;
  label: string;
  disabled: boolean;
  onClick: () => void;
  displayClass?: string | undefined;
  className?: string | undefined;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "size-8 items-center justify-center rounded-md text-muted-foreground transition-colors",
        "hover:bg-surface-3 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
        "disabled:cursor-not-allowed disabled:opacity-50",
        displayClass,
        className,
      )}
    >
      <Icon name={icon} size={15} />
    </button>
  );
}

function formatCount(value: number): string {
  return value > 99 ? "99+" : String(value);
}
