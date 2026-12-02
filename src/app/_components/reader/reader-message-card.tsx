"use client";

import { useState } from "react";

import { ReaderAttachments } from "@/app/_components/reader/reader-attachments";
import { ReaderBody } from "@/app/_components/reader/reader-body";
import { Avatar } from "@/components/ui/avatar";
import { Icon } from "@/components/icons/icon";
import type { ReaderMessageView } from "@/lib/mail/reader";
import { cn } from "@/lib/utils/cn";

interface ReaderMessageCardProps {
  message: ReaderMessageView;
  defaultOpen: boolean;
  collapsible: boolean;
}

function MessageHeader({ message }: { message: ReaderMessageView }) {
  return (
    <span className="flex min-w-0 flex-1 items-start gap-3">
      <span aria-hidden="true" className="mt-0.5 shrink-0">
        <Avatar name={message.senderName} size="sm" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="truncate text-sm font-semibold text-foreground" dir="auto">
            {message.senderName}
          </span>
          <span className="truncate text-xs text-muted-foreground" dir="auto">
            {message.senderAddress}
          </span>
          {message.hasAttachments ? (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Icon name="paperclip" size={12} />
              <span className="sr-only">Has attachments.</span>
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 block text-xs text-muted-foreground">
          {message.toLabel ? (
            <span className="me-3">
              To: <span dir="auto">{message.toLabel}</span>
            </span>
          ) : null}
          {message.ccLabel ? (
            <span>
              Cc: <span dir="auto">{message.ccLabel}</span>
            </span>
          ) : null}
        </span>
      </span>
      <time
        dateTime={message.receivedIso}
        title={message.receivedLabel}
        className="shrink-0 text-xs tabular-nums text-muted-foreground"
      >
        {message.receivedLabel}
      </time>
    </span>
  );
}

/**
 * One conversation entry. Older messages start collapsed; opening one mounts
 * the body loader, so a long thread fetches bodies only when they are read.
 */
export function ReaderMessageCard({ message, defaultOpen, collapsible }: ReaderMessageCardProps) {
  const [open, setOpen] = useState(defaultOpen);

  if (!collapsible) {
    return (
      <article className="rounded-xl border border-border bg-surface p-4 shadow-xs sm:p-5">
        <MessageHeader message={message} />
        <div className="mt-4 border-t border-border pt-4">
          <ReaderBody
            messageId={message.id}
            senderName={message.senderName}
            receivedLabel={message.receivedLabel}
            autoLoad
          />
          {message.hasAttachments ? <ReaderAttachments messageId={message.id} /> : null}
        </div>
      </article>
    );
  }

  return (
    <details
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
      className={cn(
        "group rounded-xl border border-border bg-surface shadow-xs",
        open ? "p-4 sm:p-5" : "px-4 py-3 sm:px-5",
      )}
    >
      <summary className="flex cursor-pointer list-none items-start gap-3 rounded-md outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--ring)] [&::-webkit-details-marker]:hidden">
        <MessageHeader message={message} />
        <span
          aria-hidden="true"
          className="mt-1 shrink-0 text-muted-foreground transition-transform duration-[var(--motion-fast)] group-open:rotate-180"
        >
          <Icon name="chevron-down" size={16} />
        </span>
        <span className="sr-only">{open ? "Collapse message" : "Expand message"}</span>
      </summary>
      {open ? (
        <div className="mt-4 border-t border-border pt-4">
          <ReaderBody
            messageId={message.id}
            senderName={message.senderName}
            receivedLabel={message.receivedLabel}
            autoLoad
          />
          {message.hasAttachments ? <ReaderAttachments messageId={message.id} /> : null}
        </div>
      ) : null}
    </details>
  );
}
