"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { ReaderBodyErrorResponse, ReaderBodyResponse } from "@/lib/mail/reader";

type LoadState = "loading" | "ready" | "error";

interface ReaderBodyProps {
  messageId: string;
  senderName: string;
  receivedLabel: string;
  /** Load immediately (the newest message) or when its thread card opens. */
  autoLoad: boolean;
}

function errorMessage(status: number, body: ReaderBodyErrorResponse | null): string {
  if (status === 401) return "Your session ended. Reload the page to sign in again.";
  if (body?.message) return body.message;
  if (status === 404) return "This message is no longer on the mail server.";
  if (status === 413) return "This message is too large to open here.";
  return "Could not load this message. Try again.";
}

function AuthenticationNote({ body }: { body: ReaderBodyResponse }) {
  if (body.assessment.risk === "danger" || body.assessment.risk === "warning") {
    return (
      <Alert
        tone={body.assessment.risk === "danger" ? "danger" : "warning"}
        title={body.assessment.title}
        icon={<Icon name="alert-triangle" size={18} />}
      >
        {body.assessment.detail}
      </Alert>
    );
  }

  return (
    <p className="flex items-start gap-2 text-xs text-muted-foreground">
      <Icon
        name={body.assessment.risk === "pass" ? "check-circle" : "shield"}
        size={14}
        className="mt-0.5 shrink-0"
      />
      <span>{body.assessment.detail}</span>
    </p>
  );
}

/**
 * Loads one sanitised message body and renders it in a sandboxed iframe.
 *
 * The iframe has no scripts and no same-origin access. Links point at the
 * same-origin confirmation page and are allowed to replace the top-level page
 * only after the reader activates them.
 */
export function ReaderBody({ messageId, senderName, receivedLabel, autoLoad }: ReaderBodyProps) {
  const [state, setState] = useState<LoadState>("loading");
  const [body, setBody] = useState<ReaderBodyResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [savingSender, setSavingSender] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (loadImages = false, keepFrame = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (!keepFrame) setState("loading");
      setRefreshing(keepFrame);
      setError(null);
      setImageError(null);

      try {
        const response = await fetch(
          `/api/mail/messages/${encodeURIComponent(messageId)}/body${loadImages ? "?images=1" : ""}`,
          { cache: "no-store", credentials: "same-origin", signal: controller.signal },
        );
        const payload = (await response.json().catch(() => null)) as
          (ReaderBodyResponse & { ok: true }) | ReaderBodyErrorResponse | null;
        if (controller.signal.aborted) return;

        if (!response.ok || !payload || !payload.ok) {
          setError(errorMessage(response.status, payload && !payload.ok ? payload : null));
          if (!keepFrame) setState("error");
          return;
        }

        setBody(payload);
        setState("ready");
      } catch {
        if (controller.signal.aborted) return;
        setError("Could not load this message. Check your connection and try again.");
        if (!keepFrame) setState("error");
      } finally {
        if (!controller.signal.aborted) setRefreshing(false);
      }
    },
    [messageId],
  );

  useEffect(() => {
    if (!autoLoad) return;
    let cancelled = false;
    // Deferring keeps the first request out of the synchronous effect body.
    queueMicrotask(() => {
      if (!cancelled) void load();
    });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, [autoLoad, load]);

  async function alwaysLoadFromSender() {
    if (!body) return;
    setSavingSender(true);
    setImageError(null);
    try {
      const response = await fetch("/api/mail/image-policy", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: body.senderAddress }),
      });
      if (!response.ok) {
        setImageError("Could not save that choice. Try again.");
        return;
      }
      setBody((current) => (current ? { ...current, senderAllowed: true } : current));
      await load(true, true);
    } catch {
      setImageError("Could not save that choice. Check your connection and try again.");
    } finally {
      setSavingSender(false);
    }
  }

  if (state === "loading") {
    return (
      <div role="status" aria-label="Loading message" className="px-1 py-2">
        <div aria-hidden="true" className="space-y-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-11/12" />
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </div>
    );
  }

  if (state === "error" || !body) {
    return (
      <div
        role="alert"
        className="rounded-lg border border-danger/25 bg-danger-soft px-4 py-4 text-sm text-danger"
      >
        <p className="font-semibold">This message did not open</p>
        <p className="mt-1 leading-6">{error ?? "The message could not be loaded."}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => void load()}>
            Retry
          </Button>
          <Link
            href="/"
            className="inline-flex h-[var(--control-h-sm)] items-center rounded-md px-3 text-xs font-medium underline underline-offset-4"
          >
            Back to inbox
          </Link>
        </div>
      </div>
    );
  }

  const blockedCount = body.allowImages ? 0 : body.imageCount;

  return (
    <div className="space-y-3">
      <AuthenticationNote body={body} />

      {body.empty ? (
        <div
          role="status"
          className="rounded-lg border border-border bg-surface-2 px-4 py-5 text-sm text-muted-foreground"
        >
          This message has no readable HTML or text content.
        </div>
      ) : (
        <>
          {blockedCount > 0 ? (
            <div
              role="note"
              className="flex flex-wrap items-start gap-3 rounded-lg border border-warning/25 bg-warning-soft px-4 py-3 text-sm text-warning"
            >
              <Icon name="image" size={18} className="mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">
                  {blockedCount === 1
                    ? "1 remote image is blocked"
                    : `${String(blockedCount)} remote images are blocked`}
                </p>
                <p className="mt-1 leading-5">
                  Remote images can tell the sender when you opened this message.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={refreshing}
                  onClick={() => void load(true, true)}
                >
                  Load images
                </Button>
                {body.assessment.risk !== "danger" ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={savingSender}
                    disabled={refreshing}
                    aria-label={`Always from this sender, ${senderName} <${body.senderAddress}>`}
                    onClick={() => void alwaysLoadFromSender()}
                  >
                    Always from this sender
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {body.allowImages &&
          body.imageCount > 0 &&
          body.remoteImagePolicy !== "always" &&
          !body.senderAllowed &&
          body.assessment.risk !== "danger" ? (
            <p className="text-xs text-muted-foreground" role="status">
              Remote images are shown for this view only.{" "}
              <button
                type="button"
                className="font-medium underline underline-offset-4"
                disabled={savingSender}
                onClick={() => void alwaysLoadFromSender()}
              >
                Always load images from this sender
              </button>
            </p>
          ) : null}

          {imageError ? (
            <p role="alert" className="text-xs font-medium text-danger">
              {imageError}
            </p>
          ) : null}

          {error ? (
            <p role="alert" className="text-xs font-medium text-danger">
              {error}
            </p>
          ) : null}

          <iframe
            title={`Message from ${senderName}, ${receivedLabel}`}
            srcDoc={body.document}
            sandbox="allow-top-navigation-by-user-activation"
            referrerPolicy="no-referrer"
            style={{ height: `${String(body.suggestedHeight)}px` }}
            className="max-h-[65vh] min-h-44 w-full rounded-lg border border-border bg-surface"
          />
          <p className="text-xs text-muted-foreground">
            Links open a confirmation page before leaving MailApp.
          </p>
        </>
      )}
    </div>
  );
}
