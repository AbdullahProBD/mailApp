"use client";

import { useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useCompose } from "@/features/compose/compose-provider";

type ComposeMode = "reply" | "reply-all" | "forward" | "edit";

const ERROR_MESSAGES: Record<string, string> = {
  "not-found": "This conversation no longer exists.",
  "account-unavailable": "This account is not available for this action.",
  unsupported: "This account cannot load the original message.",
  "body-unavailable": "The original message could not be quoted, but you can still continue.",
  invalid: "Could not prepare this message.",
};

interface DraftResponse {
  ok: boolean;
  draftId?: string;
  error?: string;
}

async function createDraft(messageId: string, mode: ComposeMode): Promise<string> {
  const endpoint = mode === "forward" ? "forward" : mode === "edit" ? "edit" : "reply";
  const sendsMode = mode === "reply" || mode === "reply-all";
  const response = await fetch(`/api/mail/messages/${messageId}/${endpoint}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      ...(sendsMode ? { "content-type": "application/json" } : {}),
    },
    ...(sendsMode ? { body: JSON.stringify({ mode }) } : {}),
  });
  const payload = (await response.json().catch(() => null)) as DraftResponse | null;
  if (!response.ok || !payload?.ok || !payload.draftId) {
    throw new Error(payload?.error ?? "request-failed");
  }
  return payload.draftId;
}

interface ReaderReplyActionsProps {
  messageId: string;
  /** The latest message was sent from one of the owner's addresses. */
  canEditAsNew: boolean;
}

/** Reader header actions that create reply, reply-all, forward or edit drafts. */
export function ReaderReplyActions({ messageId, canEditAsNew }: ReaderReplyActionsProps) {
  const { canCompose, openDraft } = useCompose();
  const { toast } = useToast();
  const [busy, setBusy] = useState<ComposeMode | null>(null);

  async function start(mode: ComposeMode): Promise<void> {
    if (busy) return;
    setBusy(mode);
    try {
      await openDraft(await createDraft(messageId, mode));
    } catch (error) {
      const code = error instanceof Error ? error.message : "request-failed";
      const title =
        mode === "forward"
          ? "Could not start a forward"
          : mode === "edit"
            ? "Could not start editing"
            : "Could not start a reply";
      toast({
        title,
        description: ERROR_MESSAGES[code] ?? "Check your connection and try again.",
        tone: "danger",
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div role="group" aria-label="Message actions" className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="secondary"
        loading={busy === "reply"}
        disabled={!canCompose || busy !== null}
        title={canCompose ? "Reply to the latest message" : "Connect a mail account first"}
        leadingIcon={<Icon name="arrow-left" size={14} />}
        onClick={() => {
          void start("reply");
        }}
      >
        Reply
      </Button>
      <Button
        size="sm"
        variant="secondary"
        loading={busy === "reply-all"}
        disabled={!canCompose || busy !== null}
        title={
          canCompose ? "Reply to everyone on the latest message" : "Connect a mail account first"
        }
        leadingIcon={<Icon name="mail" size={14} />}
        onClick={() => {
          void start("reply-all");
        }}
      >
        Reply all
      </Button>
      <Button
        size="sm"
        variant="secondary"
        loading={busy === "forward"}
        disabled={!canCompose || busy !== null}
        title={canCompose ? "Forward the latest message" : "Connect a mail account first"}
        leadingIcon={<Icon name="arrow-right" size={14} />}
        onClick={() => {
          void start("forward");
        }}
      >
        Forward
      </Button>
      {canEditAsNew ? (
        <Button
          size="sm"
          variant="secondary"
          loading={busy === "edit"}
          disabled={!canCompose || busy !== null}
          title={
            canCompose ? "Open this sent message as a new draft" : "Connect a mail account first"
          }
          leadingIcon={<Icon name="edit" size={14} />}
          onClick={() => {
            void start("edit");
          }}
        >
          Edit as new
        </Button>
      ) : null}
    </div>
  );
}
