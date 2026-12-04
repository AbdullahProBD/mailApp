"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { ScheduledListSkeleton } from "@/components/skeletons";
import { formatCountdown, formatDateTime } from "@/lib/datetime/format";
import { summarizeRecipients, type ScheduledSendItem } from "@/lib/mail/scheduled";

interface ScheduledListProps {
  initialItems: ScheduledSendItem[];
  /** Server snapshot so the first client render matches the server HTML. */
  now: string;
  timeZone: string;
  hourCycle: 12 | 24;
  locale: string;
}

interface ListPayload {
  ok?: boolean;
  items?: ScheduledSendItem[];
}

interface ActionPayload {
  ok?: boolean;
  error?: string;
}

type BusyAction = { id: string; action: "send-now" | "cancel" } | null;

async function fetchItems(): Promise<ScheduledSendItem[]> {
  const response = await fetch("/api/mail/scheduled", {
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  const payload = (await response.json().catch(() => null)) as ListPayload | null;
  if (!response.ok || !payload?.ok) throw new Error("request-failed");
  return payload.items ?? [];
}

async function requestAction(
  id: string,
  action: "send-now" | "cancel",
): Promise<{ status: number; payload: ActionPayload | null }> {
  const response = await fetch(`/api/mail/scheduled/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  const payload = (await response.json().catch(() => null)) as ActionPayload | null;
  return { status: response.status, payload };
}

/**
 * The active scheduled-send list.
 *
 * The server renders the first page. This component only owns the per-row
 * actions, the seconds-free countdown and the retry/reload path. A successful
 * "Send now" moves the row to due now locally; delivery still belongs to the
 * dispatcher.
 */
export function ScheduledList({
  initialItems,
  now,
  timeZone,
  hourCycle,
  locale,
}: ScheduledListProps) {
  const { toast } = useToast();
  const [items, setItems] = useState(initialItems);
  const [currentTime, setCurrentTime] = useState(() => {
    const parsed = Date.parse(now);
    return Number.isNaN(parsed) ? Date.now() : parsed;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setCurrentTime(Date.now());
    }, 30_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await fetchItems());
    } catch {
      setError("Could not load scheduled messages. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  async function cancel(item: ScheduledSendItem) {
    if (busy) return;
    setBusy({ id: item.id, action: "cancel" });
    try {
      const { status, payload } = await requestAction(item.id, "cancel");
      if (status === 200 && payload?.ok) {
        setItems((current) => current.filter((candidate) => candidate.id !== item.id));
        toast({
          tone: "success",
          title: "Scheduled send cancelled",
          description: "The draft is back in Drafts.",
        });
        return;
      }
      if (status === 404) {
        setItems((current) => current.filter((candidate) => candidate.id !== item.id));
        toast({
          tone: "danger",
          title: "That scheduled send no longer exists",
          description: "The list has been refreshed.",
        });
        return;
      }
      if (status === 409) {
        toast({
          tone: "danger",
          title: "That message is already being sent",
          description: "It can no longer be cancelled.",
        });
        await load();
        return;
      }
      toast({
        tone: "danger",
        title: "Could not cancel that scheduled send",
        description: "Check your connection and try again.",
      });
    } catch {
      toast({
        tone: "danger",
        title: "Could not cancel that scheduled send",
        description: "Check your connection and try again.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function sendNow(item: ScheduledSendItem) {
    if (busy) return;
    setBusy({ id: item.id, action: "send-now" });
    try {
      const { status, payload } = await requestAction(item.id, "send-now");
      if (status === 200 && payload?.ok) {
        const dueAt = new Date();
        setCurrentTime(dueAt.getTime());
        setItems((current) =>
          current.map((candidate) =>
            candidate.id === item.id ? { ...candidate, sendAtUtc: dueAt.toISOString() } : candidate,
          ),
        );
        toast({
          tone: "success",
          title: "Sending now",
          description: "The message is due now and will go out on the next dispatch.",
        });
        return;
      }
      if (status === 404) {
        setItems((current) => current.filter((candidate) => candidate.id !== item.id));
        toast({
          tone: "danger",
          title: "That scheduled send no longer exists",
          description: "The list has been refreshed.",
        });
        return;
      }
      if (status === 409) {
        toast({
          tone: "danger",
          title: "That message is already being sent",
          description: "It is already with the dispatcher.",
        });
        await load();
        return;
      }
      toast({
        tone: "danger",
        title: "Could not send that message now",
        description: "Check your connection and try again.",
      });
    } catch {
      toast({
        tone: "danger",
        title: "Could not send that message now",
        description: "Check your connection and try again.",
      });
    } finally {
      setBusy(null);
    }
  }

  if (loading) return <ScheduledListSkeleton />;

  if (error) {
    return (
      <ErrorState
        title="Scheduled messages unavailable"
        description={error}
        action={
          <Button size="sm" onClick={() => void load()}>
            Try again
          </Button>
        }
      />
    );
  }

  if (items.length === 0) {
    return (
      <EmptyState
        icon={<Icon name="clock" size={28} />}
        title="Nothing scheduled"
        description="Messages you choose to send later appear here until they go out."
        action={
          <Link
            href="/"
            className="inline-flex h-[var(--control-h-sm)] items-center rounded-md border border-border bg-surface px-3 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-surface-2"
          >
            Go to inbox
          </Link>
        }
      />
    );
  }

  return (
    <ul
      aria-label="Scheduled messages"
      aria-busy={busy ? true : undefined}
      className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface"
    >
      {items.map((item) => {
        const subject = item.subject.trim() || "(no subject)";
        const recipientList = item.recipients.join(", ");
        const recipientSummary = summarizeRecipients(item.recipients);
        const sendAt = new Date(item.sendAtUtc);
        const countdown = formatCountdown(item.sendAtUtc, { now: currentTime });
        const sending = item.state === "sending";
        const busyHere = busy && busy.id === item.id ? busy.action : null;
        return (
          <li key={item.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start">
            <span
              aria-hidden="true"
              className="mt-1 hidden size-2.5 shrink-0 rounded-full sm:block"
              style={{ backgroundColor: item.accountColor ?? "var(--accent)" }}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-full sm:hidden"
                    style={{ backgroundColor: item.accountColor ?? "var(--accent)" }}
                  />
                  <span className="max-w-48 truncate" dir="auto">
                    {item.accountName}
                  </span>
                </span>
                {sending ? (
                  <Badge tone="warning" size="sm" dot>
                    Sending
                  </Badge>
                ) : null}
              </div>
              <p className="mt-1 truncate text-sm font-semibold text-foreground" dir="auto">
                {subject}
              </p>
              <p
                className="mt-0.5 truncate text-xs text-muted-foreground"
                title={recipientList || undefined}
              >
                To {recipientSummary}
              </p>
              <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                <span data-scheduled-time>
                  {formatDateTime(sendAt, { timeZone, hourCycle, locale })}
                </span>
                <span aria-hidden="true">·</span>
                <span data-scheduled-countdown className="font-medium text-foreground">
                  {countdown}
                </span>
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2 sm:pt-1">
              <Button
                size="sm"
                variant="secondary"
                loading={busyHere === "send-now"}
                disabled={busy !== null || sending}
                aria-label={`Send ${subject} now`}
                onClick={() => {
                  void sendNow(item);
                }}
              >
                Send now
              </Button>
              <Button
                size="sm"
                variant="danger"
                loading={busyHere === "cancel"}
                disabled={busy !== null || sending}
                aria-label={`Cancel scheduled send to ${recipientList || "no recipients"}`}
                onClick={() => {
                  void cancel(item);
                }}
              >
                Cancel
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
