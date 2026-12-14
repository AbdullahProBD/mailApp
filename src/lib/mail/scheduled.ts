/**
 * Client-safe shape of one active scheduled send in the `/scheduled` list.
 *
 * The API intentionally exposes only what the list renders: no draft body,
 * attachment bytes or provider data. Recipients are plain addresses collected
 * from To, Cc and Bcc by the server.
 */

export const ACTIVE_SCHEDULED_STATES = ["scheduled", "sending"] as const;
export type ActiveScheduledState = (typeof ACTIVE_SCHEDULED_STATES)[number];

export interface ScheduledSendItem {
  id: string;
  state: ActiveScheduledState;
  /**
   * The internal draft this queue row owns. Used only to open the composer
   * after cancelling for an edit; never expose draft content through it.
   */
  draftId: string;
  /** UTC instant serialised as ISO 8601. */
  sendAtUtc: string;
  /** The IANA zone chosen when the send was scheduled. */
  timeZone: string;
  /** Set when the row is too overdue to auto-send and awaits confirmation. */
  heldAt: string | null;
  subject: string;
  recipients: string[];
  accountName: string;
  accountAddress: string;
  accountColor: string | null;
}

/** A compact recipient summary; the full list stays in the accessible title. */
export function summarizeRecipients(recipients: readonly string[], limit = 3): string {
  if (recipients.length === 0) return "No recipients";
  const shown = recipients.slice(0, Math.max(limit, 1));
  const remaining = recipients.length - shown.length;
  return remaining > 0 ? `${shown.join(", ")} +${String(remaining)} more` : shown.join(", ");
}
