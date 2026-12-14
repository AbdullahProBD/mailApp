"use client";

import Link from "next/link";
import { useCallback, useId, useRef, useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DateTimePicker } from "@/components/ui/datetime-picker";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Radio } from "@/components/ui/radio";
import { Select } from "@/components/ui/select";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { ComposeEditor, type ComposeEditorHandle } from "@/features/compose/compose-editor";
import { BatchListSkeleton } from "@/components/skeletons";
import { formatDateTime } from "@/lib/datetime/format";
import { dateKeyInZone, type DateTimeValue } from "@/lib/datetime/timezone";
import {
  batchIntervalOptions,
  batchTimelineSummary,
  batchWallClockParts,
  formatBatchIntervalLabel,
  initialBatchShiftValue,
  moveBatchMessage,
} from "@/lib/mail/batch-ui";
import {
  BATCH_STATE_LABELS,
  BATCH_STATE_TONES,
  batchProgressPercent,
  batchSpacingLabel,
  isActiveScheduleBatchState,
  type BatchMessageContent,
  type BatchProgressItem,
  type BatchRemainderMessage,
  type ScheduleBatchState,
} from "@/lib/mail/batches";
import {
  MAX_DRAFT_BODY_CHARS,
  MAX_DRAFT_SUBJECT_CHARS,
  hasHeaderControlChars,
  plainTextToHtml,
} from "@/lib/mail/compose";
import { MAX_SCHEDULE_AHEAD_MS, scheduleBoundsError } from "@/lib/mail/schedule";

interface BatchListProps {
  initialItems: BatchProgressItem[];
  timeZone: string;
  hourCycle: 12 | 24;
  locale: string;
}

interface ListPayload {
  ok?: boolean;
  items?: BatchProgressItem[];
}

interface ActionPayload {
  ok?: boolean;
  error?: string;
  state?: ScheduleBatchState;
  cancelledCount?: number;
  remainingCount?: number;
}

interface RemainderPayload extends ActionPayload {
  intervalSeconds?: number;
  nextSendAtUtc?: string | null;
  lastSendAtUtc?: string | null;
  removedCount?: number;
}

interface MessagesPayload extends ActionPayload {
  totalCount?: number;
  intervalSeconds?: number;
  messages?: BatchRemainderMessage[];
}

interface MessageContentPayload extends ActionPayload {
  totalCount?: number;
  message?: BatchMessageContent;
  version?: number;
  remainingCount?: number;
}

type BatchAction = "pause" | "resume" | "cancel";
type RemainderAction = "spacing" | "shift" | "send-next";
type MessageAction = "reorder" | "remove";
type BusyAction = { id: string; action: BatchAction } | null;

const FINISHED_LIMIT = 5;

const ACTION_ERRORS: Record<string, string> = {
  "not-found": "That batch no longer exists. The list has been refreshed.",
  conflict: "That batch already changed state. The list has been refreshed.",
  unauthorized: "Your session expired. Reload the page and try again.",
  invalid: "That action is no longer available for this batch.",
};

const REMAINDER_INVALID: Record<RemainderAction, string> = {
  spacing: "Choose a spacing between 5 seconds and 1 hour.",
  shift: "Choose a time at least a minute from now, within the next year.",
  "send-next": "That action is no longer available for this batch.",
};

const MESSAGE_INVALID: Record<MessageAction, string> = {
  reorder: "The waiting messages changed. Reopen this dialog and try again.",
  remove: "That message is no longer waiting to send.",
};

async function requestRemainder(
  id: string,
  action: RemainderAction,
  body?: unknown,
): Promise<{ status: number; payload: RemainderPayload | null }> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`/api/mail/batches/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    cache: "no-store",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = (await response.json().catch(() => null)) as RemainderPayload | null;
  return { status: response.status, payload };
}

async function fetchBatchMessages(
  id: string,
): Promise<{ status: number; payload: MessagesPayload | null }> {
  const response = await fetch(`/api/mail/batches/${encodeURIComponent(id)}/messages`, {
    method: "GET",
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  const payload = (await response.json().catch(() => null)) as MessagesPayload | null;
  return { status: response.status, payload };
}

async function fetchBatchMessageContent(
  id: string,
  messageId: string,
): Promise<{ status: number; payload: MessageContentPayload | null }> {
  const response = await fetch(
    `/api/mail/batches/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`,
    {
      method: "GET",
      cache: "no-store",
      headers: { accept: "application/json" },
    },
  );
  const payload = (await response.json().catch(() => null)) as MessageContentPayload | null;
  return { status: response.status, payload };
}

async function saveBatchMessageContent(
  id: string,
  messageId: string,
  body: { subject: string; bodyHtml: string; bodyText: string; version: number },
): Promise<{ status: number; payload: MessageContentPayload | null }> {
  const response = await fetch(
    `/api/mail/batches/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`,
    {
      method: "PATCH",
      cache: "no-store",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const payload = (await response.json().catch(() => null)) as MessageContentPayload | null;
  return { status: response.status, payload };
}

async function requestMessageAction(
  id: string,
  action: MessageAction,
  body: unknown,
): Promise<{ status: number; payload: RemainderPayload | null }> {
  const response = await fetch(`/api/mail/batches/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    cache: "no-store",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => null)) as RemainderPayload | null;
  return { status: response.status, payload };
}

