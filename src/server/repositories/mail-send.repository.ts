import "server-only";

import { eq } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { messages } from "@/lib/db/schema";

export interface ReplySourceMessage {
  id: string;
  accountId: string;
  messageIdHeader: string | null;
  referencesHeader: string[];
  subject: string | null;
  fromAddress: string;
  fromName: string | null;
}

/**
 * Loads the parent headers needed to thread a reply. Only fields that are safe
 * to build outgoing headers from are selected; bodies and credentials stay out.
 */
export async function getReplySourceMessage(
  messageId: string,
  db: DbExecutor = getDb(),
): Promise<ReplySourceMessage | null> {
  const rows = await db
    .select({
      id: messages.id,
      accountId: messages.accountId,
      messageIdHeader: messages.messageIdHeader,
      referencesHeader: messages.referencesHeader,
      subject: messages.subject,
      fromAddress: messages.fromAddress,
      fromName: messages.fromName,
    })
    .from(messages)
    .where(eq(messages.id, messageId))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.accountId,
    messageIdHeader: row.messageIdHeader ?? null,
    referencesHeader: Array.isArray(row.referencesHeader) ? row.referencesHeader : [],
    subject: row.subject ?? null,
    fromAddress: row.fromAddress,
    fromName: row.fromName ?? null,
  };
}
