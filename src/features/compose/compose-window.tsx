"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";

import { beginStepUpAction, completeStepUpAction } from "@/app/settings/actions";
import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { DateTimePicker } from "@/components/ui/datetime-picker";
import { Dialog } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { Popover } from "@/components/ui/popover";
import { Select } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useToast } from "@/components/ui/toast";
import { formatDateTime, formatTime } from "@/lib/datetime/format";
import { resolveDateTimePreset } from "@/lib/datetime/presets";
import { dateKeyInZone, dateTimePartsInZone, type DateTimeValue } from "@/lib/datetime/timezone";
import { attachmentLimitError, formatFileSize, type DraftAttachment } from "@/lib/mail/attachments";
import { BATCH_STEP_UP_THRESHOLD_DEFAULT, MAX_BATCH_RECIPIENTS } from "@/lib/mail/batch";
import {
  BATCH_ERRORS,
  batchAttachmentGate,
  batchErrorMessage,
  batchIdempotencyKey,
  batchIntervalOptions,
  batchQuotaCheck,
  batchQuotaOverflowMessage,
  batchRecipientPayload,
  batchTimelineSummary,
  batchWallClockParts,
  defaultBatchIntervalSeconds,
  formatBatchIntervalLabel,
  parseBatchRecipientList,
  retainBatchKey,
  validateBatchIntent,
} from "@/lib/mail/batch-ui";
import {
  DRAFT_AUTOSAVE_DELAY_MS,
  DRAFT_RECOVERY_PREFIX,
  draftFieldsSchema,
  formatRecipient,
  plainTextToHtml,
  type ComposeBootstrap,
  type ComposeTemplate,
  type DraftFields,
  type DraftRecord,
} from "@/lib/mail/compose";
import { MAX_SCHEDULE_AHEAD_MS, scheduleBoundsError } from "@/lib/mail/schedule";
import { isDefinitiveSendFailure } from "@/lib/mail/send";
import { checkSend, LARGE_RECIPIENT_THRESHOLD, type SendWarningKey } from "@/lib/mail/send-checks";
import { cn } from "@/lib/utils/cn";
import { ComposeEditor, type ComposeEditorHandle } from "./compose-editor";
import { RecipientField } from "./compose-recipient-field";

type SaveStatus = "saved" | "dirty" | "saving" | "error" | "conflict";

interface RecoverySnapshot {
  savedAt: number;
  fields: DraftFields;
}

interface ComposeWindowProps {
  initialDraft: DraftRecord;
  bootstrap: ComposeBootstrap;
  active: boolean;
  onActivate: () => void;
  onMinimize: () => void;
  onClose: () => void;
  onDiscard: () => Promise<void>;
  onSaved: (draft: DraftRecord) => void;
  onSent: () => void;
  onScheduled: () => void;
  onBatchCreated: () => Promise<void>;
}

const SEND_ERRORS: Record<string, string> = {
  "account-needs-reauth": "Reconnect this account before sending.",
  "account-unavailable": "This account is no longer available for sending.",
  "smtp-not-configured": "Add SMTP settings for this account before sending.",
  "smtp-credentials-missing": "This account is missing its sending credentials.",
  "recipients-required": "Add at least one recipient before sending.",
  "provider-auth": "The mail provider rejected this account's sign-in.",
  "provider-network": "Could not reach the mail provider. Your draft is still here.",
  "provider-timeout": "The mail provider took too long to respond. Try again.",
  "provider-rejected": "The mail provider rejected this message. Check the recipients.",
  "rate-limited": "Too many sends right now. Wait a moment and try again.",
  "send-paused": "Sending is paused. Resume it in Settings.",
  invalid: "Check the recipients, subject, message body and attachments.",
  conflict: "This draft changed elsewhere. Resolve the conflict and try again.",
  "not-found": "This draft no longer exists.",
  "send-failed": "The message could not be sent. Your draft is still here.",
  "send-in-progress": "A previous attempt is still being confirmed. Try again in a moment.",
  "send-unknown": "We could not confirm this send. Check Sent before trying again.",
};

const SEND_LATER_ERRORS: Record<string, string> = {
  invalid: "Choose a time at least a minute from now, within the next year.",
  conflict: "This draft changed or is already scheduled. Resolve the conflict and try again.",
  "not-found": "This draft no longer exists.",
  "recipients-required": "Add at least one recipient before sending.",
  "account-unavailable": "This account is no longer available for sending.",
  unauthorized: "Your session expired. Reload the page and try again.",
};

const DEFINITIVE_SCHEDULE_ERRORS = new Set([
  "invalid",
  "conflict",
  "not-found",
  "recipients-required",
  "account-unavailable",
  "unauthorized",
]);

const ATTACHMENT_ERRORS: Record<string, string> = {
  "too-large": "That file is too large. Attach up to 10 MB per file and 20 MB total.",
  "too-many": "You can attach up to 8 files to one draft.",
  invalid: "That file cannot be attached. Check the filename and try again.",
  unauthorized: "Your session expired. Reload the page and try again.",
  "not-found": "This draft no longer exists.",
};

const SEND_WARNING_COPY: Record<SendWarningKey, string> = {
  "missing-subject": "This message has no subject line.",
  "attachment-mentioned":
    "The message mentions an attachment, but no file is attached. Attach the file or remove the mention.",
  "empty-body": "The message body is empty.",
  "large-recipient-list": `This message goes to more than ${String(
    LARGE_RECIPIENT_THRESHOLD,
  )} recipients. Check that everyone should receive it.`,
};

