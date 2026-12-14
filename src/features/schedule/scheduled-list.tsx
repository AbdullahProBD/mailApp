"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DateTimePicker } from "@/components/ui/datetime-picker";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { ScheduledListSkeleton } from "@/components/skeletons";
import { useCompose } from "@/features/compose/compose-provider";
import { formatCountdown, formatDateTime } from "@/lib/datetime/format";
import { dateKeyInZone, dateTimePartsInZone, type DateTimeValue } from "@/lib/datetime/timezone";
import { MAX_SCHEDULE_AHEAD_MS, scheduleBoundsError } from "@/lib/mail/schedule";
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

interface ReschedulePayload extends ActionPayload {
  sendAtUtc?: string;
}

type BusyAction = { id: string; action: "edit" | "reschedule" | "send-now" | "cancel" } | null;

const RESCHEDULE_ERRORS: Record<string, string> = {
  invalid: "Choose a time at least a minute from now, within the next year.",
  conflict: "That message is already being sent or is no longer scheduled.",
  "not-found": "That scheduled send no longer exists.",
  unauthorized: "Your session expired. Reload the page and try again.",
};

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** The strict wall-clock body the reschedule route accepts for a chosen instant. */
function wallClockRequestParts(value: DateTimeValue): { localDate: string; localTime: string } {
  const parts = dateTimePartsInZone(value.instant, value.timeZone);
  return {
    localDate: dateKeyInZone(value.instant, value.timeZone),
    localTime: `${pad2(parts.hour)}:${pad2(parts.minute)}`,
  };
}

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

