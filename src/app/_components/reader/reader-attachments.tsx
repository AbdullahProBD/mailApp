"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { MAX_RECEIVED_ATTACHMENT_BYTES, formatFileSize } from "@/lib/mail/attachments";
import type {
  ReaderAttachmentView,
  ReaderAttachmentsResponse,
  ReaderBodyErrorResponse,
} from "@/lib/mail/reader";

type LoadState = "loading" | "ready" | "error" | "too-large";

interface ReaderAttachmentsProps {
  messageId: string;
}

function errorMessage(status: number, body: ReaderBodyErrorResponse | null): string {
  if (status === 401) return "Your session ended. Reload the page to sign in again.";
  if (body?.message) return body.message;
  if (status === 404) return "This message is no longer on the mail server.";
  return "Could not load the attachments. Try again.";
}

function downloadPath(messageId: string, attachmentId: string): string {
  return `/api/mail/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

function AttachmentRow({
  messageId,
  attachment,
}: {
  messageId: string;
  attachment: ReaderAttachmentView;
}) {
  const oversized = attachment.sizeBytes > MAX_RECEIVED_ATTACHMENT_BYTES;
  return (
    <li className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-surface-2 px-2.5 py-2">
      <Icon
        name="paperclip"
        size={14}
        className="shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
      <span
        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
        dir="auto"
        title={attachment.filename}
      >
        {attachment.filename}
      </span>
      <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
        {formatFileSize(attachment.sizeBytes)}
      </span>
      {oversized ? (
        <span className="shrink-0 text-2xs font-medium text-muted-foreground">
          Too large to download here
        </span>
      ) : (
        <a
          href={downloadPath(messageId, attachment.id)}
          download={attachment.filename}
          aria-label={`Download ${attachment.filename}`}
          className="inline-flex h-[var(--control-h-sm)] shrink-0 items-center gap-1 rounded-md px-2 text-2xs font-medium text-accent underline underline-offset-4 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
        >
          <Icon name="download" size={12} aria-hidden="true" />
          Download
        </a>
      )}
    </li>
  );
}

/**
 * Lazily loads attachment metadata for an open message. It renders names and
 * sizes only: file bytes are fetched by the download route, never previewed in
 * the reader.
 */
export function ReaderAttachments({ messageId }: ReaderAttachmentsProps) {
  const [state, setState] = useState<LoadState>("loading");
  const [attachments, setAttachments] = useState<ReaderAttachmentView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setState("loading");
    setError(null);

    try {
      const response = await fetch(
        `/api/mail/messages/${encodeURIComponent(messageId)}/attachments`,
        { cache: "no-store", credentials: "same-origin", signal: controller.signal },
      );
      const payload = (await response.json().catch(() => null)) as
        ReaderAttachmentsResponse | ReaderBodyErrorResponse | null;
      if (controller.signal.aborted) return;

      if (response.status === 413) {
        setState("too-large");
        return;
      }
      if (!response.ok || !payload || !payload.ok) {
        setError(errorMessage(response.status, payload && !payload.ok ? payload : null));
        setState("error");
        return;
      }

      setAttachments(payload.attachments);
      setState("ready");
    } catch {
      if (controller.signal.aborted) return;
      setError("Could not load the attachments. Check your connection and try again.");
      setState("error");
    }
  }, [messageId]);

  useEffect(() => {
    let cancelled = false;
    // Deferring keeps the first request out of the synchronous effect body.
    queueMicrotask(() => {
      if (!cancelled) void load();
    });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, [load]);

  return (
    <section
      className="mt-4 border-t border-border pt-4"
      aria-labelledby={`attachments-${messageId}`}
    >
      <h3
        id={`attachments-${messageId}`}
        className="text-2xs font-semibold uppercase tracking-[0.16em] text-muted-foreground"
      >
        Attachments
      </h3>

      {state === "loading" ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          Loading attachments…
        </p>
      ) : null}

      {state === "error" ? (
        <div role="alert" className="mt-2 text-xs text-danger">
          <p>{error ?? "The attachments could not be loaded."}</p>
          <Button size="sm" variant="secondary" className="mt-2" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      ) : null}

      {state === "too-large" ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          These attachments are too large to download here.
        </p>
      ) : null}

      {state === "ready" && attachments.length === 0 ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          No downloadable attachments.
        </p>
      ) : null}

      {state === "ready" && attachments.length > 0 ? (
        <ul className="mt-2 space-y-1.5">
          {attachments.map((attachment) => (
            <AttachmentRow key={attachment.id} messageId={messageId} attachment={attachment} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
