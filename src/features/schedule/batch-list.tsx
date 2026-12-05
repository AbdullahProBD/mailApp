"use client";

import Link from "next/link";
import { useCallback, useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { BatchListSkeleton } from "@/components/skeletons";
import { formatDateTime } from "@/lib/datetime/format";
import { batchTimelineSummary } from "@/lib/mail/batch-ui";
import {
  BATCH_STATE_LABELS,
  BATCH_STATE_TONES,
  batchProgressPercent,
  batchSpacingLabel,
  isActiveScheduleBatchState,
  type BatchProgressItem,
  type ScheduleBatchState,
} from "@/lib/mail/batches";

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

type BatchAction = "pause" | "resume" | "cancel";
type BusyAction = { id: string; action: BatchAction } | null;

const FINISHED_LIMIT = 5;

const ACTION_ERRORS: Record<string, string> = {
  "not-found": "That batch no longer exists. The list has been refreshed.",
  conflict: "That batch already changed state. The list has been refreshed.",
  unauthorized: "Your session expired. Reload the page and try again.",
  invalid: "That action is no longer available for this batch.",
};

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
  if (batch.state === "paused") return "Remaining messages wait until you resume.";
  if (batch.state === "cancelled")
    return "Remaining messages were cancelled and their drafts removed.";
  if (batch.state === "completed") return "Every message in this batch has finished.";
  if (batch.state === "running") return "The dispatcher is working through this batch.";
  return null;
}

/**
 * Batch progress and management actions.
 *
 * The server renders the first list. This component owns pause/resume/cancel,
 * the destructive confirmation, the refresh-after-action path and the retry
 * state. It never receives recipient addresses, subjects or bodies.
 */
export function BatchList({ initialItems, timeZone, hourCycle, locale }: BatchListProps) {
  const { toast } = useToast();
  const [items, setItems] = useState(initialItems);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [cancelTarget, setCancelTarget] = useState<BatchProgressItem | null>(null);
  const [showAllFinished, setShowAllFinished] = useState(false);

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
              Starts{" "}
              <span data-batch-time>
                {formatDateTime(new Date(batch.startAtUtc), { timeZone, hourCycle, locale })}
              </span>{" "}
              · Spacing {batchSpacingLabel(batch.intervalSeconds)}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground" data-batch-summary>
              {summary.summary}
            </p>
          </div>

          {!readOnly ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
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
