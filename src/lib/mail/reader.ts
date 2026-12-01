import type { AuthenticationAssessment, AuthenticationSummary } from "@/lib/mail/authentication";
import type { RemoteImagePolicy } from "@/lib/settings/preferences";

/** JSON returned by `/api/mail/messages/[id]/body`. */
export interface ReaderBodyResponse {
  document: string;
  senderAddress: string;
  /** Heuristic iframe height in CSS pixels, already capped by the server. */
  suggestedHeight: number;
  imageCount: number;
  remoteHosts: string[];
  allowImages: boolean;
  senderAllowed: boolean;
  remoteImagePolicy: RemoteImagePolicy;
  empty: boolean;
  authentication: AuthenticationSummary;
  assessment: AuthenticationAssessment;
}

export interface ReaderBodyErrorResponse {
  ok: false;
  error: string;
  message?: string;
}

export interface ReaderMessageView {
  id: string;
  senderName: string;
  senderAddress: string;
  toLabel: string | null;
  ccLabel: string | null;
  subject: string;
  receivedLabel: string;
  receivedIso: string;
  isLatest: boolean;
  hasAttachments: boolean;
}

export interface ReaderThreadView {
  id: string;
  subject: string;
  accountName: string;
  accountAddress: string;
  accountColor: string | null;
  messageCount: number;
  isStarred: boolean;
  messages: ReaderMessageView[];
}