async function fetchBatches(): Promise<BatchProgressItem[]> {
  const response = await fetch("/api/mail/batches", {
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  const payload = (await response.json().catch(() => null)) as ListPayload | null;
  if (!response.ok || !payload?.ok) throw new Error("request-failed");
  return payload.items ?? [];
}

async function requestAction(
  id: string,
  action: BatchAction,
): Promise<{ status: number; payload: ActionPayload | null }> {
  const response = await fetch(`/api/mail/batches/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  const payload = (await response.json().catch(() => null)) as ActionPayload | null;
  return { status: response.status, payload };
}

function stateDescription(batch: BatchProgressItem): string | null {
  if (batch.state === "paused") {
    if (batch.pauseReason === "repeated-failures") {
      return "Paused automatically after three failed sends in a row. Fix the problem, then resume.";
    }
    if (batch.pauseReason === "provider-rate-limit") {
      return "Paused automatically after the provider rate-limited this batch. Wait, then resume.";
    }
    if (batch.pauseReason === "account-needs-reauth") {
      return "Paused because the sending account needs to be reconnected in Settings.";
    }
    return "Remaining messages wait until you resume.";
  }
  if (batch.state === "cancelled")
    return "Remaining messages were cancelled and their drafts removed.";
  if (batch.state === "completed") return "Every message in this batch has finished.";
  if (batch.state === "running") return "The dispatcher is working through this batch.";
  return null;
}

function messageRecipientLabel(message: BatchRemainderMessage): string {
  if (!message.recipient) return "Recipient unavailable";
  return message.recipient.name
    ? `${message.recipient.name} <${message.recipient.address}>`
    : message.recipient.address;
}

function messageSubjectLabel(message: BatchRemainderMessage): string {
  return message.subject.trim() === "" ? "(no subject)" : message.subject;
}

/**
 * Batch progress and management actions.
 *
 * The server renders the aggregate list. This component owns pause/resume/cancel,
 * the destructive confirmation, the reorder/remove editor and the
 * refresh-after-action path. The aggregate contract carries no content; the
 * per-message editor fetches only the waiting recipient and subject on demand.
 */
export function BatchList({ initialItems, timeZone, hourCycle, locale }: BatchListProps) {
  const { toast } = useToast();
  const [items, setItems] = useState(initialItems);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [cancelTarget, setCancelTarget] = useState<BatchProgressItem | null>(null);
  const [showAllFinished, setShowAllFinished] = useState(false);
  const [editTarget, setEditTarget] = useState<BatchProgressItem | null>(null);
  const [editNow, setEditNow] = useState(() => new Date());
  const [spacingSeconds, setSpacingSeconds] = useState(20);
  const [shiftValue, setShiftValue] = useState<DateTimeValue | null>(null);
  const [remainderBusy, setRemainderBusy] = useState<RemainderAction | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [messages, setMessages] = useState<BatchRemainderMessage[]>([]);
  const [messageOrder, setMessageOrder] = useState<string[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [messageBusy, setMessageBusy] = useState<MessageAction | null>(null);
  const [removeTarget, setRemoveTarget] = useState<BatchRemainderMessage | null>(null);
  const [removeGap, setRemoveGap] = useState<"close" | "keep">("close");
  const [contentTarget, setContentTarget] = useState<BatchRemainderMessage | null>(null);
  const [content, setContent] = useState<BatchMessageContent | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [contentSubject, setContentSubject] = useState("");
  const [contentHtml, setContentHtml] = useState("");
  const [contentText, setContentText] = useState("");
  const [contentPlainMode, setContentPlainMode] = useState(false);
  const [contentVersion, setContentVersion] = useState(1);
  const [contentBusy, setContentBusy] = useState(false);
  const messageRequest = useRef(0);
  const contentRequest = useRef(0);
  const editorRef = useRef<ComposeEditorHandle>(null);
  const spacingId = useId();
  const subjectId = useId();
  const dialogBusy = remainderBusy !== null || messageBusy !== null || contentBusy;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await fetchBatches());
    } catch {
      setError("Could not load batches. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  function closeCancel(): void {
    if (busy?.action === "cancel") return;
    setCancelTarget(null);
  }

  function clearMessageState(): void {
    contentRequest.current += 1;
    setMessages([]);
    setMessageOrder([]);
    setMessagesError(null);
    setRemoveTarget(null);
    setContentTarget(null);
    setContent(null);
    setContentLoading(false);
    setContentError(null);
    setContentBusy(false);
  }

  function openEdit(batch: BatchProgressItem): void {
    const now = new Date();
    setEditNow(now);
    setSpacingSeconds(batch.intervalSeconds);
    setShiftValue(initialBatchShiftValue(batch.nextSendAtUtc, timeZone, now));
    setEditError(null);
    setEditTarget(batch);
    clearMessageState();
    void loadMessages(batch.id);
  }

  function closeEdit(): void {
    if (dialogBusy) return;
    messageRequest.current += 1;
    setEditTarget(null);
    setEditError(null);
    clearMessageState();
  }

  async function loadMessages(batchId: string): Promise<void> {
    const requestId = ++messageRequest.current;
    setMessagesLoading(true);
    setMessagesError(null);
    try {
      const { status, payload } = await fetchBatchMessages(batchId);
      if (requestId !== messageRequest.current) return;
      if (status === 401) {
        setMessagesError("Your session expired. Reload the page and try again.");
        return;
      }
      if (status === 404 || status === 409) {
        setEditTarget(null);
        clearMessageState();
        toast({
          tone: "danger",
          title: "That batch changed state",
          description:
            ACTION_ERRORS[payload?.error ?? "conflict"] ?? "The list has been refreshed.",
        });
        await load();
        return;
      }
      if (status !== 200 || !payload?.ok || !Array.isArray(payload.messages)) {
        setMessagesError("Could not load the waiting messages. Try again.");
        return;
      }
      setMessages(payload.messages);
      setMessageOrder(payload.messages.map((message) => message.id));
      setRemoveTarget(null);
    } catch {
      if (requestId === messageRequest.current) {
        setMessagesError("Could not reach the server. Check your connection and try again.");
      }
    } finally {
      if (requestId === messageRequest.current) setMessagesLoading(false);
    }
  }

  async function runRemainder(action: RemainderAction): Promise<void> {
    const target = editTarget;
    if (!target || dialogBusy) return;
    setEditError(null);

    let body: unknown;
    let zone = timeZone;
    if (action === "spacing") {
      if (!Number.isInteger(spacingSeconds) || spacingSeconds < 5 || spacingSeconds > 3600) {
        setEditError(REMAINDER_INVALID.spacing);
        return;
      }
      body = { intervalSeconds: spacingSeconds };
    } else if (action === "shift") {
      if (!shiftValue) {
        setEditError(REMAINDER_INVALID.shift);
        return;
      }
      const bounds = scheduleBoundsError(shiftValue.instant, new Date());
      if (bounds !== null) {
        setEditError(REMAINDER_INVALID.shift);
        return;
      }
      zone = shiftValue.timeZone;
      body = {
        timeZone: shiftValue.timeZone,
        ...batchWallClockParts(shiftValue.instant, shiftValue.timeZone),
      };
    }

    setRemainderBusy(action);
    try {
      const { status, payload } = await requestRemainder(target.id, action, body);
      if (status === 200 && payload?.ok) {
        const nextAt = payload.nextSendAtUtc ? new Date(payload.nextSendAtUtc) : null;
        const nextLabel = nextAt
          ? formatDateTime(nextAt, { timeZone: zone, hourCycle, locale })
          : null;
        setEditTarget(null);
        if (action === "spacing") {
          toast({
            tone: "success",
            title: "Spacing updated",
            description:
              `Remaining messages now go out at ${formatBatchIntervalLabel(
                payload.intervalSeconds ?? spacingSeconds,
              )} apart.` + (target.state === "paused" ? " Resume the batch to continue." : ""),
          });
        } else if (action === "shift") {
          toast({
            tone: "success",
            title: "Remaining messages moved",
            description:
              nextLabel === null
                ? "The new time has been saved."
                : `Next message ${nextLabel}.` +
                  (target.state === "paused" ? " Resume the batch to continue." : ""),
          });
        } else {
          toast({
            tone: "success",
            title: "Next message queued",
            description:
              target.state === "paused"
                ? "Resume the batch so the dispatcher can claim it."
                : "The dispatcher will send it on its next tick. The rest stay at least one spacing behind.",
          });
        }
        await load();
        return;
      }

      if (status === 404 || status === 409) {
        setEditTarget(null);
        toast({
          tone: "danger",
          title:
            payload?.error === "not-found"
              ? "That batch no longer exists"
              : "That batch already changed state",
          description: ACTION_ERRORS[payload?.error ?? ""] ?? "The list has been refreshed.",
        });
        await load();
        return;
      }

      if (status === 401) {
        setEditError("Your session expired. Reload the page and try again.");
        return;
      }
      if (status === 429) {
        setEditError("Too many batch changes in a row. Wait a minute and try again.");
        return;
      }
      if (status === 503) {
        setEditError("Batch changes are temporarily unavailable. Try again shortly.");
        return;
      }

      setEditError(
        status === 422
          ? REMAINDER_INVALID[action]
          : "Could not update the remaining messages. Check your connection and try again.",
      );
    } catch {
      setEditError("Could not reach the server. Check your connection and try again.");
    } finally {
      setRemainderBusy(null);
    }
  }

  async function runReorder(): Promise<void> {
    const target = editTarget;
    if (!target || dialogBusy || messageOrder.length === 0) return;
    const dirty = messageOrder.some((id, index) => messages[index]?.id !== id);
    if (!dirty) return;

    setEditError(null);
    setMessageBusy("reorder");
    try {
      const { status, payload } = await requestMessageAction(target.id, "reorder", {
        messageIds: messageOrder,
      });
      if (status === 200 && payload?.ok) {
        toast({
          tone: "success",
          title: "Order updated",
          description:
            "The first waiting message keeps its time. The rest follow in the new order at the current spacing.",
        });
        await load();
        await loadMessages(target.id);
        return;
      }

      if (status === 404 || status === 409) {
        setEditTarget(null);
        clearMessageState();
        toast({
          tone: "danger",
          title: "The waiting messages changed",
          description: "Reopen this batch to reorder the current remainder.",
        });
        await load();
        return;
      }
      if (status === 401) {
        setEditError("Your session expired. Reload the page and try again.");
        return;
      }
      if (status === 429) {
        setEditError("Too many batch changes in a row. Wait a minute and try again.");
        return;
      }
      if (status === 503) {
        setEditError("Batch changes are temporarily unavailable. Try again shortly.");
        return;
      }

      setEditError(
        status === 422
          ? MESSAGE_INVALID.reorder
          : "Could not update the order. Check your connection and try again.",
      );
    } catch {
      setEditError("Could not reach the server. Check your connection and try again.");
    } finally {
      setMessageBusy(null);
    }
  }

  async function runRemove(): Promise<void> {
    const batch = editTarget;
    const target = removeTarget;
    if (!batch || !target || dialogBusy) return;

    setEditError(null);
    setMessageBusy("remove");
    try {
      const { status, payload } = await requestMessageAction(batch.id, "remove", {
        messageId: target.id,
        gap: removeGap,
      });
      if (status === 200 && payload?.ok) {
        setRemoveTarget(null);
        toast({
          tone: "success",
          title: "Message removed",
          description:
            (payload.remainingCount ?? 0) === 0
              ? "Its private draft was deleted. This batch has no messages left."
              : removeGap === "close"
                ? "Its private draft was deleted and the remaining messages were re-timed to close the gap."
                : "Its private draft was deleted. The remaining messages kept their times.",
        });
        await load();
        if ((payload.remainingCount ?? 0) === 0) {
          setEditTarget(null);
          clearMessageState();
        } else {
          await loadMessages(batch.id);
        }
        return;
      }

      if (status === 404 || status === 409) {
        setEditTarget(null);
        clearMessageState();
        toast({
          tone: "danger",
          title: "That message is no longer waiting",
          description: "The batch changed state. The list has been refreshed.",
        });
        await load();
        return;
      }
      if (status === 401) {
        setEditError("Your session expired. Reload the page and try again.");
        return;
      }
      if (status === 429) {
        setEditError("Too many batch changes in a row. Wait a minute and try again.");
        return;
      }
      if (status === 503) {
        setEditError("Batch changes are temporarily unavailable. Try again shortly.");
        return;
      }

      setEditError(
        status === 422
          ? MESSAGE_INVALID.remove
          : "Could not remove that message. Check your connection and try again.",
      );
    } catch {
      setEditError("Could not reach the server. Check your connection and try again.");
    } finally {
      setMessageBusy(null);
    }
  }

  function closeContentEditor(): void {
    if (contentBusy) return;
    contentRequest.current += 1;
    setContentTarget(null);
    setContent(null);
    setContentError(null);
  }

  async function openContentEditor(message: BatchRemainderMessage): Promise<void> {
    const batch = editTarget;
    if (!batch || dialogBusy) return;
    const requestId = ++contentRequest.current;
    setContentTarget(message);
    setContent(null);
    setContentLoading(true);
    setContentError(null);
    setContentSubject("");
    setContentHtml("");
    setContentText("");
    setContentPlainMode(false);

    try {
      const { status, payload } = await fetchBatchMessageContent(batch.id, message.id);
      if (requestId !== contentRequest.current) return;
      if (status === 200 && payload?.ok && payload.message) {
        setContent(payload.message);
        setContentSubject(payload.message.subject);
        setContentHtml(payload.message.bodyHtml);
        setContentText(payload.message.bodyText);
        setContentPlainMode(
          payload.message.bodyHtml.trim() === "" && payload.message.bodyText !== "",
        );
        setContentVersion(payload.message.version);
        return;
      }
      if (status === 404 || status === 409) {
        setContentTarget(null);
        toast({
          tone: "danger",
          title: "That message is no longer editable",
          description: "It may have been claimed or removed. The list has been refreshed.",
        });
        await loadMessages(batch.id);
        return;
      }
      if (status === 401) {
        setContentError("Your session expired. Reload the page and try again.");
        return;
      }
      if (status === 429) {
        setContentError("Too many batch changes in a row. Wait a minute and try again.");
        return;
      }
      if (status === 503) {
        setContentError("Batch changes are temporarily unavailable. Try again shortly.");
        return;
      }
      setContentError("Could not load that message. Try again.");
    } catch {
      if (requestId === contentRequest.current) {
        setContentError("Could not reach the server. Check your connection and try again.");
      }
    } finally {
      if (requestId === contentRequest.current) setContentLoading(false);
    }
  }

  async function saveContentEditor(): Promise<void> {
    const batch = editTarget;
    const target = contentTarget;
    const loaded = content;
    if (!batch || !target || !loaded || contentBusy) return;

    const subject = contentSubject.trim();
    if (subject.length > MAX_DRAFT_SUBJECT_CHARS || hasHeaderControlChars(subject)) {
      setContentError(
        "Enter a subject without header control characters and within the subject limit.",
      );
      return;
    }
    if (contentHtml.length > MAX_DRAFT_BODY_CHARS || contentText.length > MAX_DRAFT_BODY_CHARS) {
      setContentError("The message body is too long. Shorten it and try again.");
      return;
    }

    setContentBusy(true);
    setContentError(null);
    try {
      const { status, payload } = await saveBatchMessageContent(batch.id, target.id, {
        subject,
        bodyHtml: contentHtml,
        bodyText: contentText,
        version: contentVersion,
      });
      if (status === 200 && payload?.ok && typeof payload.version === "number") {
        toast({
          tone: "success",
          title: "Message updated",
          description: "The waiting message content was saved.",
        });
        setContentTarget(null);
        setContent(null);
        setContentError(null);
        await loadMessages(batch.id);
        return;
      }
      if (status === 404 || status === 409) {
        setContentError(
          "This message changed or was claimed by the dispatcher. Reload it before editing again.",
        );
        return;
      }
      if (status === 401) {
        setContentError("Your session expired. Reload the page and try again.");
        return;
      }
      if (status === 429) {
        setContentError("Too many batch changes in a row. Wait a minute and try again.");
        return;
      }
      if (status === 503) {
        setContentError("Batch changes are temporarily unavailable. Try again shortly.");
        return;
      }
      setContentError("Could not save the message. Check the content and try again.");
    } catch {
      setContentError("Could not reach the server. Check your connection and try again.");
    } finally {
      setContentBusy(false);
    }
  }

  async function runAction(batch: BatchProgressItem, action: BatchAction): Promise<void> {
    if (busy) return;
    setBusy({ id: batch.id, action });
    try {
      const { status, payload } = await requestAction(batch.id, action);
      if (status === 200 && payload?.ok) {
        setCancelTarget(null);
        if (action === "pause") {
          toast({
            tone: "success",
            title: "Batch paused",
            description: "Remaining messages will not be claimed until you resume.",
          });
        } else if (action === "resume") {
          toast({
            tone: "success",
            title: "Batch resumed",
            description: "Remaining messages keep their times and will not be sent in a burst.",
          });
        } else {
          const cancelled = payload.cancelledCount ?? 0;
          toast({
            tone: "success",
            title: "Batch cancelled",
            description:
              cancelled === 1
                ? "1 remaining message was cancelled and its draft removed."
                : `${String(cancelled)} remaining messages were cancelled and their drafts removed.`,
          });
        }
        await load();
        return;
      }

      if (status === 404 || status === 409) {
        setCancelTarget(null);
        toast({
          tone: "danger",
          title:
            payload?.error === "not-found"
              ? "That batch no longer exists"
              : "That batch already changed state",
          description: ACTION_ERRORS[payload?.error ?? ""] ?? "The list has been refreshed.",
        });
        await load();
        return;
      }

      if (status === 429) {
        toast({
          tone: "danger",
          title: "Too many batch changes",
          description: "Wait a minute, then try again.",
        });
        return;
      }

      if (status === 503) {
        toast({
          tone: "danger",
          title: "Batch changes are temporarily unavailable",
          description: "Try again shortly.",
        });
        return;
      }

      toast({
        tone: "danger",
        title: "Could not update that batch",
        description: ACTION_ERRORS[payload?.error ?? ""] ?? "Check your connection and try again.",
      });
    } catch {
      toast({
        tone: "danger",
        title: "Could not update that batch",
        description: "Check your connection and try again.",
      });
    } finally {
      setBusy(null);
    }
  }

  if (loading) return <BatchListSkeleton />;

  if (error) {
    return (
      <ErrorState
        title="Batches unavailable"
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
        icon={<Icon name="list" size={28} />}
        title="No batches yet"
        description="Create a drip batch from the composer with Send as batch. Progress and controls appear here."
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

  const activeBatches = items.filter((batch) => isActiveScheduleBatchState(batch.state));
  const finishedBatches = items.filter((batch) => !isActiveScheduleBatchState(batch.state));
  const visibleFinished = showAllFinished
    ? finishedBatches
    : finishedBatches.slice(0, FINISHED_LIMIT);

  function renderBatch(batch: BatchProgressItem) {
    const state = batch.state;
    const label = BATCH_STATE_LABELS[state];
    const readOnly = !isActiveScheduleBatchState(state);
    const busyHere = busy?.id === batch.id ? busy.action : null;
    const summary = batchTimelineSummary({
      total: batch.totalCount,
      startAt: new Date(batch.startAtUtc),
      intervalSeconds: batch.intervalSeconds,
      timeZone,
      hourCycle,
      locale,
    });
    const nextAt = batch.nextSendAtUtc ? new Date(batch.nextSendAtUtc) : null;
    const nextSummary =
      nextAt && batch.remainingCount > 0
        ? batchTimelineSummary({
            total: batch.remainingCount,
            startAt: nextAt,
            intervalSeconds: batch.intervalSeconds,
            timeZone,
            hourCycle,
            locale,
          })
        : null;
    const description = stateDescription(batch);
    const progressLabel = `${String(batch.sentCount)} of ${String(batch.totalCount)} messages sent`;

    return (
      <li key={batch.id} className="rounded-xl border border-border bg-surface p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: batch.accountColor ?? "var(--accent)" }}
                />
                <span className="max-w-48 truncate" dir="auto">
                  {batch.accountName}
                </span>
              </span>
              <Badge tone={BATCH_STATE_TONES[state]} size="sm" dot>
                {label}
              </Badge>
            </div>
            <p className="mt-1 text-sm font-semibold text-foreground">
              {batch.totalCount === 1 ? "1 message" : `${String(batch.totalCount)} messages`}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Start{" "}
              <span data-batch-time>
                {formatDateTime(new Date(batch.startAtUtc), { timeZone, hourCycle, locale })}
              </span>{" "}
              · Spacing {batchSpacingLabel(batch.intervalSeconds)}
            </p>
            {nextSummary ? (
              <p className="mt-0.5 text-xs text-muted-foreground" data-batch-next>
                Next message{" "}
                <span className="font-medium text-foreground">
                  {formatDateTime(nextSummary.firstAt, { timeZone, hourCycle, locale })}
                </span>{" "}
                · {batch.remainingCount} remaining · {nextSummary.rate}
              </p>
            ) : !readOnly ? (
              <p className="mt-0.5 text-xs text-muted-foreground" data-batch-next>
                No messages are waiting to send.
              </p>
            ) : (
              <p className="mt-0.5 text-xs text-muted-foreground" data-batch-summary>
                {summary.summary}
              </p>
            )}
          </div>

          {!readOnly ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy !== null || batch.nextSendAtUtc === null}
                aria-label={`Edit the remaining messages for ${batch.accountName}`}
                onClick={() => {
                  openEdit(batch);
                }}
              >
                Edit remaining
              </Button>
              {state === "paused" ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busyHere === "resume"}
                  disabled={busy !== null}
                  aria-label={`Resume batch for ${batch.accountName}`}
                  onClick={() => {
                    void runAction(batch, "resume");
                  }}
                >
                  Resume
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busyHere === "pause"}
                  disabled={busy !== null}
                  aria-label={`Pause batch for ${batch.accountName}`}
                  onClick={() => {
                    void runAction(batch, "pause");
                  }}
                >
                  Pause
                </Button>
              )}
              <Button
                size="sm"
                variant="danger"
                loading={busyHere === "cancel"}
                disabled={busy !== null || batch.remainingCount === 0}
                aria-label={`Cancel remaining messages for ${batch.accountName}`}
                onClick={() => {
                  setCancelTarget(batch);
                }}
              >
                Cancel remaining
              </Button>
            </div>
          ) : null}
        </div>

        <div className="mt-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted-foreground">
            <span data-batch-progress>{progressLabel}</span>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {batch.sentCount > 0 ? <span>{batch.sentCount} sent</span> : null}
              {batch.failedCount > 0 ? (
                <span className="text-danger">{batch.failedCount} failed</span>
              ) : null}
              {batch.cancelledCount > 0 ? <span>{batch.cancelledCount} cancelled</span> : null}
              <span>{batch.remainingCount} remaining</span>
            </span>
          </div>
          <Progress
            value={batchProgressPercent(batch.sentCount, batch.totalCount)}
            tone={state === "cancelled" ? "neutral" : state === "completed" ? "success" : "accent"}
            label={progressLabel}
            className="mt-2"
          />
          {description ? <p className="mt-2 text-xs text-muted-foreground">{description}</p> : null}
        </div>
      </li>
    );
  }

  const spacingOptions = batchIntervalOptions(editTarget?.intervalSeconds).map((seconds) => ({
    value: String(seconds),
    label: formatBatchIntervalLabel(seconds),
  }));
  const shiftZone = shiftValue?.timeZone ?? timeZone;
  const shiftMinDate = dateKeyInZone(editNow, shiftZone);
  const shiftMaxDate = dateKeyInZone(
    new Date(editNow.getTime() + MAX_SCHEDULE_AHEAD_MS),
    shiftZone,
  );
  const shiftSummary = shiftValue
    ? formatDateTime(shiftValue.instant, {
        timeZone: shiftValue.timeZone,
        hourCycle,
        locale,
      })
    : "";
  const editNextAt = editTarget?.nextSendAtUtc ? new Date(editTarget.nextSendAtUtc) : null;
  const editNextLabel = editNextAt
    ? formatDateTime(editNextAt, { timeZone, hourCycle, locale })
    : "not scheduled";
  const messageById = new Map(messages.map((message) => [message.id, message]));
  const orderedMessages = messageOrder
    .map((id) => messageById.get(id))
    .filter((message): message is BatchRemainderMessage => message !== undefined);
  const orderDirty =
    orderedMessages.length > 0 && messageOrder.some((id, index) => messages[index]?.id !== id);
  const setupLocked = dialogBusy || contentTarget !== null || removeTarget !== null;

  return (
    <>
      <div aria-busy={busy ? true : undefined} className="flex flex-col gap-6">
        {activeBatches.length > 0 ? (
          <section aria-labelledby="active-batches-heading">
            <h2
              id="active-batches-heading"
              className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
            >
              Active
            </h2>
            <ul aria-label="Active batches" className="flex flex-col gap-3">
              {activeBatches.map(renderBatch)}
            </ul>
          </section>
        ) : null}

        {finishedBatches.length > 0 ? (
          <section aria-labelledby="finished-batches-heading">
            <div className="mb-2 flex items-center justify-between gap-3">
              <h2
                id="finished-batches-heading"
                className="text-xs font-semibold uppercase tracking-wide text-muted-foreground"
              >
                Recent finished
              </h2>
              {finishedBatches.length > FINISHED_LIMIT ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={showAllFinished}
                  onClick={() => {
                    setShowAllFinished((current) => !current);
                  }}
                >
                  {showAllFinished
                    ? "Show recent only"
                    : `Show all ${String(finishedBatches.length)}`}
                </Button>
              ) : null}
            </div>
            <ul aria-label="Finished batches" className="flex flex-col gap-3">
              {visibleFinished.map(renderBatch)}
            </ul>
          </section>
        ) : null}
      </div>

      <Dialog
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!open) closeEdit();
        }}
        title="Edit remaining messages"
        description="Only messages the dispatcher has not claimed yet change. Sent, failed and in-flight messages stay as they are."
        dismissible={!dialogBusy}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        footer={
          <Button variant="secondary" disabled={dialogBusy} onClick={closeEdit}>
            Done
          </Button>
        }
      >
        {editTarget ? (
          <div className="space-y-6">
            <div className="rounded-lg border border-border bg-surface-2 px-3 py-3">
              <p className="text-sm font-medium text-foreground">
                {editTarget.remainingCount === 1
                  ? "1 message remains"
                  : `${String(editTarget.remainingCount)} messages remain`}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Next message {editNextLabel} · Spacing{" "}
                {batchSpacingLabel(editTarget.intervalSeconds)}
              </p>
            </div>

            <section aria-labelledby="batch-messages-heading">
              <h3 id="batch-messages-heading" className="text-sm font-semibold text-foreground">
                Waiting messages
              </h3>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Reorder, edit or remove only messages the dispatcher has not claimed. Saving a new
                order recomputes the times from the first waiting message at the current spacing.
              </p>

              {messagesLoading ? (
                <p role="status" className="mt-3 text-sm text-muted-foreground">
                  Loading messages…
                </p>
              ) : messagesError ? (
                <div
                  role="alert"
                  className="mt-3 rounded-lg border border-danger/40 bg-surface-2 p-3"
                >
                  <p className="text-sm text-danger">{messagesError}</p>
                  <Button
                    className="mt-2"
                    size="sm"
                    variant="secondary"
                    disabled={dialogBusy}
                    onClick={() => {
                      void loadMessages(editTarget.id);
                    }}
                  >
                    Try again
                  </Button>
                </div>
              ) : orderedMessages.length === 0 ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  No messages are waiting to send.
                </p>
              ) : (
                <>
                  <ol aria-label="Waiting batch messages" className="mt-3 flex flex-col gap-2">
                    {orderedMessages.map((message, index) => {
                      const recipient = messageRecipientLabel(message);
                      const subject = messageSubjectLabel(message);
                      const at = formatDateTime(new Date(message.sendAtUtc), {
                        timeZone,
                        hourCycle,
                        locale,
                      });
                      return (
                        <li
                          key={message.id}
                          className="rounded-lg border border-border bg-surface-2 p-3"
                        >
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                            <div className="min-w-0">
                              <p className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                                Message {index + 1} of {orderedMessages.length} waiting
                              </p>
                              <p
                                className="mt-0.5 truncate text-sm font-medium text-foreground"
                                dir="auto"
                              >
                                {recipient}
                              </p>
                              <p className="truncate text-xs text-muted-foreground" dir="auto">
                                {subject}
                              </p>
                              <p className="mt-0.5 text-xs text-muted-foreground">{at}</p>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={setupLocked || index === 0}
                                aria-label={`Move ${recipient} earlier`}
                                onClick={() => {
                                  setMessageOrder((current) =>
                                    moveBatchMessage(current, index, -1),
                                  );
                                  setEditError(null);
                                }}
                              >
                                Earlier
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={setupLocked || index === orderedMessages.length - 1}
                                aria-label={`Move ${recipient} later`}
                                onClick={() => {
                                  setMessageOrder((current) => moveBatchMessage(current, index, 1));
                                  setEditError(null);
                                }}
                              >
                                Later
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={setupLocked || orderDirty}
                                aria-label={`Edit content for ${recipient}`}
                                onClick={() => {
                                  void openContentEditor(message);
                                }}
                              >
                                Edit content
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={setupLocked || orderDirty}
                                aria-label={`Remove ${recipient}`}
                                onClick={() => {
                                  setRemoveTarget(message);
                                  setRemoveGap("close");
                                  setEditError(null);
                                }}
                              >
                                Remove
                              </Button>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ol>

                  {orderDirty ? (
                    <div className="mt-3 flex flex-wrap justify-end gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={setupLocked}
                        onClick={() => {
                          setMessageOrder(messages.map((message) => message.id));
                        }}
                      >
                        Reset order
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={messageBusy === "reorder"}
                        disabled={setupLocked}
                        onClick={() => {
                          void runReorder();
                        }}
                      >
                        Save order
                      </Button>
                    </div>
                  ) : null}
                </>
              )}

              {contentTarget ? (
                <div className="mt-4 rounded-lg border border-border bg-surface-2 p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground">Edit message content</p>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground" dir="auto">
                        {messageRecipientLabel(contentTarget)}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Recipient, account and send time stay fixed. Only this message changes.
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={contentBusy}
                      onClick={closeContentEditor}
                    >
                      Back
                    </Button>
                  </div>

                  {contentLoading ? (
                    <p role="status" className="mt-3 text-sm text-muted-foreground">
                      Loading message…
                    </p>
                  ) : content ? (
                    <div className="mt-3">
                      <label htmlFor={subjectId} className="text-xs font-medium text-foreground">
                        Subject
                      </label>
                      <Input
                        id={subjectId}
                        className="mt-1"
                        value={contentSubject}
                        maxLength={MAX_DRAFT_SUBJECT_CHARS}
                        disabled={contentBusy}
                        onChange={(event) => {
                          setContentSubject(event.target.value);
                          setContentError(null);
                        }}
                      />
                      <div className="mt-3 flex items-center justify-between gap-3">
                        <p className="text-xs font-medium text-foreground">Body</p>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={contentBusy}
                          aria-pressed={contentPlainMode}
                          onClick={() => {
                            if (!contentPlainMode) {
                              const text = editorRef.current?.getText() ?? contentText;
                              setContentText(text);
                              setContentPlainMode(true);
                              return;
                            }
                            const html = plainTextToHtml(contentText);
                            setContentHtml(html);
                            editorRef.current?.setHtml(html);
                            setContentPlainMode(false);
                          }}
                        >
                          {contentPlainMode ? "Rich text" : "Plain text"}
                        </Button>
                      </div>
                      <div className="mt-1 h-64 overflow-hidden rounded-md border border-border bg-surface">
                        <ComposeEditor
                          key={content.id}
                          ref={editorRef}
                          initialHtml={contentHtml}
                          plainMode={contentPlainMode}
                          plainText={contentText}
                          onPlainTextChange={(text) => {
                            setContentText(text);
                            setContentHtml(plainTextToHtml(text));
                          }}
                          onChange={(html, text) => {
                            setContentHtml(html);
                            setContentText(text);
                          }}
                          className="h-full"
                        />
                      </div>
                    </div>
                  ) : null}

                  {contentError ? (
                    <p role="alert" className="mt-3 text-sm text-danger">
                      {contentError}
                    </p>
                  ) : null}

                  <div className="mt-3 flex flex-wrap justify-end gap-2">
                    {!content && !contentLoading ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={contentBusy}
                        onClick={() => {
                          void openContentEditor(contentTarget);
                        }}
                      >
                        Try again
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={contentBusy}
                      onClick={closeContentEditor}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={contentBusy}
                      disabled={contentBusy || content === null}
                      onClick={() => {
                        void saveContentEditor();
                      }}
                    >
                      Save message
                    </Button>
                  </div>
                </div>
              ) : null}

              {removeTarget ? (
                <div
                  role="group"
                  aria-labelledby="batch-remove-message-heading"
                  className="mt-4 rounded-lg border border-danger/40 bg-danger-soft/40 p-3"
                >
                  <p
                    id="batch-remove-message-heading"
                    className="text-sm font-semibold text-foreground"
                  >
                    Remove this message?
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground" dir="auto">
                    {messageRecipientLabel(removeTarget)} · {messageSubjectLabel(removeTarget)}
                  </p>
                  <p className="mt-2 text-xs leading-5 text-muted-foreground">
                    Its private draft will be deleted. Sent, failed and in-flight messages are not
                    changed. This cannot be undone.
                  </p>
                  <fieldset className="mt-3">
                    <legend className="text-xs font-medium text-foreground">After removing</legend>
                    <label
                      htmlFor={`batch-remove-close-${editTarget.id}`}
                      className="mt-2 flex items-start gap-2 text-xs text-muted-foreground"
                    >
                      <Radio
                        id={`batch-remove-close-${editTarget.id}`}
                        name={`batch-remove-gap-${editTarget.id}`}
                        checked={removeGap === "close"}
                        disabled={dialogBusy}
                        onChange={() => {
                          setRemoveGap("close");
                        }}
                        className="mt-0.5"
                      />
                      <span>
                        <span className="font-medium text-foreground">
                          Close the gap (recommended)
                        </span>
                        <br />
                        Later messages move earlier so the spacing stays even.
                      </span>
                    </label>
                    <label
                      htmlFor={`batch-remove-keep-${editTarget.id}`}
                      className="mt-2 flex items-start gap-2 text-xs text-muted-foreground"
                    >
                      <Radio
                        id={`batch-remove-keep-${editTarget.id}`}
                        name={`batch-remove-gap-${editTarget.id}`}
                        checked={removeGap === "keep"}
                        disabled={dialogBusy}
                        onChange={() => {
                          setRemoveGap("keep");
                        }}
                        className="mt-0.5"
                      />
                      <span>
                        <span className="font-medium text-foreground">Keep the gap</span>
                        <br />
                        Later messages keep their current times.
                      </span>
                    </label>
                  </fieldset>
                  <div className="mt-3 flex flex-wrap justify-end gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={dialogBusy}
                      onClick={() => {
                        setRemoveTarget(null);
                      }}
                    >
                      Keep message
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      loading={messageBusy === "remove"}
                      disabled={dialogBusy}
                      onClick={() => {
                        void runRemove();
                      }}
                    >
                      Remove message
                    </Button>
                  </div>
                </div>
              ) : null}
            </section>

            <section aria-labelledby="batch-spacing-heading">
              <h3 id="batch-spacing-heading" className="text-sm font-semibold text-foreground">
                Spacing
              </h3>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Applies to every message that has not been claimed. The next message keeps its time
                when it is still ahead; an overdue remainder re-anchors at the current time instead
                of sending in a burst.
              </p>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="min-w-0 sm:flex-1">
                  <Select
                    id={spacingId}
                    value={String(spacingSeconds)}
                    onValueChange={(value) => {
                      setSpacingSeconds(Number(value));
                      setEditError(null);
                    }}
                    options={spacingOptions}
                    label="Spacing between remaining messages"
                    disabled={dialogBusy}
                  />
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={remainderBusy === "spacing"}
                  disabled={dialogBusy || spacingSeconds === editTarget.intervalSeconds}
                  onClick={() => {
                    void runRemainder("spacing");
                  }}
                >
                  Update spacing
                </Button>
              </div>
            </section>

            <section aria-labelledby="batch-shift-heading" className="border-t border-border pt-5">
              <h3 id="batch-shift-heading" className="text-sm font-semibold text-foreground">
                Move the remainder
              </h3>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                The first waiting message moves to this time and every later message keeps the
                current spacing. Times use the selected time zone and never show seconds.
              </p>
              {shiftValue ? (
                <>
                  <div className="mt-3">
                    <DateTimePicker
                      value={shiftValue}
                      onChange={(next) => {
                        setShiftValue(next);
                        setEditError(null);
                      }}
                      hour12={hourCycle === 12}
                      minuteStep={5}
                      minDate={shiftMinDate}
                      maxDate={shiftMaxDate}
                      now={editNow}
                    />
                  </div>
                  <p aria-live="polite" className="mt-3 text-xs text-muted-foreground">
                    New start <span className="font-medium text-foreground">{shiftSummary}</span> (
                    {shiftValue.timeZone})
                  </p>
                  <Button
                    className="mt-3"
                    size="sm"
                    variant="secondary"
                    loading={remainderBusy === "shift"}
                    disabled={dialogBusy}
                    onClick={() => {
                      void runRemainder("shift");
                    }}
                  >
                    Move remaining
                  </Button>
                </>
              ) : null}
            </section>

            <section
              aria-labelledby="batch-send-next-heading"
              className="border-t border-border pt-5"
            >
              <h3 id="batch-send-next-heading" className="text-sm font-semibold text-foreground">
                Send next now
              </h3>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Makes the earliest waiting message due immediately. Delivery still belongs to the
                dispatcher, so it may take up to a minute. The rest stay at least one spacing behind
                it.
              </p>
              <Button
                className="mt-3"
                size="sm"
                variant="secondary"
                loading={remainderBusy === "send-next"}
                disabled={dialogBusy || editTarget.nextSendAtUtc === null}
                onClick={() => {
                  void runRemainder("send-next");
                }}
              >
                Send next now
              </Button>
            </section>

            {editError ? (
              <p role="alert" className="text-sm text-danger">
                {editError}
              </p>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={cancelTarget !== null}
        onOpenChange={(open) => {
          if (!open) closeCancel();
        }}
        title="Cancel remaining messages"
        description="This cancels every message that has not been sent and removes its private draft. Sent and failed messages are not changed. This cannot be undone."
        dismissible={busy?.action !== "cancel"}
        footer={
          <>
            <Button variant="secondary" disabled={busy?.action === "cancel"} onClick={closeCancel}>
              Keep batch
            </Button>
            <Button
              variant="danger"
              loading={busy?.action === "cancel"}
              onClick={() => {
                if (cancelTarget) void runAction(cancelTarget, "cancel");
              }}
            >
              Cancel remaining
            </Button>
          </>
        }
      >
        {cancelTarget ? (
          <div className="rounded-lg border border-border bg-surface-2 p-3">
            <p className="text-sm font-medium text-foreground">
              {cancelTarget.remainingCount === 1
                ? "1 message will be cancelled"
                : `${String(cancelTarget.remainingCount)} messages will be cancelled`}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {cancelTarget.accountName} ·{" "}
              {
                batchTimelineSummary({
                  total: cancelTarget.totalCount,
                  startAt: new Date(cancelTarget.startAtUtc),
                  intervalSeconds: cancelTarget.intervalSeconds,
                  timeZone,
                  hourCycle,
                  locale,
                }).summary
              }
            </p>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
