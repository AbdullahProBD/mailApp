import "server-only";

import { z } from "zod";

import {
  MAX_DRAFT_BODY_CHARS,
  MAX_DRAFT_SUBJECT_CHARS,
  type DraftRecipient,
} from "@/lib/mail/compose";
import { cleanQuoteName, textToQuoteHtml, truncateQuoteText } from "@/lib/mail/quote";
import { htmlToPlainText, sanitizeOutboundHtml } from "@/lib/mail/sanitize";

/**
 * Edit-as-new derivation.
 *
 * A message the owner sent can be opened as a fresh, unthreaded draft. The
 * original recipients, subject and body are copied without a reply quote or a
 * forward banner, so the result reads like the message before it was sent.
 * Everything here is deterministic and side-effect free.
 */

export interface EditAddress {
  address: string;
  name: string | null;
}

export interface EditAliasAddress {
  id: string;
  address: string;
  displayName?: string | null;
}

export interface EditOwnerAddresses {
  accountAddress: string;
  aliases: readonly Pick<EditAliasAddress, "address">[];
  ownerEmail: string | null;
}

export interface EditRecipientSource extends EditOwnerAddresses {
  to: readonly EditAddress[];
  cc: readonly EditAddress[];
}

export interface EditRecipients {
  to: DraftRecipient[];
  cc: DraftRecipient[];
}

export interface EditBodyInput {
  /** Raw body from the encrypted cache or the provider. */
  html: string | null;
  text: string | null;
}

export interface EditBody {
  bodyHtml: string;
  bodyText: string;
}

/** Lower-cases and validates one address without leaking it in an error. */
export function normalizeMailAddress(value: string | null | undefined): string | null {
  const address = (value ?? "").trim().toLowerCase();
  if (!address || !z.email().safeParse(address).success) return null;
  return address;
}

/**
 * Every address the owner can send from: the account address, its aliases and
 * the owner profile email. Matching is case-insensitive.
 */
export function buildOwnerAddressSet(input: EditOwnerAddresses): Set<string> {
  const addresses = new Set<string>();
  for (const value of [
    input.accountAddress,
    input.ownerEmail ?? "",
    ...input.aliases.map((alias) => alias.address),
  ]) {
    const address = normalizeMailAddress(value);
    if (address) addresses.add(address);
  }
  return addresses;
}

/** True when the From address belongs to the owner's sendable identities. */
export function isOwnerSent(fromAddress: string, input: EditOwnerAddresses): boolean {
  const from = normalizeMailAddress(fromAddress);
  return from !== null && buildOwnerAddressSet(input).has(from);
}

/** The account alias that matches the original From, if any. */
export function editAliasId(
  fromAddress: string,
  aliases: readonly EditAliasAddress[],
): string | null {
  const from = normalizeMailAddress(fromAddress);
  if (!from) return null;
  return aliases.find((alias) => normalizeMailAddress(alias.address) === from)?.id ?? null;
}

/**
 * Copies the original To/Cc split, excluding every owner address and
 * deduplicating case-insensitively across both fields. Bcc is never copied.
 */
export function deriveEditRecipients(input: EditRecipientSource): EditRecipients {
  const owners = buildOwnerAddressSet(input);
  const seen = new Set<string>();
  const to: DraftRecipient[] = [];
  const cc: DraftRecipient[] = [];

  const add = (target: DraftRecipient[], source: EditAddress): void => {
    const address = normalizeMailAddress(source.address);
    if (!address || owners.has(address) || seen.has(address)) return;
    seen.add(address);
    target.push({ address, name: cleanQuoteName(source.name) });
  };

  for (const recipient of input.to) add(to, recipient);
  for (const recipient of input.cc) add(cc, recipient);

  return { to, cc };
}

/** Keeps the original subject, strips header controls and caps the value. */
export function editSubject(subject: string | null | undefined): string {
  const clean = (subject ?? "").replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  return truncateQuoteText(clean, MAX_DRAFT_SUBJECT_CHARS);
}

function fitBodyHtml(html: string | null, text: string | null): string {
  const sanitized = html?.trim() ? sanitizeOutboundHtml(html) : "";
  const source =
    sanitized.trim().length > 0 ? sanitized : text?.trim() ? textToQuoteHtml(text) : "";
  if (source.length <= MAX_DRAFT_BODY_CHARS) return source;

  let budget = Math.min(source.length, MAX_DRAFT_BODY_CHARS);
  while (budget > 0) {
    const candidate = sanitizeOutboundHtml(source.slice(0, budget));
    if (candidate.length <= MAX_DRAFT_BODY_CHARS) return candidate;
    budget = Math.floor(budget * 0.8);
  }
  return "";
}

/**
 * Builds the plain original body. HTML is sanitised with the outbound
 * allow-list; a text-only message becomes escaped HTML. Neither a reply cursor
 * nor a quote/forward header is inserted. Both parts stay under the draft cap.
 */
export function buildEditBody(input: EditBodyInput): EditBody {
  const bodyHtml = fitBodyHtml(input.html, input.text);
  const textSource = input.text?.trim() ? input.text : bodyHtml ? htmlToPlainText(bodyHtml) : "";
  return {
    bodyHtml,
    bodyText: truncateQuoteText(textSource, MAX_DRAFT_BODY_CHARS),
  };
}
