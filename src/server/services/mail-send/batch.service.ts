import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { getServerEnv } from "@/lib/env";
import {
  MAX_ACTIVE_BATCHES,
  MAX_BATCH_RECIPIENTS,
  batchTimeline,
  createDripBatchSchema,
  type CreateDripBatchInput,
} from "@/lib/mail/batch";
import {
  MAX_DRAFT_SUBJECT_CHARS,
  MAX_RECIPIENT_NAME_CHARS,
  hasHeaderControlChars,
  type DraftRecipient,
} from "@/lib/mail/compose";
import { normalizeMailAddress } from "@/lib/mail/edit-as-new";
import { cleanQuoteName } from "@/lib/mail/quote";
import { escapeHtml } from "@/lib/mail/sanitize";
import { resolveScheduledSend } from "@/lib/mail/schedule";
import { sendQuotaDate } from "@/lib/mail/send-quota";
import { createDraftWithFields, getDraft } from "@/server/repositories/drafts.repository";
import { listAllAliases } from "@/server/repositories/mail-account-aliases.repository";
import { getMailAccount, listMailAccounts } from "@/server/repositories/mail-accounts.repository";
import {
  lockOwnerProfile,
  type OwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import {
  countActiveScheduleBatches,
  countPendingScheduledEmails,
  findScheduleBatchByIdempotencyKey,
  insertScheduleBatch,
  type ScheduleBatch,
} from "@/server/repositories/schedule-batches.repository";
import { enqueueScheduledEmail } from "@/server/repositories/scheduled-emails.repository";
import { getSendQuotaUsage } from "@/server/repositories/send-quota.repository";
import { isOwnerStepUpFreshFor } from "@/server/services/auth.service";
import {
  appendScheduleBatchAudit,
  type ScheduleAuditWriter,
} from "@/server/services/mail-send/schedule-audit";

export type CreateDripBatchError =
  | "invalid"
  | "not-found"
  | "conflict"
  | "recipients-required"
  | "account-unavailable"
  | "cap-exceeded"
  | "send-paused"
  | "step-up-required"
  | "daily-cap-confirmation";

export type CreateDripBatchResult =
  | { ok: true; batchId: string; total: number; startAtUtc: Date; lastSendAtUtc: Date }
  | { ok: false; error: CreateDripBatchError; status: number };

const ERROR_STATUS: Record<CreateDripBatchError, number> = {
  invalid: 422,
  "not-found": 404,
  conflict: 409,
  "recipients-required": 422,
  "account-unavailable": 409,
  "cap-exceeded": 422,
  "send-paused": 423,
  "step-up-required": 403,
  "daily-cap-confirmation": 422,
};

export interface CreateDripBatchOptions {
  /** Fixed clock for deterministic tests. */
  now?: Date;
  /** Database override used by tests; production uses the shared client. */
  db?: DbExecutor;
  /** Authenticated owner recorded on the audit entry. */
  actor?: string;
  /** Test seam for the best-effort audit append. */
  audit?: ScheduleAuditWriter;
  /** Test seam for forcing a mid-transaction draft failure. */
  createDraftImpl?: typeof createDraftWithFields;
  /**
   * Test seam for the fresh owner step-up. Production omits it and the real
   * session check decides; tests that create a large batch set it explicitly.
   */
  stepUpVerified?: boolean;
}

interface BatchRecipient {
  address: string;
  name: string | null;
}

interface RenderedMessage {
  recipient: BatchRecipient;
  subject: string;
  bodyHtml: string;
  bodyText: string;
}

/**
 * Thrown inside the creation transaction after a write has already happened.
 * A plain failure return would commit the partial fan-out; throwing makes the
 * transaction roll back and is mapped back to the stable code outside.
 */
class BatchCreationRollback extends Error {
  constructor(readonly code: CreateDripBatchError) {
    super(code);
    this.name = "BatchCreationRollback";
  }
}

const VARIABLE_PATTERN = /\{\{(email|name)\}\}/gu;

function failure(error: CreateDripBatchError): CreateDripBatchResult {
  return { ok: false, error, status: ERROR_STATUS[error] };
}

function summary(batch: ScheduleBatch): CreateDripBatchResult {
  const lastSendAtUtc = new Date(
    batch.startAtUtc.getTime() + Math.max(batch.totalCount - 1, 0) * batch.intervalSeconds * 1_000,
  );
  return {
    ok: true,
    batchId: batch.id,
    total: batch.totalCount,
    startAtUtc: batch.startAtUtc,
    lastSendAtUtc,
  };
}

function substitute(
  template: string,
  variables: { email: string; name: string },
  transform: (value: string) => string,
): string {
  return template.replace(VARIABLE_PATTERN, (_match, key: string) =>
    transform(key === "email" ? variables.email : variables.name),
  );
}

/**
 * Renders one subject. A variable value (or the template itself) that contains
 * a header control character rejects the whole batch instead of letting a
 * recipient inject a second header. Unknown variables stay literal.
 */
export function renderBatchSubject(
  template: string,
  variables: { email: string; name: string },
): string | null {
  // The final string check covers both the template and every substituted
  // value, so a control character anywhere rejects the subject.
  const rendered = substitute(template, variables, (value) => value);
  if (hasHeaderControlChars(rendered)) return null;
  return rendered.trim().slice(0, MAX_DRAFT_SUBJECT_CHARS);
}

/** HTML parts get escaped values; the saved draft's markup is otherwise unchanged. */
export function renderBatchHtml(
  template: string,
  variables: { email: string; name: string },
): string {
  return substitute(template, variables, escapeHtml);
}

/** Text parts get the literal value; a newline is content, not a header. */
export function renderBatchText(
  template: string,
  variables: { email: string; name: string },
): string {
  return substitute(template, variables, (value) => value);
}

/**
 * Display names go into a To header, so control characters and angle brackets
 * are removed here. The raw name is still used for the rendered variables; a
 * subject that would receive a control character is rejected before this point.
 */
function toDisplayName(name: string | null): string | null {
  const cleaned = cleanQuoteName(name);
  if (!cleaned) return null;
  const safe = cleaned
    .replace(/[<>]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_RECIPIENT_NAME_CHARS);
  return safe.length > 0 ? safe : null;
}

/**
 * Deduplicates recipients case-insensitively, drops every owner identity and
 * preserves request order. Owner addresses come from the profile, every mail
 * account and every alias, so an alias added to another account is excluded
 * too.
 */
async function filterRecipients(
  recipients: { address: string; name?: string | null | undefined }[],
  accountAddress: string,
  profile: OwnerProfile | null,
  db: DbExecutor,
): Promise<BatchRecipient[]> {
  const accounts = await listMailAccounts(db);
  const aliases = await listAllAliases(db);

  const ownerAddresses = new Set<string>();
  for (const value of [
    profile?.email ?? null,
    accountAddress,
    ...accounts.map((account) => account.address),
    ...aliases.map((alias) => alias.address),
  ]) {
    const address = normalizeMailAddress(value);
    if (address) ownerAddresses.add(address);
  }

  const seen = new Set<string>();
  const result: BatchRecipient[] = [];
  for (const recipient of recipients) {
    const address = normalizeMailAddress(recipient.address);
    if (!address || ownerAddresses.has(address) || seen.has(address)) continue;
    seen.add(address);
    const name = (recipient.name ?? "").trim();
    result.push({ address, name: name.length > 0 ? name : null });
  }
  return result;
}

function renderRecipients(
  recipients: BatchRecipient[],
  draft: { subject: string; bodyHtml: string; bodyText: string },
): RenderedMessage[] | null {
  const rendered: RenderedMessage[] = [];
  for (const recipient of recipients) {
    const variables = { email: recipient.address, name: recipient.name ?? "" };
    const subject = renderBatchSubject(draft.subject, variables);
    if (subject === null) return null;
    rendered.push({
      recipient,
      subject,
      bodyHtml: renderBatchHtml(draft.bodyHtml, variables),
      bodyText: renderBatchText(draft.bodyText, variables),
    });
  }
  return rendered;
}

/**
 * Creates one drip batch from a saved draft and an ordered recipient list.
 *
 * The whole fan-out is one transaction: the batch row, every private draft and
 * every queue row either commit together or not at all. A replay of the same
 * idempotency key returns the original batch without reading the draft again,
 * so a lost response cannot create a second set of messages.
 */
export async function createDripBatch(
  input: CreateDripBatchInput,
  options: CreateDripBatchOptions = {},
): Promise<CreateDripBatchResult> {
  const parsed = createDripBatchSchema.safeParse(input);
  if (!parsed.success) return failure("invalid");
  const request = parsed.data;

  const now = options.now ?? new Date();
  const resolved = resolveScheduledSend(request, now);
  if (!resolved.ok) return failure("invalid");

  const db = options.db ?? getDb();
  const env = getServerEnv();
  const createDraft = options.createDraftImpl ?? createDraftWithFields;
  const createdBatch: {
    batch: ScheduleBatch | null;
    stepUpVerified: boolean;
    dailyOverflowAcknowledged: boolean;
  } = { batch: null, stepUpVerified: false, dailyOverflowAcknowledged: false };

  try {
    const result = await withTransaction(db, async (transaction) => {
      // Serialize every batch creation on the owner singleton before either cap
      // counter is read. Without this lock two different keys could both see the
      // last active-batch or pending-row slot and overshoot the limit.
      const profile = await lockOwnerProfile(transaction);
      if (!profile) {
        // An unclaimed installation has no owner row to lock. A transaction-
        // scoped advisory lock gives the same mutual exclusion for this narrow
        // fallback and is released automatically on commit or rollback.
        await transaction.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('mailapp:schedule_batch_create'))`,
        );
      }

      // Replay before validation: a lost response may be retried after the draft
      // was edited or its account changed. The original batch wins.
      const existing = await findScheduleBatchByIdempotencyKey(request.idempotencyKey, transaction);
      if (existing) return summary(existing);

      // The owner-wide emergency stop covers creation too: a batch queued while
      // paused would sit indefinitely and surprise the owner on resume. A replay
      // above still returns the original batch created before the pause.
      if (profile?.sendPaused) return failure("send-paused");

      const draft = await getDraft(request.draftId, transaction);
      if (!draft) return failure("not-found");
      if (draft.version !== request.version) return failure("conflict");

      const account = await getMailAccount(draft.accountId, transaction);
      if (!account || account.status === "disconnected") {
        return failure("account-unavailable");
      }

      const maxBatchSize = Math.min(
        profile?.maxBatchSize ?? env.MAX_BATCH_SIZE,
        env.MAX_BATCH_SIZE,
      );
      if (request.recipients.length > maxBatchSize) return failure("cap-exceeded");

      const recipients = await filterRecipients(
        request.recipients,
        account.address,
        profile,
        transaction,
      );
      if (recipients.length === 0) return failure("recipients-required");

      const rendered = renderRecipients(recipients, draft);
      if (!rendered) return failure("invalid");

      // A batch above the configurable threshold needs a fresh owner step-up,
      // so a stolen session cannot fan out a large send without re-proving the
      // second factor. The threshold is bounded by the batch cap.
      const stepUpThreshold = Math.min(
        env.BATCH_STEP_UP_THRESHOLD,
        maxBatchSize,
        MAX_BATCH_RECIPIENTS,
      );
      if (rendered.length > stepUpThreshold) {
        let verified = options.stepUpVerified;
        if (verified === undefined) {
          // Fail closed: if the session cannot be read, treat it as unverified.
          try {
            verified = await isOwnerStepUpFreshFor(now, transaction);
          } catch {
            verified = false;
          }
        }
        if (!verified) return failure("step-up-required");
        createdBatch.stepUpVerified = true;
      }

      // The batch only competes for today's quota when it starts today. A start
      // on a later UTC day draws on a fresh cap, so today's usage is irrelevant.
      const dailyCap = profile?.defaultDailySendCap ?? env.SEND_DAILY_CAP;
      const startsToday = sendQuotaDate(resolved.sendAtUtc) === sendQuotaDate(now);
      const sentToday = startsToday
        ? (await getSendQuotaUsage(draft.accountId, now, transaction)).sentCount
        : 0;
      if (sentToday + rendered.length > dailyCap) {
        // The owner must acknowledge that the remainder continues on the next
        // UTC day. Without it the honest warning cannot be bypassed.
        if (!request.acknowledgeDailyOverflow) return failure("daily-cap-confirmation");
        createdBatch.dailyOverflowAcknowledged = true;
      }

      // Both caps are checked inside the transaction and before any insert, so a
      // rejected batch cannot leave orphan drafts or queue rows behind.
      if ((await countActiveScheduleBatches(transaction)) >= MAX_ACTIVE_BATCHES) {
        return failure("cap-exceeded");
      }
      const pending = await countPendingScheduledEmails(transaction);
      if (pending + rendered.length > env.MAX_PENDING_SCHEDULED_EMAILS) {
        return failure("cap-exceeded");
      }

      const inserted = await insertScheduleBatch(
        {
          accountId: draft.accountId,
          idempotencyKey: request.idempotencyKey,
          startAtUtc: resolved.sendAtUtc,
          startTimeZone: request.timeZone,
          startLocalTime: resolved.localSendTime,
          intervalSeconds: request.intervalSeconds,
          totalCount: rendered.length,
        },
        transaction,
      );
      // A concurrent creator won the key. Return its batch; do not fan out again.
      if (!inserted.created) return summary(inserted.batch);
      createdBatch.batch = inserted.batch;

      const timeline = batchTimeline(
        resolved.sendAtUtc,
        resolved.localSendTime,
        request.intervalSeconds,
        rendered.length,
      );

      for (const [position, message] of rendered.entries()) {
        const to: DraftRecipient[] = [
          {
            address: message.recipient.address,
            name: toDisplayName(message.recipient.name),
          },
        ];
        const created = await createDraft(
          {
            accountId: draft.accountId,
            kind: "new",
            inReplyToMessageId: null,
            fromAliasId: draft.fromAliasId,
            to,
            cc: [],
            bcc: [],
            subject: message.subject,
            bodyHtml: message.bodyHtml,
            bodyText: message.bodyText,
          },
          transaction,
        );
        if (!created.ok) {
          // The account existed a moment ago. A concurrent deletion or alias
          // removal must roll back the batch instead of leaving partial rows.
          throw new BatchCreationRollback(
            created.error === "account-not-found" ? "account-unavailable" : "conflict",
          );
        }

        const slot = timeline[position];
        if (!slot) throw new Error("Batch timeline is missing a position");

        await enqueueScheduledEmail(
          {
            accountId: draft.accountId,
            batchId: inserted.batch.id,
            batchPosition: position,
            draftId: created.draft.id,
            draftVersion: created.draft.version,
            // The dispatcher loads the saved draft; this payload carries no
            // address, subject or body content.
            draftPayload: {},
            sendAtUtc: slot.sendAtUtc,
            timeZone: request.timeZone,
            localSendTime: slot.localSendTime,
            // The send pipeline stores its receipt and claim as UUIDs. Batch
            // creation idempotency is the batch key; this per-row key only has to
            // be unique.
            idempotencyKey: randomUUID(),
          },
          transaction,
        );
      }

      return summary(inserted.batch);
    });

    // Written only after the transaction commits and only for a real insert.
    // A replay or concurrent loser returns the original summary without a
    // second audit entry, and an audit failure never fails the request.
    if (result.ok && createdBatch.batch !== null) {
      await appendScheduleBatchAudit(
        {
          actor: options.actor ?? "owner",
          batchId: result.batchId,
          total: result.total,
          intervalSeconds: createdBatch.batch.intervalSeconds,
          timeZone: request.timeZone,
          ...(createdBatch.stepUpVerified ? { stepUpVerified: true } : {}),
          ...(createdBatch.dailyOverflowAcknowledged ? { dailyOverflowAcknowledged: true } : {}),
        },
        db,
        options.audit,
      );
    }

    return result;
  } catch (error) {
    if (error instanceof BatchCreationRollback) return failure(error.code);
    throw error;
  }
}
