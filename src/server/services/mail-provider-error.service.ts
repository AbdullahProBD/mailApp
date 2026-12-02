import "server-only";

import { SyncProviderError } from "@/lib/mail/sync";
import { SyncConfigurationError } from "@/server/services/mail-sync/imap.provider";

/**
 * Stable codes shared by the lazy reader loaders. Provider text is never
 * returned by a route; only the message built by a provider is.
 */
export type MailReaderErrorCode =
  "not-found" | "auth" | "unavailable" | "too-large" | "unsupported";

export interface MappedProviderFailure {
  code: MailReaderErrorCode;
  message: string;
}

/**
 * Maps a provider failure to a safe reader error. `SyncProviderError` already
 * carries a message written by the provider adapter, never raw API text.
 */
export function mapProviderFailure(error: unknown, fallback: string): MappedProviderFailure {
  if (error instanceof SyncConfigurationError) {
    return { code: "auth", message: error.message };
  }
  if (error instanceof SyncProviderError) {
    if (error.code === "auth") return { code: "auth", message: error.message };
    if (error.message.toLowerCase().includes("too large")) {
      return { code: "too-large", message: error.message };
    }
    return { code: "unavailable", message: error.message };
  }
  return { code: "unavailable", message: fallback };
}
