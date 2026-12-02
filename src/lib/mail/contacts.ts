/** Shared limits and types for recipient suggestions. */

export const MAX_CONTACT_QUERY_CHARS = 120;
export const MAX_CONTACT_SUGGESTIONS = 8;

export interface ContactSuggestion {
  address: string;
  name: string | null;
}
