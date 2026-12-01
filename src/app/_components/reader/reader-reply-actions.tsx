"use client";

import { useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useCompose } from "@/features/compose/compose-provider";

type ReplyMode = "reply" | "reply-all";

const ERROR_MESSAGES: Record<string, string> = {
  "not-found": "This conversation no longer exists.",
  "account-unavailable": "This account is not available for replying.",
  unsupported: "This account cannot load the original message.",
  "body-unavailable": "The original message could not be quoted, but you can still reply.",
  invalid: "Could not work out a recipient for this reply.",
};

interface ReplyResponse {
  ok: boolean;
  draftId?: string;
  error?: string;
}

/** Reader header actions that create a reply draft and open the composer. */
export function ReaderReplyActions({ messageId }: { messageId: string }) {
  const { canCompose, openDraft } = useCompose();
  const { toast } = useToast();
  const [busy, setBusy] = useState<ReplyMode | null>(null);

  async function startReply(mode: ReplyMode): Promise<void> {
    if (busy) return;
    setBusy(mode);
    try {
      const response = await fetch(`/api/mail/messages/${messageId}/reply`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ mode }),
      });
      const payload = (await response.json().catch(() => null)) as ReplyResponse | null;
      if (!response.ok || !payload?.ok || !payload.draftId) {
        throw new Error(payload?.error ?? "request-failed");
      }
      await openDraft(payload.draftId);
    } catch (error) {
      const code = error instanceof Error ? error.message : "request-failed";
      toast({
        title: "Could not start a reply",
        description: ERROR_MESSAGES[code] ?? "Check your connection and try again.",
        tone: "danger",
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div role="group" aria-label="Reply actions" className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="secondary"
        loading={busy === "reply"}
        disabled={!canCompose || busy !== null}
        title={canCompose ? "Reply to the latest message" : "Connect a mail account first"}
        leadingIcon={<Icon name="arrow-left" size={14} />}
        onClick={() => {
          void startReply("reply");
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
          void startReply("reply-all");
        }}
      >
        Reply all
      </Button>
    </div>
  );
}