function fieldsOf(draft: DraftRecord): DraftFields {
  return {
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    bodyHtml: draft.bodyHtml,
    bodyText: draft.bodyText,
    fromAliasId: draft.fromAliasId,
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** The strict wall-clock body the schedule route accepts for a chosen instant. */
function scheduleRequestParts(value: DateTimeValue): { localDate: string; localTime: string } {
  const parts = dateTimePartsInZone(value.instant, value.timeZone);
  return {
    localDate: dateKeyInZone(value.instant, value.timeZone),
    localTime: `${pad2(parts.hour)}:${pad2(parts.minute)}`,
  };
}

function initialScheduleValue(timeZone: string, now: Date): DateTimeValue {
  return resolveDateTimePreset("later-today", timeZone, now);
}

function readRecovery(draft: DraftRecord): RecoverySnapshot | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`${DRAFT_RECOVERY_PREFIX}${draft.id}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAt?: unknown; fields?: unknown };
    if (typeof parsed.savedAt !== "number") return null;
    const fields = draftFieldsSchema.safeParse(parsed.fields);
    if (!fields.success) return null;
    if (parsed.savedAt <= Date.parse(draft.updatedAt) + 1_000) return null;
    if (JSON.stringify(fields.data) === JSON.stringify(fieldsOf(draft))) return null;
    return { savedAt: parsed.savedAt, fields: fields.data };
  } catch {
    return null;
  }
}

function writeRecovery(draft: DraftRecord): void {
  try {
    window.localStorage.setItem(
      `${DRAFT_RECOVERY_PREFIX}${draft.id}`,
      JSON.stringify({ savedAt: Date.now(), fields: fieldsOf(draft) }),
    );
  } catch {
    // Recovery is best-effort when storage is unavailable.
  }
}

function clearRecovery(draftId: string): void {
  try {
    window.localStorage.removeItem(`${DRAFT_RECOVERY_PREFIX}${draftId}`);
  } catch {
    // Storage is optional.
  }
}

export function ComposeWindow({
  initialDraft,
  bootstrap,
  active,
  onActivate,
  onMinimize,
  onClose,
  onDiscard,
  onSaved,
  onSent,
  onScheduled,
  onBatchCreated,
}: ComposeWindowProps) {
  const { toast } = useToast();
  const [draft, setDraft] = useState(initialDraft);
  const draftRef = useRef(draft);
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<DraftRecord | null>(null);
  const [recovery, setRecovery] = useState<RecoverySnapshot | null>(() =>
    readRecovery(initialDraft),
  );
  const [ccVisible, setCcVisible] = useState(initialDraft.cc.length > 0);
  const [bccVisible, setBccVisible] = useState(initialDraft.bcc.length > 0);
  const [plainMode, setPlainMode] = useState(false);
  const [plainText, setPlainText] = useState(initialDraft.bodyText);
  const [editorKey, setEditorKey] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleNow, setScheduleNow] = useState(() => new Date());
  const [scheduleValue, setScheduleValue] = useState<DateTimeValue>(() =>
    initialScheduleValue(bootstrap.timeZone, new Date()),
  );
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchNow, setBatchNow] = useState(() => new Date());
  const [batchValue, setBatchValue] = useState<DateTimeValue>(() =>
    initialScheduleValue(bootstrap.timeZone, new Date()),
  );
  const [batchRecipientsText, setBatchRecipientsText] = useState("");
  const [batchIntervalSeconds, setBatchIntervalSeconds] = useState(() =>
    defaultBatchIntervalSeconds(bootstrap.dripIntervalSeconds),
  );
  const [batchError, setBatchError] = useState<string | null>(null);
  const [batchCreating, setBatchCreating] = useState(false);
  const [confirmBatchOpen, setConfirmBatchOpen] = useState(false);
  const [batchStepUpRequired, setBatchStepUpRequired] = useState(false);
  const [batchOverflowAcknowledged, setBatchOverflowAcknowledged] = useState(false);
  const [batchServerOverflow, setBatchServerOverflow] = useState(false);
  const [stepUpPassword, setStepUpPassword] = useState("");
  const [stepUpCode, setStepUpCode] = useState("");
  const [stepUpChallenge, setStepUpChallenge] = useState<{
    challengeId: string;
    challengeToken: string;
  } | null>(null);
  const [stepUpBusy, setStepUpBusy] = useState(false);
  const [stepUpError, setStepUpError] = useState<string | null>(null);
  const [pendingWarnings, setPendingWarnings] = useState<SendWarningKey[] | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [removingAttachmentId, setRemovingAttachmentId] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const editorRef = useRef<ComposeEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sendKeyRef = useRef<string | null>(null);
  const sendApprovedRef = useRef(false);
  const scheduleKeyRef = useRef<string | null>(null);
  const batchKeyRef = useRef<string | null>(null);
  const uploadingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const editSeqRef = useRef(0);
  const savePromiseRef = useRef<Promise<DraftRecord | null> | null>(null);
  const titleId = useId();
  const subjectId = useId();
  const batchRecipientsId = useId();
  const batchRecipientsHelpId = `${batchRecipientsId}-help`;

  const account = bootstrap.accounts.find((candidate) => candidate.id === draft.accountId) ?? null;
  const signature =
    bootstrap.signatures.find((candidate) => candidate.id === account?.signatureId) ??
    bootstrap.signatures.find((candidate) => candidate.isDefault) ??
    null;
  const fromOptions = account
    ? [
        {
          value: "primary",
          label: `${account.displayName} <${account.address}>`,
          searchText: account.address,
        },
        ...account.aliases.map((alias) => ({
          value: alias.id,
          label: `${alias.displayName ?? alias.address} <${alias.address}>`,
          searchText: alias.address,
        })),
      ]
    : [];

  const batchPreview = useMemo(
    () => parseBatchRecipientList(batchRecipientsText),
    [batchRecipientsText],
  );
  const batchSummary = batchTimelineSummary({
    total: batchPreview.recipients.length,
    startAt: batchValue.instant,
    intervalSeconds: batchIntervalSeconds,
    timeZone: batchValue.timeZone,
    hourCycle: bootstrap.hourCycle,
    locale: bootstrap.locale,
  });
  const batchIntervalChoices = batchIntervalOptions(bootstrap.dripIntervalSeconds).map(
    (seconds) => ({
      value: String(seconds),
      label: formatBatchIntervalLabel(seconds),
      searchText: formatBatchIntervalLabel(seconds),
    }),
  );
  const batchPausedMessage = BATCH_ERRORS["send-paused"] ?? batchErrorMessage("send-paused");
  const batchPaused = bootstrap.sendPaused === true || batchError === batchPausedMessage;
  const batchAttachmentWarning = batchAttachmentGate(draft.attachments.length);
  const batchQuota = batchQuotaCheck({
    sentCount: account?.dailySentCount ?? 0,
    cap: account?.dailySendCap ?? 0,
    total: batchPreview.recipients.length,
    startAt: batchValue.instant,
    now: batchNow,
  });
  const batchStepUpThreshold = bootstrap.batchStepUpThreshold ?? BATCH_STEP_UP_THRESHOLD_DEFAULT;
  const batchNeedsStepUp = batchPreview.recipients.length > batchStepUpThreshold;
  // The client warns from its own data; the server may still report a fresh
  // overflow, so either source reveals the acknowledgement step.
  const batchOverflow = batchQuota.overflow || batchServerOverflow;

  const applyFields = useCallback((fields: DraftFields, version?: number) => {
    editSeqRef.current += 1;
    sendApprovedRef.current = false;
    const next: DraftRecord = {
      ...draftRef.current,
      ...fields,
      ...(version === undefined ? {} : { version }),
    };
    draftRef.current = next;
    setDraft(next);
    setStatus("dirty");
    setSaveError(null);
    writeRecovery(next);
  }, []);

  const saveNow = useCallback((): Promise<DraftRecord | null> => {
    if (savePromiseRef.current) return savePromiseRef.current;
    const snapshot = draftRef.current;
    const sequence = editSeqRef.current;
    setStatus("saving");
    setSaveError(null);

    const run = (async () => {
      try {
        const response = await fetch(`/api/mail/drafts/${snapshot.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ ...fieldsOf(snapshot), version: snapshot.version }),
        });
        const payload = (await response.json().catch(() => null)) as {
          ok: boolean;
          draft?: DraftRecord;
          error?: string;
        } | null;

        if (response.status === 409 && payload?.draft) {
          setConflict(payload.draft);
          setStatus("conflict");
          return null;
        }
        if (!response.ok || !payload?.ok || !payload.draft) {
          setStatus("error");
          setSaveError("Could not save this draft. Check your connection and retry.");
          return null;
        }

        const merged: DraftRecord = {
          ...draftRef.current,
          version: payload.draft.version,
          updatedAt: payload.draft.updatedAt,
        };
        draftRef.current = merged;
        setDraft(merged);
        if (editSeqRef.current === sequence) {
          clearRecovery(snapshot.id);
          setStatus("saved");
        } else {
          setStatus("dirty");
        }
        onSaved(merged);
        return payload.draft;
      } catch {
        setStatus("error");
        setSaveError("Could not reach the server. Your draft is kept on this device.");
        return null;
      }
    })();

    savePromiseRef.current = run;
    void run.finally(() => {
      savePromiseRef.current = null;
    });
    return run;
  }, [onSaved]);

  useEffect(() => {
    if (status !== "dirty") return;
    const timer = window.setTimeout(() => {
      void saveNow();
    }, DRAFT_AUTOSAVE_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [draft, saveNow, status]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (status === "dirty" || status === "saving" || status === "error") {
        event.preventDefault();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden" && status === "dirty") void saveNow();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [saveNow, status]);

  const mutate = useCallback(
    (patch: Partial<DraftFields>): void => {
      const next = { ...draftRef.current, ...patch };
      draftRef.current = next;
      editSeqRef.current += 1;
      sendApprovedRef.current = false;
      setDraft(next);
      if (status !== "conflict") setStatus("dirty");
      setSaveError(null);
      writeRecovery(next);
    },
    [status],
  );

  async function handleMinimize(): Promise<void> {
    if (status === "dirty" || status === "error") await saveNow();
    onMinimize();
  }

  async function handleClose(): Promise<void> {
    if (status === "conflict") {
      setSendError("Resolve the version conflict before closing, or discard this draft.");
      return;
    }
    if (status === "dirty" || status === "error") {
      const saved = await saveNow();
      if (!saved) {
        setSendError("Finish saving this draft before closing, or discard it.");
        return;
      }
    }
    onClose();
  }

  async function handleDiscard(): Promise<void> {
    setDiscarding(true);
    try {
      await onDiscard();
      clearRecovery(draft.id);
    } catch {
      toast({
        title: "Could not discard this draft",
        description: "Check your connection and try again.",
        tone: "danger",
      });
      setDiscarding(false);
    }
  }

  function attachmentsBusy(): boolean {
    return (
      uploadingRef.current ||
      uploading ||
      sending ||
      scheduling ||
      batchCreating ||
      removingAttachmentId !== null
    );
  }

  /**
   * The single upload path for the file input, OS drag-and-drop and clipboard
   * files. Uploads stay sequential so the server's per-draft lock is not
   * contended and the first safe error stops the batch.
   */
  async function uploadFiles(files: readonly File[]): Promise<void> {
    if (files.length === 0 || attachmentsBusy()) return;

    const existing = draftRef.current.attachments;
    const limit = attachmentLimitError(
      files.map((file) => file.size),
      {
        count: existing.length,
        totalBytes: existing.reduce((total, attachment) => total + attachment.sizeBytes, 0),
      },
    );
    if (limit) {
      setAttachmentError(ATTACHMENT_ERRORS[limit] ?? ATTACHMENT_ERRORS.invalid ?? null);
      return;
    }

    uploadingRef.current = true;
    sendApprovedRef.current = false;
    setAttachmentError(null);
    setUploading(true);
    try {
      for (const file of files) {
        const form = new FormData();
        form.append("file", file);
        const response = await fetch(`/api/mail/drafts/${draftRef.current.id}/attachments`, {
          method: "POST",
          headers: { accept: "application/json" },
          body: form,
        });
        const payload = (await response.json().catch(() => null)) as {
          ok: boolean;
          attachment?: DraftAttachment;
          error?: string;
        } | null;

        if (!response.ok || !payload?.ok || !payload.attachment) {
          const code = payload?.error ?? "invalid";
          setAttachmentError(ATTACHMENT_ERRORS[code] ?? ATTACHMENT_ERRORS.invalid ?? null);
          break;
        }

        const next = {
          ...draftRef.current,
          attachments: [...draftRef.current.attachments, payload.attachment],
        };
        draftRef.current = next;
        setDraft(next);
      }
    } catch {
      setAttachmentError("Could not upload that file. Check your connection and try again.");
    } finally {
      uploadingRef.current = false;
      setUploading(false);
    }
  }

  async function handleFileInput(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    await uploadFiles(files);
  }

  function hasFileDrag(dataTransfer: DataTransfer | null): boolean {
    if (!dataTransfer) return false;
    return dataTransfer.types.includes("Files") || dataTransfer.files.length > 0;
  }

  function resetDrag(): void {
    dragDepthRef.current = 0;
    setDragActive(false);
  }

  function onDragEnter(event: DragEvent<HTMLDivElement>): void {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    // Count enter/leave pairs so moving across child elements does not flicker.
    dragDepthRef.current += 1;
    setDragActive(true);
  }

  function onDragOver(event: DragEvent<HTMLDivElement>): void {
    if (!hasFileDrag(event.dataTransfer)) return;
    // Without this the browser navigates to the dropped file.
    event.preventDefault();
    event.dataTransfer.dropEffect = attachmentsBusy() ? "none" : "copy";
  }

  function onDragLeave(): void {
    if (dragDepthRef.current === 0) return;
    dragDepthRef.current -= 1;
    if (dragDepthRef.current === 0) setDragActive(false);
  }

  function onDrop(event: DragEvent<HTMLDivElement>): void {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    resetDrag();
    if (attachmentsBusy()) return;
    void uploadFiles(Array.from(event.dataTransfer.files));
  }

  function clipboardFiles(dataTransfer: DataTransfer | null): File[] {
    if (!dataTransfer) return [];
    if (dataTransfer.files.length > 0) return Array.from(dataTransfer.files);
    const files: File[] = [];
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    return files;
  }

  function onPasteCapture(event: ClipboardEvent<HTMLDivElement>): void {
    // Only file-bearing pastes are intercepted; text paste still reaches TipTap.
    const files = clipboardFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (attachmentsBusy()) return;
    void uploadFiles(files);
  }

  async function removeAttachment(attachment: DraftAttachment): Promise<void> {
    setAttachmentError(null);
    setRemovingAttachmentId(attachment.id);
    try {
      const response = await fetch(`/api/mail/drafts/${draft.id}/attachments/${attachment.id}`, {
        method: "DELETE",
        headers: { accept: "application/json" },
      });
      if (!response.ok && response.status !== 404) {
        setAttachmentError("Could not remove that attachment. Try again.");
        return;
      }
      const next = {
        ...draftRef.current,
        attachments: draftRef.current.attachments.filter(
          (candidate) => candidate.id !== attachment.id,
        ),
      };
      draftRef.current = next;
      setDraft(next);
      sendApprovedRef.current = false;
    } catch {
      setAttachmentError("Could not remove that attachment. Try again.");
    } finally {
      setRemovingAttachmentId(null);
    }
  }

  async function handleSend(): Promise<void> {
    if (sending) return;
    setSendError(null);
    const checks = checkSend({
      subject: draftRef.current.subject,
      bodyHtml: draftRef.current.bodyHtml,
      bodyText: draftRef.current.bodyText,
      to: draftRef.current.to,
      cc: draftRef.current.cc,
      bcc: draftRef.current.bcc,
      attachmentCount: draftRef.current.attachments.length,
    });
    if (checks.hardError) {
      setSendError(SEND_ERRORS[checks.hardError] ?? "Add at least one recipient before sending.");
      return;
    }
    if (checks.warnings.length > 0 && !sendApprovedRef.current) {
      setPendingWarnings(checks.warnings);
      return;
    }
    setPendingWarnings(null);
    // The owner has seen every warning for this exact content. A failed send
    // may be retried with the same key without prompting again; any edit or
    // attachment change clears this approval.
    sendApprovedRef.current = true;
    setSending(true);
    try {
      if (status === "conflict") {
        setSendError(SEND_ERRORS.conflict ?? "Resolve the conflict first.");
        return;
      }
      const startSequence = editSeqRef.current;
      const saved = await saveNow();
      if (!saved) {
        setSendError("Wait for the draft to save before sending.");
        return;
      }
      if (editSeqRef.current !== startSequence) {
        // A keystroke landed while the save was in flight; send exactly the
        // latest local fields rather than the earlier snapshot.
        const latest = await saveNow();
        if (!latest) {
          setSendError("Wait for the draft to save before sending.");
          return;
        }
      }
      const idempotencyKey = sendKeyRef.current ?? crypto.randomUUID();
      sendKeyRef.current = idempotencyKey;
      const response = await fetch(`/api/mail/drafts/${draft.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ version: draftRef.current.version, idempotencyKey }),
      });
      const payload = (await response.json().catch(() => null)) as {
        ok: boolean;
        messageId?: string;
        draftRetained?: boolean;
        error?: string;
      } | null;
      if (!response.ok || !payload?.ok) {
        const code = payload?.error ?? "send-failed";
        // Only forget the key when the server proved nothing was delivered.
        // Network, timeout and unknown outcomes keep it so a retry cannot
        // silently send a second copy.
        if (isDefinitiveSendFailure(code)) sendKeyRef.current = null;
        setSendError(SEND_ERRORS[code] ?? SEND_ERRORS["send-failed"] ?? "Send failed.");
        return;
      }
      sendKeyRef.current = null;
      sendApprovedRef.current = false;
      clearRecovery(draft.id);
      toast({
        title: "Message sent",
        description: payload.draftRetained
          ? "A newer version of this draft was kept."
          : `To ${draftRef.current.to.map((recipient) => recipient.address).join(", ")}`,
        tone: "success",
      });
      onSent();
    } catch {
      setSendError(
        "Could not reach the server. Your draft is safe and will retry when you send again.",
      );
    } finally {
      setSending(false);
    }
  }

  function openScheduleDialog(): void {
    if (sending || scheduling) return;
    const now = new Date();
    setScheduleNow(now);
    setScheduleValue(initialScheduleValue(bootstrap.timeZone, now));
    setScheduleError(null);
    setScheduleOpen(true);
  }

  /**
   * Saves the current draft, then queues that exact version. The idempotency
   * key is kept across a retry, so a lost response cannot create two sends.
   * Cmd/Ctrl+Enter is intentionally not wired to this path.
   */
  async function handleSchedule(): Promise<void> {
    if (scheduling || sending) return;
    setScheduleError(null);

    const bounds = scheduleBoundsError(scheduleValue.instant, new Date());
    if (bounds === "too-soon") {
      setScheduleError("Choose a time at least a minute from now.");
      return;
    }
    if (bounds === "too-far") {
      setScheduleError("Choose a date within the next year.");
      return;
    }

    if (status === "conflict") {
      setScheduleError(SEND_LATER_ERRORS.conflict ?? "Resolve the conflict first.");
      return;
    }

    setScheduling(true);
    try {
      const startSequence = editSeqRef.current;
      const saved = await saveNow();
      if (!saved) {
        setScheduleError("Wait for the draft to save before scheduling.");
        return;
      }
      if (editSeqRef.current !== startSequence) {
        // A keystroke landed while the save was in flight; queue the latest
        // version instead of the earlier snapshot.
        const latest = await saveNow();
        if (!latest) {
          setScheduleError("Wait for the draft to save before scheduling.");
          return;
        }
      }

      const idempotencyKey = scheduleKeyRef.current ?? crypto.randomUUID();
      scheduleKeyRef.current = idempotencyKey;
      const { localDate, localTime } = scheduleRequestParts(scheduleValue);
      const response = await fetch(`/api/mail/drafts/${draftRef.current.id}/schedule`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          version: draftRef.current.version,
          idempotencyKey,
          timeZone: scheduleValue.timeZone,
          localDate,
          localTime,
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        ok: boolean;
        scheduledEmailId?: string;
        sendAtUtc?: string;
        error?: string;
      } | null;

      if (!response.ok || !payload?.ok || !payload.sendAtUtc) {
        const code = payload?.error ?? "invalid";
        // Only forget the key when the server proved no row exists. Network
        // and unknown outcomes keep it so a retry cannot queue a second send.
        if (DEFINITIVE_SCHEDULE_ERRORS.has(code)) scheduleKeyRef.current = null;
        setScheduleError(
          SEND_LATER_ERRORS[code] ?? SEND_LATER_ERRORS.invalid ?? "Scheduling failed.",
        );
        return;
      }

      scheduleKeyRef.current = null;
      clearRecovery(draftRef.current.id);
      setScheduleOpen(false);
      toast({
        title: `Scheduled for ${formatDateTime(new Date(payload.sendAtUtc), {
          timeZone: scheduleValue.timeZone,
          hourCycle: bootstrap.hourCycle,
          locale: bootstrap.locale,
        })}`,
        tone: "success",
      });
      onScheduled();
    } catch {
      setScheduleError(
        "Could not reach the server. Your draft is saved and the schedule was not confirmed.",
      );
    } finally {
      setScheduling(false);
    }
  }

  function openBatchDialog(): void {
    if (sending || scheduling || batchCreating) return;
    const now = new Date();
    setBatchNow(now);
    setBatchValue(initialScheduleValue(bootstrap.timeZone, now));
    setBatchError(null);
    setBatchStepUpRequired(false);
    setBatchOverflowAcknowledged(false);
    setBatchServerOverflow(false);
    setStepUpChallenge(null);
    setStepUpCode("");
    setStepUpPassword("");
    setStepUpError(null);
    setConfirmBatchOpen(false);
    setBatchOpen(true);
  }

  /** Opens the read-only confirmation step after the form is valid. */
  function openConfirmBatchDialog(): void {
    if (batchCreating) return;
    setBatchError(null);
    setBatchStepUpRequired(false);
    setBatchOverflowAcknowledged(false);
    setBatchServerOverflow(false);
    setStepUpChallenge(null);
    setStepUpCode("");
    setStepUpPassword("");
    setStepUpError(null);
    setConfirmBatchOpen(true);
  }

  async function beginBatchStepUp(): Promise<void> {
    if (stepUpBusy) return;
    setStepUpBusy(true);
    setStepUpError(null);
    try {
      const result = await beginStepUpAction({ password: stepUpPassword });
      if (!result.ok) {
        setStepUpError("That password did not match. Try again.");
        return;
      }
      setStepUpPassword("");
      setStepUpChallenge({
        challengeId: result.challengeId,
        challengeToken: result.challengeToken,
      });
    } catch {
      setStepUpError("Could not start the security check. Try again.");
    } finally {
      setStepUpBusy(false);
    }
  }

  async function completeBatchStepUp(): Promise<void> {
    if (stepUpBusy || !stepUpChallenge) return;
    setStepUpBusy(true);
    setStepUpError(null);
    try {
      const result = await completeStepUpAction({ ...stepUpChallenge, code: stepUpCode });
      if (!result.ok) {
        setStepUpError("That code is not valid. Try again.");
        return;
      }
      setStepUpChallenge(null);
      setStepUpCode("");
      setStepUpPassword("");
      setBatchStepUpRequired(false);
      await handleCreateBatch();
    } catch {
      setStepUpError("Could not confirm the security check. Try again.");
    } finally {
      setStepUpBusy(false);
    }
  }

  /**
   * Creates a drip batch from the saved draft.
   *
   * The source draft is only a template: the server clones it once per
   * recipient, so this flow deletes the template after a confirmed creation.
   * The idempotency key survives a lost response or timeout; a retry must
   * never fan out a second batch. Cmd/Ctrl+Enter is intentionally not wired to
   * this path.
   */
  async function handleCreateBatch(): Promise<void> {
    if (batchCreating || sending || scheduling) return;
    setBatchError(null);

    const preview = parseBatchRecipientList(batchRecipientsText);
    const intentError = validateBatchIntent({
      recipientCount: preview.recipients.length,
      intervalSeconds: batchIntervalSeconds,
      startAt: batchValue.instant,
      now: new Date(),
    });
    if (intentError) {
      setBatchError(batchErrorMessage(intentError));
      return;
    }
    const attachmentGate = batchAttachmentGate(draftRef.current.attachments.length);
    if (attachmentGate) {
      setBatchError(attachmentGate);
      return;
    }
    if (status === "conflict") {
      setBatchError(batchErrorMessage("conflict"));
      return;
    }

    setBatchCreating(true);
    try {
      const saveFailedMessage =
        "This draft could not be saved. Resolve any conflict or connection error, then try again.";
      const startSequence = editSeqRef.current;
      const saved = await saveNow();
      if (!saved) {
        setBatchError(saveFailedMessage);
        return;
      }
      if (editSeqRef.current !== startSequence) {
        // A keystroke landed while the save was in flight; use the latest
        // version rather than the earlier snapshot.
        const latest = await saveNow();
        if (!latest) {
          setBatchError(saveFailedMessage);
          return;
        }
      }

      const latestRecipients = parseBatchRecipientList(batchRecipientsText).recipients;
      const { localDate, localTime } = batchWallClockParts(batchValue.instant, batchValue.timeZone);
      const idempotencyKey = batchIdempotencyKey(batchKeyRef.current, () => crypto.randomUUID());
      batchKeyRef.current = idempotencyKey;

      const response = await fetch("/api/mail/batches", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          draftId: draftRef.current.id,
          version: draftRef.current.version,
          idempotencyKey,
          timeZone: batchValue.timeZone,
          localDate,
          localTime,
          intervalSeconds: batchIntervalSeconds,
          recipients: batchRecipientPayload(latestRecipients),
          acknowledgeDailyOverflow: batchOverflowAcknowledged,
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        ok: boolean;
        batchId?: string;
        total?: number;
        startAtUtc?: string;
        lastSendAtUtc?: string;
        error?: string;
      } | null;

      if (
        !response.ok ||
        !payload?.ok ||
        typeof payload.total !== "number" ||
        !payload.startAtUtc
      ) {
        const code = payload?.error ?? null;
        // Only forget the key when the server proved no batch exists. Network
        // and unknown outcomes keep it so a retry cannot create a second one.
        if (!retainBatchKey(code)) batchKeyRef.current = null;
        if (code === "step-up-required") {
          // Nothing was created. The confirmation dialog reveals the step-up
          // form and retries with the same idempotency key.
          setBatchStepUpRequired(true);
          setStepUpError(null);
          return;
        }
        if (code === "daily-cap-confirmation") {
          // The fresh server count overflowed; the owner must acknowledge.
          setBatchServerOverflow(true);
          setBatchOverflowAcknowledged(false);
        }
        setBatchError(batchErrorMessage(code));
        return;
      }

      batchKeyRef.current = null;
      clearRecovery(draftRef.current.id);
      setBatchOpen(false);
      setConfirmBatchOpen(false);
      setBatchStepUpRequired(false);
      setBatchOverflowAcknowledged(false);
      setBatchServerOverflow(false);
      const startAt = new Date(payload.startAtUtc);
      // Use the server's final instant so a replayed batch shows its original
      // schedule even if the dialog values changed after a lost response.
      const lastAt = payload.lastSendAtUtc ? new Date(payload.lastSendAtUtc) : startAt;
      toast({
        title:
          payload.total === 1
            ? "1 message scheduled"
            : `${String(payload.total)} messages scheduled`,
        description: `First message ${formatDateTime(startAt, {
          timeZone: batchValue.timeZone,
          hourCycle: bootstrap.hourCycle,
          locale: bootstrap.locale,
        })}; last at ${formatTime(lastAt, {
          timeZone: batchValue.timeZone,
          hourCycle: bootstrap.hourCycle,
          locale: bootstrap.locale,
        })}.`,
        tone: "success",
      });
      await onBatchCreated();
    } catch {
      setBatchError(
        "Could not reach the server. Your draft is saved and the batch was not confirmed. Retrying will not create a duplicate.",
      );
    } finally {
      setBatchCreating(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    // The schedule and batch dialogs own their keys. In particular,
    // Cmd/Ctrl+Enter must send now only from the composer, never from either
    // dialog flow.
    if (scheduleOpen || batchOpen) return;
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void handleSend();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void saveNow();
      return;
    }
    if (event.key === "Escape") {
      const target = event.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
      event.preventDefault();
      void handleMinimize();
    }
  }

  const togglePlainMode = useCallback(() => {
    if (!plainMode) {
      const text = editorRef.current?.getText() ?? draftRef.current.bodyText;
      setPlainText(text);
      mutate({ bodyText: text, bodyHtml: plainTextToHtml(text) });
      setPlainMode(true);
      return;
    }
    const html = plainTextToHtml(plainText);
    setPlainMode(false);
    mutate({ bodyHtml: html, bodyText: plainText });
    window.requestAnimationFrame(() => {
      editorRef.current?.setHtml(html);
      editorRef.current?.focus();
    });
  }, [plainMode, plainText, mutate]);

  function insertTemplate(template: ComposeTemplate): void {
    if (plainMode) {
      const nextText = `${plainText}${plainText ? "\n\n" : ""}${template.bodyText ?? ""}`;
      setPlainText(nextText);
      mutate({ bodyText: nextText, bodyHtml: plainTextToHtml(nextText) });
    } else {
      editorRef.current?.insertHtml(template.bodyHtml);
    }
    if (!draftRef.current.subject.trim() && template.subject) {
      mutate({ subject: template.subject });
    }
  }

  const statusLabel =
    status === "saving"
      ? "Saving…"
      : status === "dirty"
        ? "Unsaved"
        : status === "error"
          ? "Not saved"
          : status === "conflict"
            ? "Conflict"
            : "Saved";

  const scheduleMinDate = dateKeyInZone(scheduleNow, scheduleValue.timeZone);
  const scheduleMaxDate = dateKeyInZone(
    new Date(scheduleNow.getTime() + MAX_SCHEDULE_AHEAD_MS),
    scheduleValue.timeZone,
  );
  const scheduleSummary = formatDateTime(scheduleValue.instant, {
    timeZone: scheduleValue.timeZone,
    hourCycle: bootstrap.hourCycle,
    locale: bootstrap.locale,
  });
  const batchMinDate = dateKeyInZone(batchNow, batchValue.timeZone);
  const batchMaxDate = dateKeyInZone(
    new Date(batchNow.getTime() + MAX_SCHEDULE_AHEAD_MS),
    batchValue.timeZone,
  );
  const batchStartLabel = formatDateTime(batchValue.instant, {
    timeZone: batchValue.timeZone,
    hourCycle: bootstrap.hourCycle,
    locale: bootstrap.locale,
  });
  const batchEndLabel = formatTime(batchSummary.lastAt, {
    timeZone: batchValue.timeZone,
    hourCycle: bootstrap.hourCycle,
    locale: bootstrap.locale,
  });
  const batchAccountLabel = account ? `${account.displayName} <${account.address}>` : "Unavailable";

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      onFocus={onActivate}
      onKeyDown={onKeyDown}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onPasteCapture={onPasteCapture}
      className={cn(
        "pointer-events-auto flex flex-col overflow-hidden border border-border bg-surface text-foreground shadow-xl",
        "animate-[dialog-in_var(--motion-base)_var(--ease-out)]",
        fullscreen
          ? "fixed inset-0 z-[var(--z-modal)] h-dvh w-full rounded-none"
          : "fixed inset-0 z-[var(--z-overlay)] h-dvh w-full rounded-none sm:inset-auto sm:bottom-5 sm:right-5 sm:h-[min(42rem,calc(100dvh-2.5rem))] sm:w-[min(46rem,calc(100vw-2.5rem))] sm:rounded-xl",
        !active && "hidden",
      )}
    >
      {dragActive && !uploading && !sending && removingAttachmentId === null ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 border-2 border-dashed border-accent bg-surface/95 px-6 text-center backdrop-blur-sm"
        >
          <Icon name="paperclip" size={30} className="text-accent" />
          <p className="text-sm font-semibold text-foreground">Drop files to attach</p>
          <p className="text-xs text-muted-foreground">
            Up to 8 files, 10 MB each and 20 MB total.
          </p>
        </div>
      ) : null}
      <header className="flex items-center gap-2 border-b border-border bg-surface-2 px-3 py-2">
        <span
          aria-hidden="true"
          className="size-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: account?.iconColor ?? "var(--accent)" }}
        />
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold">
          {draft.subject.trim() || "New message"}
        </h2>
        <span
          aria-live="polite"
          className={cn(
            "hidden items-center gap-1 text-2xs sm:inline-flex",
            status === "error" || status === "conflict" ? "text-danger" : "text-muted-foreground",
          )}
        >
          {status === "saving" ? <Spinner className="size-3" /> : null}
          {status === "error" || status === "conflict" ? (
            <Icon name="alert-circle" size={12} />
          ) : status === "saved" ? (
            <Icon name="check-circle" size={12} />
          ) : null}
          {statusLabel}
        </span>
        <IconButton
          label="Minimise composer"
          size="sm"
          onClick={() => {
            void handleMinimize();
          }}
        >
          <Icon name="minus" size={15} />
        </IconButton>
        <IconButton
          label={fullscreen ? "Exit full screen" : "Full screen"}
          size="sm"
          aria-pressed={fullscreen}
          onClick={() => {
            setFullscreen((current) => !current);
          }}
        >
          <Icon name={fullscreen ? "minus" : "monitor"} size={15} />
        </IconButton>
        <IconButton
          label="Close and save draft"
          size="sm"
          onClick={() => {
            void handleClose();
          }}
        >
          <Icon name="x" size={16} />
        </IconButton>
      </header>

      {conflict ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 border-b border-danger/30 bg-danger-soft px-4 py-2 text-xs text-danger"
        >
          <span className="min-w-0 flex-1">
            This draft was changed in another window. Choose which copy to keep.
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              const next = { ...draftRef.current, version: conflict.version };
              draftRef.current = next;
              setDraft(next);
              setConflict(null);
              setStatus("dirty");
            }}
          >
            Keep mine
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              const fields = fieldsOf(conflict);
              draftRef.current = { ...conflict };
              setDraft(conflict);
              setPlainText(fields.bodyText);
              setConflict(null);
              setStatus("saved");
              setEditorKey((current) => current + 1);
            }}
          >
            Reload theirs
          </Button>
        </div>
      ) : null}

      {recovery ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-b border-warning/30 bg-warning-soft px-4 py-2 text-xs text-warning"
        >
          <span className="min-w-0 flex-1">Unsaved changes from your last session were found.</span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              applyFields(recovery.fields);
              setPlainText(recovery.fields.bodyText);
              setRecovery(null);
              setEditorKey((current) => current + 1);
            }}
          >
            Restore
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              clearRecovery(draft.id);
              setRecovery(null);
            }}
          >
            Discard
          </Button>
        </div>
      ) : null}

      {!account ? (
        <p
          role="alert"
          className="border-b border-danger/30 bg-danger-soft px-4 py-2 text-xs text-danger"
        >
          This draft&apos;s account is no longer connected. You can copy the text or discard it.
        </p>
      ) : null}

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="border-b border-border px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="w-10 shrink-0 text-xs font-medium text-muted-foreground">From</span>
            {account && account.aliases.length > 0 ? (
              <Select
                value={draft.fromAliasId ?? "primary"}
                onValueChange={(value) => {
                  mutate({ fromAliasId: value === "primary" ? null : value });
                }}
                options={fromOptions}
                label="From"
                className="min-w-0 flex-1"
              />
            ) : (
              <span className="min-w-0 truncate rounded-md px-1 py-1.5 text-sm text-foreground">
                {account ? `${account.displayName} <${account.address}>` : "Unavailable"}
              </span>
            )}
          </div>
        </div>

        <div className="space-y-1 border-b border-border px-3 py-2">
          <RecipientField
            label="To"
            value={draft.to}
            focusOnMount
            taken={[...draft.cc, ...draft.bcc].map((recipient) => recipient.address)}
            onChange={(to) => {
              mutate({ to });
            }}
          />
          {ccVisible ? (
            <RecipientField
              label="Cc"
              value={draft.cc}
              taken={[...draft.to, ...draft.bcc].map((recipient) => recipient.address)}
              onChange={(cc) => {
                mutate({ cc });
              }}
            />
          ) : null}
          {bccVisible ? (
            <RecipientField
              label="Bcc"
              value={draft.bcc}
              taken={[...draft.to, ...draft.cc].map((recipient) => recipient.address)}
              onChange={(bcc) => {
                mutate({ bcc });
              }}
            />
          ) : null}
          <div className="ms-12 flex items-center gap-1 pt-0.5">
            {!ccVisible ? (
              <button
                type="button"
                onClick={() => {
                  setCcVisible(true);
                }}
                className="rounded-sm px-1.5 py-1 text-2xs font-medium text-muted-foreground hover:bg-surface-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
              >
                Cc
              </button>
            ) : null}
            {!bccVisible ? (
              <button
                type="button"
                onClick={() => {
                  setBccVisible(true);
                }}
                className="rounded-sm px-1.5 py-1 text-2xs font-medium text-muted-foreground hover:bg-surface-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
              >
                Bcc
              </button>
            ) : null}
          </div>
        </div>

        <div className="border-b border-border px-5 py-2">
          <label htmlFor={subjectId} className="sr-only">
            Subject
          </label>
          <input
            id={subjectId}
            value={draft.subject}
            onChange={(event) => {
              mutate({ subject: event.target.value });
            }}
            placeholder="Subject"
            autoComplete="off"
            aria-describedby={draft.subject.length > 800 ? `${subjectId}-count` : undefined}
            className="h-9 w-full bg-transparent text-base font-medium text-foreground outline-none placeholder:font-normal placeholder:text-muted-foreground"
          />
          {draft.subject.length > 800 ? (
            <p id={`${subjectId}-count`} className="text-2xs text-warning">
              {draft.subject.length > 900
                ? `${String(draft.subject.length - 900)} characters too many`
                : `${String(900 - draft.subject.length)} characters left`}
            </p>
          ) : null}
        </div>

        {draft.attachments.length > 0 ? (
          <ul aria-label="Attachments" className="space-y-1 border-b border-border px-5 py-2">
            {draft.attachments.map((attachment) => (
              <li
                key={attachment.id}
                className="flex items-center gap-2 rounded-md bg-surface-2 px-2 py-1.5 text-xs"
              >
                <Icon name="paperclip" size={13} className="shrink-0 text-muted-foreground" />
                <span
                  className="min-w-0 flex-1 truncate text-foreground"
                  title={attachment.filename}
                >
                  {attachment.filename}
                </span>
                <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                  {formatFileSize(attachment.sizeBytes)}
                </span>
                <IconButton
                  label={`Remove ${attachment.filename}`}
                  size="sm"
                  loading={removingAttachmentId === attachment.id}
                  disabled={removingAttachmentId !== null}
                  onClick={() => {
                    void removeAttachment(attachment);
                  }}
                >
                  <Icon name="x" size={13} />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : null}

        <ComposeEditor
          key={editorKey}
          ref={editorRef}
          initialHtml={draft.bodyHtml}
          signatureHtml={signature?.bodyHtml}
          plainMode={plainMode}
          plainText={plainText}
          onPlainTextChange={(text) => {
            setPlainText(text);
            mutate({ bodyText: text, bodyHtml: plainTextToHtml(text) });
          }}
          onChange={(html, text) => {
            mutate({ bodyHtml: html, bodyText: text });
          }}
        />
      </div>

      {attachmentError ? (
        <p
          role="alert"
          className="border-t border-danger/30 bg-danger-soft px-4 py-2 text-xs text-danger"
        >
          {attachmentError}
        </p>
      ) : null}

      {saveError ? (
        <p
          role="alert"
          className="border-t border-danger/30 bg-danger-soft px-4 py-2 text-xs text-danger"
        >
          {saveError}{" "}
          <button
            type="button"
            onClick={() => {
              void saveNow();
            }}
            className="font-semibold underline underline-offset-2"
          >
            Retry
          </button>
        </p>
      ) : null}

      {sendError ? (
        <p
          role="alert"
          className="border-t border-danger/30 bg-danger-soft px-4 py-2 text-xs text-danger"
        >
          {sendError}
        </p>
      ) : null}

      <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-surface-2 px-3 py-2">
        <div className="me-auto flex flex-wrap items-center gap-1">
          <button
            type="button"
            disabled={uploading}
            aria-busy={uploading || undefined}
            onClick={() => {
              fileInputRef.current?.click();
            }}
            className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)] disabled:cursor-not-allowed disabled:opacity-55"
          >
            {uploading ? <Spinner className="size-3.5" /> : <Icon name="paperclip" size={14} />}
            Attach files
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            aria-label="Choose files to attach"
            className="sr-only"
            onChange={(event) => {
              void handleFileInput(event);
            }}
          />

          <Popover
            trigger={
              <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
                <Icon name="copy" size={14} />
                Template
              </span>
            }
            triggerLabel="Insert template"
            triggerClassName="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground"
            align="end"
            side="top"
          >
            {(close) =>
              bootstrap.templates.length > 0 ? (
                <div className="grid w-64 gap-0.5">
                  {bootstrap.templates.map((template) => (
                    <button
                      key={template.id}
                      type="button"
                      onClick={() => {
                        insertTemplate(template);
                        close();
                      }}
                      className="rounded-sm px-2 py-1.5 text-left text-sm hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none"
                    >
                      <span className="block truncate font-medium text-foreground">
                        {template.name}
                      </span>
                      {template.subject ? (
                        <span className="block truncate text-2xs text-muted-foreground">
                          {template.subject}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="w-56 px-2 py-1.5 text-xs text-muted-foreground">
                  No templates yet. Create one in Settings → Templates.
                </p>
              )
            }
          </Popover>

          <button
            type="button"
            aria-pressed={plainMode}
            onClick={togglePlainMode}
            className={cn(
              "inline-flex h-8 items-center rounded-md px-2 text-xs font-medium transition-colors",
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
              plainMode
                ? "bg-accent-soft text-accent"
                : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
            )}
          >
            Plain text
          </button>

          <button
            type="button"
            onClick={() => {
              setConfirmDiscard(true);
            }}
            className="inline-flex h-8 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-danger-soft hover:text-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
          >
            Discard
          </button>
        </div>

        <Button
          variant="secondary"
          size="sm"
          loading={scheduling}
          disabled={sending || batchCreating || uploading || removingAttachmentId !== null}
          onClick={openScheduleDialog}
          leadingIcon={<Icon name="clock" size={14} />}
        >
          Send later
        </Button>

        <Button
          variant="secondary"
          size="sm"
          loading={batchCreating}
          disabled={sending || scheduling || uploading || removingAttachmentId !== null}
          onClick={openBatchDialog}
          leadingIcon={<Icon name="mail" size={14} />}
        >
          Send as batch
        </Button>

        <Button
          variant="primary"
          size="sm"
          loading={sending}
          disabled={scheduling || batchCreating || uploading || removingAttachmentId !== null}
          onClick={() => {
            void handleSend();
          }}
          leadingIcon={<Icon name="send" size={14} />}
        >
          Send
        </Button>
      </footer>

      <Dialog
        open={pendingWarnings !== null}
        onOpenChange={(open) => {
          if (!open) setPendingWarnings(null);
        }}
        title="Review before sending"
        description="Fix anything that looks wrong, or send the message anyway."
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setPendingWarnings(null);
              }}
            >
              Go back
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                sendApprovedRef.current = true;
                setPendingWarnings(null);
                void handleSend();
              }}
            >
              Send anyway
            </Button>
          </>
        }
      >
        <ul aria-label="Send warnings" className="space-y-2">
          {(pendingWarnings ?? []).map((warning) => (
            <li key={warning} className="flex items-start gap-2">
              <Icon name="alert-circle" size={15} className="mt-0.5 shrink-0 text-warning" />
              <span className="text-sm text-foreground">{SEND_WARNING_COPY[warning]}</span>
            </li>
          ))}
        </ul>
      </Dialog>

      <Dialog
        open={scheduleOpen}
        onOpenChange={(open) => {
          if (!open && !scheduling) {
            setScheduleOpen(false);
            setScheduleError(null);
          }
        }}
        title="Send later"
        description="Choose when this message should be delivered. Times use the selected time zone."
        dismissible={!scheduling}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={scheduling}
              onClick={() => {
                setScheduleOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={scheduling}
              onClick={() => {
                void handleSchedule();
              }}
            >
              Schedule send
            </Button>
          </>
        }
      >
        <DateTimePicker
          value={scheduleValue}
          onChange={(next) => {
            setScheduleValue(next);
            setScheduleError(null);
          }}
          hour12={bootstrap.hourCycle === 12}
          minuteStep={5}
          minDate={scheduleMinDate}
          maxDate={scheduleMaxDate}
          now={scheduleNow}
        />
        <p aria-live="polite" className="mt-4 text-sm text-muted-foreground">
          Scheduled for <span className="font-medium text-foreground">{scheduleSummary}</span> (
          {scheduleValue.timeZone})
        </p>
        {scheduleError ? (
          <p role="alert" className="mt-2 text-sm text-danger">
            {scheduleError}
          </p>
        ) : null}
      </Dialog>

      <Dialog
        open={batchOpen}
        onOpenChange={(open) => {
          if (!open && !batchCreating) {
            setBatchOpen(false);
            setBatchError(null);
          }
        }}
        title="Send as batch"
        description="Save this message as a template and send a private copy to each recipient. No one sees another recipient's address."
        dismissible={!batchCreating}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={batchCreating}
              onClick={() => {
                setBatchOpen(false);
                setBatchError(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={batchCreating}
              disabled={
                batchPaused ||
                batchAttachmentWarning !== null ||
                batchPreview.recipients.length === 0 ||
                batchPreview.recipients.length > MAX_BATCH_RECIPIENTS
              }
              onClick={openConfirmBatchDialog}
            >
              Review batch
            </Button>
          </>
        }
      >
        <fieldset
          disabled={batchCreating}
          aria-busy={batchCreating || undefined}
          aria-label="Batch details"
          className="min-w-0 space-y-5"
        >
          {batchPaused ? (
            <p
              role="status"
              className="rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-warning"
            >
              {batchPausedMessage}
            </p>
          ) : null}

          {batchAttachmentWarning ? (
            <div
              role="alert"
              className="rounded-md border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
            >
              <p className="font-semibold">Remove attachments before creating this batch</p>
              <p className="mt-1 leading-5">{batchAttachmentWarning}</p>
              <ul
                aria-label="Attachments that must be removed"
                className="mt-1.5 list-disc space-y-0.5 ps-4"
              >
                {draft.attachments.map((attachment) => (
                  <li key={attachment.id} className="break-words font-medium">
                    {attachment.filename}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div>
            <label htmlFor={batchRecipientsId} className="text-sm font-medium">
              Recipients
            </label>
            <p id={batchRecipientsHelpId} className="mt-1 text-xs text-muted-foreground">
              Paste addresses separated by commas, semicolons or new lines. Names are optional, for
              example Grace Hopper &lt;grace@example.com&gt;.
            </p>
            <textarea
              id={batchRecipientsId}
              value={batchRecipientsText}
              onChange={(event) => {
                setBatchRecipientsText(event.target.value);
                setBatchError(null);
              }}
              rows={3}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={batchRecipientsHelpId}
              aria-invalid={
                batchPreview.recipients.length === 0 && batchRecipientsText.trim() !== ""
              }
              placeholder={"ada@example.com, Grace <grace@example.com>\ngrace@example.com"}
              className="mt-2 w-full resize-y rounded-md border border-border bg-surface px-3 py-2 text-sm text-foreground shadow-xs outline-none placeholder:text-muted-foreground focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]"
            />
            <div className="mt-2 space-y-1 text-xs" aria-live="polite">
              <p
                className={
                  batchPreview.recipients.length === 0 ? "text-danger" : "text-muted-foreground"
                }
              >
                {batchPreview.recipients.length === 1
                  ? "1 valid recipient"
                  : `${String(batchPreview.recipients.length)} valid recipients`}
                {batchPreview.duplicateCount > 0
                  ? ` · ${String(batchPreview.duplicateCount)} duplicate ${
                      batchPreview.duplicateCount === 1 ? "address" : "addresses"
                    } removed`
                  : ""}
              </p>
              {batchPreview.recipients.length === 0 && batchRecipientsText.trim() !== "" ? (
                <p role="alert" className="text-danger">
                  At least one valid recipient is required.
                </p>
              ) : null}
              {batchPreview.recipients.length > MAX_BATCH_RECIPIENTS ? (
                <p role="alert" className="text-danger">
                  A batch can include at most {String(MAX_BATCH_RECIPIENTS)} recipients. Split this
                  list into smaller batches.
                </p>
              ) : null}
              {batchPreview.invalid.length > 0 ? (
                <p className="break-words text-warning">
                  {batchPreview.invalid.length === 1
                    ? "1 entry could not be read: "
                    : `${String(batchPreview.invalid.length)} entries could not be read: `}
                  <span className="font-medium">
                    {batchPreview.invalid.slice(0, 4).join(", ")}
                    {batchPreview.invalid.length > 4
                      ? `, +${String(batchPreview.invalid.length - 4)} more`
                      : ""}
                  </span>
                </p>
              ) : null}
              {batchPreview.recipients.length > 0 ? (
                <p className="break-words text-muted-foreground">
                  After removing duplicates:{" "}
                  {batchPreview.recipients
                    .slice(0, 4)
                    .map((recipient) => formatRecipient(recipient))
                    .join(", ")}
                  {batchPreview.recipients.length > 4
                    ? `, +${String(batchPreview.recipients.length - 4)} more`
                    : ""}
                </p>
              ) : null}
            </div>
          </div>

          <div>
            <p className="mb-1.5 text-sm font-medium">Start time</p>
            <DateTimePicker
              value={batchValue}
              onChange={(next) => {
                setBatchValue(next);
                setBatchError(null);
              }}
              hour12={bootstrap.hourCycle === 12}
              minuteStep={5}
              minDate={batchMinDate}
              maxDate={batchMaxDate}
              now={batchNow}
            />
          </div>

          <div>
            <label
              className="mb-1.5 block text-sm font-medium"
              htmlFor={`${batchRecipientsId}-spacing`}
            >
              Spacing between messages
            </label>
            <Select
              id={`${batchRecipientsId}-spacing`}
              value={String(batchIntervalSeconds)}
              onValueChange={(value) => {
                setBatchIntervalSeconds(Number(value));
                setBatchError(null);
              }}
              options={batchIntervalChoices}
              label="Spacing between messages"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              A shorter spacing sends faster. Provider rate limits still apply.
            </p>
          </div>

          <div className="rounded-lg border border-border bg-surface-2 px-3 py-3">
            <p className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              Batch summary
            </p>
            <p aria-live="polite" className="mt-1 text-sm font-medium text-foreground">
              {batchSummary.summary}
            </p>
            <p className="mt-2 text-xs text-muted-foreground">
              Each recipient gets a private copy. Your saved draft is used as the template and is
              removed from Drafts after the batch is created.
            </p>
          </div>

          {batchError && !batchPaused ? (
            <p role="alert" className="text-sm text-danger">
              {batchError}
            </p>
          ) : null}
        </fieldset>
      </Dialog>

      <Dialog
        open={confirmBatchOpen}
        onOpenChange={(open) => {
          if (!open && !batchCreating && !stepUpBusy) {
            setConfirmBatchOpen(false);
            setBatchError(null);
            setStepUpError(null);
          }
        }}
        title="Confirm batch"
        description="Review the batch, then create it. Each recipient gets a private copy."
        dismissible={!batchCreating && !stepUpBusy}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={batchCreating || stepUpBusy}
              onClick={() => {
                setConfirmBatchOpen(false);
                setBatchError(null);
                setStepUpError(null);
              }}
            >
              Back
            </Button>
            <Button
              variant="primary"
              loading={batchCreating}
              disabled={
                batchPaused ||
                (!batchOverflowAcknowledged && batchOverflow) ||
                (batchNeedsStepUp && batchStepUpRequired)
              }
              onClick={() => {
                void handleCreateBatch();
              }}
            >
              Create batch
            </Button>
          </>
        }
      >
        <dl className="space-y-2 text-sm">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">Messages</dt>
            <dd className="font-medium tabular-nums text-foreground">{batchSummary.total}</dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">Sending from</dt>
            <dd className="min-w-0 truncate font-medium text-foreground" title={batchAccountLabel}>
              {batchAccountLabel}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">Start</dt>
            <dd className="text-foreground">{batchStartLabel}</dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">End</dt>
            <dd className="text-foreground">{batchEndLabel}</dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">Spacing</dt>
            <dd className="text-foreground">{batchSummary.rate}</dd>
          </div>
          {account ? (
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">Daily quota</dt>
              <dd className="text-foreground">
                {batchQuota.sameDay
                  ? `${String(batchQuota.sentCount)} of ${String(batchQuota.cap)} used today (UTC)`
                  : `${String(batchQuota.cap)} per day available on the start date (UTC)`}
              </dd>
            </div>
          ) : null}
        </dl>

        {batchOverflow ? (
          <div
            role="alert"
            className="mt-4 rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning"
          >
            <p className="font-semibold">This batch exceeds today&apos;s remaining daily limit</p>
            <p className="mt-1 leading-5">
              {batchQuota.overflow
                ? batchQuotaOverflowMessage(batchQuota)
                : "The account's remaining daily limit is lower than this batch. The remainder will continue on the next UTC day."}
            </p>
            <label className="mt-2 flex items-start gap-2">
              <input
                type="checkbox"
                checked={batchOverflowAcknowledged}
                disabled={batchCreating}
                onChange={(event) => {
                  setBatchOverflowAcknowledged(event.target.checked);
                  setBatchError(null);
                }}
                className="mt-0.5 size-4 shrink-0 rounded border-border"
              />
              <span>Continue the remainder on the next UTC day</span>
            </label>
          </div>
        ) : null}

        {batchStepUpRequired ? (
          <div className="mt-4 rounded-md border border-border bg-surface-2 px-3 py-3">
            <p className="text-sm font-semibold text-foreground">Verify it is you</p>
            <p className="mt-1 text-xs text-muted-foreground">
              A batch of this size needs a fresh security check before it is created.
            </p>
            {stepUpChallenge ? (
              <form
                className="mt-3 space-y-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void completeBatchStepUp();
                }}
              >
                <label
                  className="block text-xs font-medium text-muted-foreground"
                  htmlFor={`${batchRecipientsId}-step-up-code`}
                >
                  Authentication code
                </label>
                <input
                  id={`${batchRecipientsId}-step-up-code`}
                  value={stepUpCode}
                  onChange={(event) => {
                    setStepUpCode(event.target.value);
                    setStepUpError(null);
                  }}
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  disabled={stepUpBusy}
                  className="h-9 w-full rounded-md border border-border bg-surface px-3 text-sm text-foreground outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]"
                />
                <Button type="submit" variant="primary" size="sm" loading={stepUpBusy}>
                  Confirm and create
                </Button>
              </form>
            ) : (
              <form
                className="mt-3 space-y-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void beginBatchStepUp();
                }}
              >
                <label
                  className="block text-xs font-medium text-muted-foreground"
                  htmlFor={`${batchRecipientsId}-step-up-password`}
                >
                  Your password
                </label>
                <input
                  id={`${batchRecipientsId}-step-up-password`}
                  type="password"
                  value={stepUpPassword}
                  onChange={(event) => {
                    setStepUpPassword(event.target.value);
                    setStepUpError(null);
                  }}
                  autoComplete="current-password"
                  disabled={stepUpBusy}
                  className="h-9 w-full rounded-md border border-border bg-surface px-3 text-sm text-foreground outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]"
                />
                <Button type="submit" variant="primary" size="sm" loading={stepUpBusy}>
                  Continue
                </Button>
              </form>
            )}
          </div>
        ) : null}

        {batchError ? (
          <p role="alert" className="mt-3 text-sm text-danger">
            {batchError}
          </p>
        ) : null}
        {stepUpError ? (
          <p role="alert" className="mt-2 text-sm text-danger">
            {stepUpError}
          </p>
        ) : null}
      </Dialog>

      <Dialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard this draft?"
        description="This removes the saved draft from this device. It cannot be undone."
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setConfirmDiscard(false);
              }}
            >
              Keep draft
            </Button>
            <Button
              variant="danger"
              loading={discarding}
              onClick={() => {
                void handleDiscard();
              }}
            >
              Discard
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted-foreground">
          {draft.subject.trim() || "Untitled message"}
        </p>
      </Dialog>
    </div>
  );
}