async function requestReschedule(
  id: string,
  body: { timeZone: string; localDate: string; localTime: string },
): Promise<{ status: number; payload: ReschedulePayload | null }> {
  const response = await fetch(`/api/mail/scheduled/${encodeURIComponent(id)}/reschedule`, {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => null)) as ReschedulePayload | null;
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
  const { openDraft } = useCompose();
  const [items, setItems] = useState(initialItems);
  const [currentTime, setCurrentTime] = useState(() => {
    const parsed = Date.parse(now);
    return Number.isNaN(parsed) ? Date.now() : parsed;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [editTarget, setEditTarget] = useState<ScheduledSendItem | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [rescheduleTarget, setRescheduleTarget] = useState<ScheduledSendItem | null>(null);
  const [rescheduleValue, setRescheduleValue] = useState<DateTimeValue | null>(null);
  const [rescheduleNow, setRescheduleNow] = useState(() => new Date());
  const [rescheduleError, setRescheduleError] = useState<string | null>(null);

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

  function resetEdit(): void {
    setEditTarget(null);
    setEditError(null);
  }

  function closeEdit(): void {
    if (busy?.action === "edit") return;
    resetEdit();
  }

  /** Confirms the cancel-then-open edit flow for one active row. */
  function openEdit(item: ScheduledSendItem): void {
    if (busy || item.state === "sending") return;
    setEditError(null);
    setEditTarget(item);
  }

  /**
   * Edit is implemented as cancel-then-open: the queue releases the draft, then
   * the composer opens the same draft from Drafts. Nothing is sent by this path.
   */
  async function edit(): Promise<void> {
    const target = editTarget;
    if (!target || busy) return;
    setEditError(null);
    setBusy({ id: target.id, action: "edit" });
    try {
      const { status, payload } = await requestAction(target.id, "cancel");
      if (status === 200 && payload?.ok) {
        setItems((current) => current.filter((candidate) => candidate.id !== target.id));
        resetEdit();
        void openDraft(target.draftId);
        toast({
          tone: "success",
          title: "Draft open",
          description: "The message is no longer scheduled and is back in Drafts.",
        });
        return;
      }
      if (status === 404) {
        setItems((current) => current.filter((candidate) => candidate.id !== target.id));
        resetEdit();
        toast({
          tone: "danger",
          title: "That scheduled send no longer exists",
          description: "The list has been refreshed.",
        });
        await load();
        return;
      }
      if (status === 409) {
        resetEdit();
        toast({
          tone: "danger",
          title: "That message is already being sent",
          description: "It can no longer be edited or cancelled.",
        });
        await load();
        return;
      }
      setEditError(
        "Could not remove that message from the schedule. Check your connection and try again.",
      );
    } catch {
      setEditError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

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
            candidate.id === item.id
              ? { ...candidate, sendAtUtc: dueAt.toISOString(), heldAt: null }
              : candidate,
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

  function resetReschedule(): void {
    setRescheduleTarget(null);
    setRescheduleError(null);
  }

  function closeReschedule(): void {
    if (busy?.action === "reschedule") return;
    resetReschedule();
  }

  /** Opens the dialog at the row's current instant in the page owner's zone. */
  function openReschedule(item: ScheduledSendItem): void {
    if (busy || item.state === "sending") return;
    const openedAt = new Date();
    setRescheduleNow(openedAt);
    setRescheduleValue({ instant: new Date(item.sendAtUtc), timeZone });
    setRescheduleError(null);
    setRescheduleTarget(item);
  }

  async function reschedule(): Promise<void> {
    const target = rescheduleTarget;
    const value = rescheduleValue;
    if (!target || !value || busy) return;
    setRescheduleError(null);

    const bounds = scheduleBoundsError(value.instant, new Date());
    if (bounds) {
      setRescheduleError(
        RESCHEDULE_ERRORS.invalid ??
          "Choose a time at least a minute from now, within the next year.",
      );
      return;
    }

    setBusy({ id: target.id, action: "reschedule" });
    try {
      const { localDate, localTime } = wallClockRequestParts(value);
      const { status, payload } = await requestReschedule(target.id, {
        timeZone: value.timeZone,
        localDate,
        localTime,
      });

      if (status === 200 && payload?.ok && payload.sendAtUtc) {
        const nextSendAt = new Date(payload.sendAtUtc);
        setCurrentTime(Date.now());
        setItems((current) =>
          current.map((candidate) =>
            candidate.id === target.id
              ? {
                  ...candidate,
                  sendAtUtc: nextSendAt.toISOString(),
                  timeZone: value.timeZone,
                  heldAt: null,
                }
              : candidate,
          ),
        );
        resetReschedule();
        toast({
          tone: "success",
          title: `Rescheduled for ${formatDateTime(nextSendAt, {
            timeZone,
            hourCycle,
            locale,
          })}`,
        });
        return;
      }

      if (status === 404) {
        setItems((current) => current.filter((candidate) => candidate.id !== target.id));
        resetReschedule();
        toast({
          tone: "danger",
          title: "That scheduled send no longer exists",
          description: "The list has been refreshed.",
        });
        return;
      }

      if (status === 409) {
        resetReschedule();
        toast({
          tone: "danger",
          title: "That scheduled send can no longer be rescheduled",
          description: "It is already being sent or is no longer scheduled.",
        });
        await load();
        return;
      }

      const code = payload?.error;
      if (code === "invalid" || code === "unauthorized") {
        setRescheduleError(
          RESCHEDULE_ERRORS[code] ?? "Could not reschedule that message. Try again.",
        );
        return;
      }

      setRescheduleError("Could not reschedule that message. Check your connection and try again.");
    } catch {
      setRescheduleError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  const rescheduleMinDate = dateKeyInZone(rescheduleNow, rescheduleValue?.timeZone ?? timeZone);
  const rescheduleMaxDate = dateKeyInZone(
    new Date(rescheduleNow.getTime() + MAX_SCHEDULE_AHEAD_MS),
    rescheduleValue?.timeZone ?? timeZone,
  );
  const rescheduleSummary = rescheduleValue
    ? formatDateTime(rescheduleValue.instant, {
        timeZone: rescheduleValue.timeZone,
        hourCycle,
        locale,
      })
    : "";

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
    <>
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
                  {item.heldAt ? (
                    <Badge tone="danger" size="sm" dot>
                      Needs confirmation
                    </Badge>
                  ) : null}
                </div>
                {item.heldAt ? (
                  <p className="mt-1 text-xs text-danger">
                    Held because it is too far overdue to send automatically. Send it now,
                    reschedule or cancel to confirm.
                  </p>
                ) : null}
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
              <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end sm:pt-1">
                {!sending ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busyHere === "edit"}
                    disabled={busy !== null}
                    aria-label={`Edit ${subject}`}
                    onClick={() => {
                      openEdit(item);
                    }}
                  >
                    Edit
                  </Button>
                ) : null}
                {!sending ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busyHere === "reschedule"}
                    disabled={busy !== null}
                    aria-label={`Reschedule ${subject}`}
                    onClick={() => {
                      openReschedule(item);
                    }}
                  >
                    Reschedule
                  </Button>
                ) : null}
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

      <Dialog
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!open) closeEdit();
        }}
        title="Edit scheduled send"
        description="Editing removes this message from the schedule and returns it to Drafts. Nothing is sent until you schedule or send it again."
        dismissible={busy?.action !== "edit"}
        footer={
          <>
            <Button variant="secondary" disabled={busy?.action === "edit"} onClick={closeEdit}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy?.action === "edit"}
              onClick={() => {
                void edit();
              }}
            >
              Edit message
            </Button>
          </>
        }
      >
        {editTarget ? (
          <div className="rounded-lg border border-border bg-surface-2 p-3">
            <p className="truncate font-medium text-foreground" dir="auto">
              {editTarget.subject.trim() || "(no subject)"}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {formatDateTime(new Date(editTarget.sendAtUtc), {
                timeZone,
                hourCycle,
                locale,
              })}
            </p>
          </div>
        ) : null}
        {editError ? (
          <p role="alert" className="mt-2 text-sm text-danger">
            {editError}
          </p>
        ) : null}
      </Dialog>

      <Dialog
        open={rescheduleTarget !== null}
        onOpenChange={(open) => {
          if (!open) closeReschedule();
        }}
        title="Reschedule send"
        description="Choose a new delivery time. Times use the selected time zone."
        dismissible={busy?.action !== "reschedule"}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={busy?.action === "reschedule"}
              onClick={closeReschedule}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy?.action === "reschedule"}
              onClick={() => {
                void reschedule();
              }}
            >
              Reschedule
            </Button>
          </>
        }
      >
        {rescheduleValue ? (
          <>
            <DateTimePicker
              value={rescheduleValue}
              onChange={(next) => {
                setRescheduleValue(next);
                setRescheduleError(null);
              }}
              hour12={hourCycle === 12}
              minuteStep={5}
              minDate={rescheduleMinDate}
              maxDate={rescheduleMaxDate}
              now={rescheduleNow}
            />
            <p aria-live="polite" className="mt-4 text-sm text-muted-foreground">
              New time <span className="font-medium text-foreground">{rescheduleSummary}</span> (
              {rescheduleValue.timeZone})
            </p>
          </>
        ) : null}
        {rescheduleError ? (
          <p role="alert" className="mt-2 text-sm text-danger">
            {rescheduleError}
          </p>
        ) : null}
      </Dialog>
    </>
  );
}
