import "server-only";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import {
  resolveScheduledSend,
  scheduleDraftSchema,
  type ScheduleDraftInput,
} from "@/lib/mail/schedule";
import { getDraft } from "@/server/repositories/drafts.repository";
import { getMailAccount } from "@/server/repositories/mail-accounts.repository";
import {
  enqueueScheduledEmail,
  findActiveScheduledEmailForDraft,
  findScheduledEmailByIdempotencyKey,
} from "@/server/repositories/scheduled-emails.repository";
import {
  appendScheduleAudit,
  type ScheduleAuditWriter,
} from "@/server/services/mail-send/schedule-audit";

export type ScheduleDraftError =
  "invalid" | "not-found" | "conflict" | "recipients-required" | "account-unavailable";

export type ScheduleDraftResult =
  | { ok: true; scheduledEmailId: string; sendAtUtc: Date }
  | { ok: false; error: ScheduleDraftError; status: number };

const ERROR_STATUS: Record<ScheduleDraftError, number> = {
  invalid: 422,
  "not-found": 404,
  conflict: 409,
  "recipients-required": 422,
  "account-unavailable": 409,
};

export interface ScheduleDraftOptions {
  /** Fixed clock for deterministic tests. */
  now?: Date;
  db?: DbExecutor;
  /** Authenticated owner recorded on the audit entry. */
  actor?: string;
  /** Test seam for the best-effort audit append. */
  audit?: ScheduleAuditWriter;
}

function failure(error: ScheduleDraftError): ScheduleDraftResult {
  return { ok: false, error, status: ERROR_STATUS[error] };
}

/**
 * True when the partial active-draft index rejected a concurrent insert.
 *
 * postgres-js and PGlite expose SQLSTATE on `code`; some drivers wrap the
 * original error in `cause`. The constraint name is checked when present so an
 * unrelated unique violation is not flattened into `conflict`.
 */
function isActiveDraftUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    code?: unknown;
    constraint?: unknown;
    cause?: unknown;
  };
  if (candidate.code === "23505") {
    return (
      candidate.constraint === undefined ||
      candidate.constraint === "scheduled_emails_active_draft_unique"
    );
  }
  return candidate.cause === undefined ? false : isActiveDraftUniqueViolation(candidate.cause);
}

/**
 * Queues one saved draft for later delivery.
 *
 * The client supplies a wall-clock date/time in an IANA zone and the draft
 * version it last saw. The instant is resolved on the server, the draft is
 * never modified or deleted here, and one idempotency key maps to one row.
 */
export async function scheduleDraft(
  draftId: string,
  input: ScheduleDraftInput,
  options: ScheduleDraftOptions = {},
): Promise<ScheduleDraftResult> {
  const parsed = scheduleDraftSchema.safeParse(input);
  if (!parsed.success) return failure("invalid");

  const now = options.now ?? new Date();
  const resolved = resolveScheduledSend(parsed.data, now);
  if (!resolved.ok) return failure("invalid");

  const db = options.db ?? getDb();

  let outcome: { result: ScheduleDraftResult; created: boolean };
  try {
    outcome = await withTransaction(db, async (transaction) => {
      // A retry after a lost response must return the original row, not create a
      // second send. This lookup deliberately happens before the version check:
      // the draft may have been autosaved between the first attempt and the retry.
      const existing = await findScheduledEmailByIdempotencyKey(
        parsed.data.idempotencyKey,
        transaction,
      );
      if (existing) {
        if (existing.draftId !== draftId) {
          return { result: failure("conflict"), created: false };
        }
        return {
          result: {
            ok: true,
            scheduledEmailId: existing.id,
            sendAtUtc: existing.sendAtUtc,
          },
          created: false,
        };
      }

      const draft = await getDraft(draftId, transaction);
      if (!draft) return { result: failure("not-found"), created: false };
      if (draft.version !== parsed.data.version) {
        return { result: failure("conflict"), created: false };
      }
      // A queued draft is hidden from Drafts, so an addressing mistake cannot
      // be fixed before the dispatcher runs. Reject it at creation instead of
      // guaranteeing a dead letter.
      if (draft.to.length + draft.cc.length + draft.bcc.length === 0) {
        return { result: failure("recipients-required"), created: false };
      }

      // A different key must not queue a second copy while this draft is already
      // waiting or being delivered. Failed/cancelled rows do not block a resend.
      const active = await findActiveScheduledEmailForDraft(draftId, transaction);
      if (active) return { result: failure("conflict"), created: false };

      const account = await getMailAccount(draft.accountId, transaction);
      if (!account || account.status === "disconnected") {
        return { result: failure("account-unavailable"), created: false };
      }

      const row = await enqueueScheduledEmail(
        {
          accountId: draft.accountId,
          draftId: draft.id,
          draftVersion: draft.version,
          // The dispatcher loads the saved draft itself. Nothing from this
          // payload is sent, and it never carries addresses or body content.
          draftPayload: {},
          sendAtUtc: resolved.sendAtUtc,
          timeZone: parsed.data.timeZone,
          localSendTime: resolved.localSendTime,
          idempotencyKey: parsed.data.idempotencyKey,
        },
        transaction,
      );

      return {
        result: {
          ok: true,
          scheduledEmailId: row.id,
          sendAtUtc: row.sendAtUtc,
        },
        created: true,
      };
    });
  } catch (error) {
    // The partial index is the race-safe backstop for two transactions that
    // both pass the application check. The loser reports the same safe code.
    if (isActiveDraftUniqueViolation(error)) return failure("conflict");
    throw error;
  }

  const { result, created } = outcome;
  if (result.ok && created) {
    // Written after the transaction commits: an audit failure must never abort
    // or roll back a queue insert. An idempotent replay returns the original row
    // and does not record a second "create".
    await appendScheduleAudit(
      {
        action: "mail.schedule.create",
        actor: options.actor ?? "owner",
        scheduledEmailId: result.scheduledEmailId,
        timeZone: parsed.data.timeZone,
      },
      db,
      options.audit,
    );
  }

  return result;
}
