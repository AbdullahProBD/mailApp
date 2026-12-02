import "server-only";

import { desc } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { messages } from "@/lib/db/schema";
import type { ContactSuggestion } from "@/lib/mail/contacts";

/**
 * Recipient suggestions derived from synced correspondence.
 *
 * There is no address book yet. This scans a bounded slice of the most recent
 * messages, counts how often each correspondent appears in From/To/Cc, and
 * ranks by frequency then recency. The bounds keep autocomplete cheap without
 * adding a maintained contacts table.
 */

/** Only the most recent messages contribute; older contacts fade out. */
export const CONTACT_SCAN_LIMIT = 2_000;
const MAX_ADDRESS_CHARS = 320;
const MAX_NAME_CHARS = 120;

interface Candidate {
  address: string;
  name: string | null;
  count: number;
  latestAt: Date;
}

interface AddressRow {
  address?: unknown;
  name?: unknown;
}

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS);
  return name.length > 0 ? name : null;
}

function readAddresses(value: unknown): AddressRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is AddressRow => typeof entry === "object" && entry !== null);
}

export interface ListContactSuggestionsInput {
  query: string;
  /** Lowercased addresses that must never be suggested (the owner's own). */
  exclude: readonly string[];
  limit: number;
}

export async function listContactSuggestions(
  input: ListContactSuggestionsInput,
  db: DbExecutor = getDb(),
): Promise<ContactSuggestion[]> {
  const rows = await db
    .select({
      fromAddress: messages.fromAddress,
      fromName: messages.fromName,
      toAddresses: messages.toAddresses,
      ccAddresses: messages.ccAddresses,
      receivedAt: messages.receivedAt,
    })
    .from(messages)
    .orderBy(desc(messages.receivedAt))
    .limit(CONTACT_SCAN_LIMIT);

  const excluded = new Set(input.exclude.map((address) => address.trim().toLowerCase()));
  const candidates = new Map<string, Candidate>();

  const add = (address: unknown, name: unknown, at: Date): void => {
    if (typeof address !== "string") return;
    const clean = address.trim().slice(0, MAX_ADDRESS_CHARS);
    if (!clean || !clean.includes("@")) return;
    const key = clean.toLowerCase();
    if (excluded.has(key)) return;

    const existing = candidates.get(key);
    if (existing) {
      existing.count += 1;
      if (at > existing.latestAt) {
        existing.latestAt = at;
        const display = cleanName(name);
        if (display) existing.name = display;
      } else if (!existing.name) {
        existing.name = cleanName(name);
      }
      return;
    }
    candidates.set(key, {
      address: clean,
      name: cleanName(name),
      count: 1,
      latestAt: at,
    });
  };

  for (const row of rows) {
    add(row.fromAddress, row.fromName, row.receivedAt);
    for (const recipient of readAddresses(row.toAddresses)) {
      add(recipient.address, recipient.name, row.receivedAt);
    }
    for (const recipient of readAddresses(row.ccAddresses)) {
      add(recipient.address, recipient.name, row.receivedAt);
    }
  }

  const term = input.query.trim().toLowerCase();
  const limit = Math.max(1, Math.min(input.limit, 50));

  return [...candidates.values()]
    .filter((candidate) => {
      if (!term) return true;
      return (
        candidate.address.toLowerCase().includes(term) ||
        (candidate.name?.toLowerCase().includes(term) ?? false)
      );
    })
    .sort(
      (left, right) =>
        right.count - left.count ||
        right.latestAt.getTime() - left.latestAt.getTime() ||
        left.address.localeCompare(right.address),
    )
    .slice(0, limit)
    .map((candidate) => ({ address: candidate.address, name: candidate.name }));
}
