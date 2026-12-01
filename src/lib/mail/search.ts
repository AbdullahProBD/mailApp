/**
 * Client-safe search grammar. Operators are parsed on the server so the same
 * query string can be echoed in the URL, browser history and saved searches.
 */

export const MAX_SEARCH_LENGTH = 300;
export const MAX_SEARCH_HISTORY = 8;

export interface MailSearch {
  /** Free-text terms matched against the generated search vector. */
  terms: string[];
  from: string[];
  to: string[];
  subject: string[];
  labels: string[];
  accounts: string[];
  hasAttachment: boolean;
  isRead?: boolean;
  isStarred?: boolean;
  before?: Date;
  after?: Date;
  /** Friendly notes for operators that were ignored. */
  warnings: string[];
}

export const SEARCH_OPERATOR_HELP: ReadonlyArray<{ operator: string; example: string }> = [
  { operator: "from:", example: "from:mina" },
  { operator: "to:", example: "to:owner@example.com" },
  { operator: "subject:", example: 'subject:"design review"' },
  { operator: "has:attachment", example: "has:attachment" },
  { operator: "is:unread", example: "is:unread" },
  { operator: "is:starred", example: "is:starred" },
  { operator: "before:", example: "before:2026-03-01" },
  { operator: "after:", example: "after:2026-02-01" },
  { operator: "label:", example: "label:work" },
  { operator: "account:", example: "account:owner@example.com" },
];

/** Splits on whitespace while keeping quoted phrases together. */
function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;

  for (const character of input) {
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/u.test(character)) {
      if (current.length > 0) tokens.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function parseDate(value: string): Date | null {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pushLimited(list: string[], value: string, limit = 8): void {
  const trimmed = value.trim();
  if (!trimmed || list.includes(trimmed) || list.length >= limit) return;
  list.push(trimmed);
}

/**
 * Parses free text and the documented operators. Unknown operators stay as
 * plain text instead of silently narrowing a search. Invalid values produce a
 * warning and are ignored.
 */
export function parseMailSearch(input: string): MailSearch {
  const search: MailSearch = {
    terms: [],
    from: [],
    to: [],
    subject: [],
    labels: [],
    accounts: [],
    hasAttachment: false,
    warnings: [],
  };
  const trimmed = input.slice(0, MAX_SEARCH_LENGTH).trim();
  if (!trimmed) return search;

  for (const token of tokenize(trimmed)) {
    const separator = token.indexOf(":");
    if (separator <= 0) {
      pushLimited(search.terms, token, 20);
      continue;
    }

    const operator = token.slice(0, separator).toLowerCase();
    const value = token.slice(separator + 1).trim();
    if (!value) {
      if (
        operator === "from" ||
        operator === "to" ||
        operator === "subject" ||
        operator === "label" ||
        operator === "account" ||
        operator === "before" ||
        operator === "after" ||
        operator === "has" ||
        operator === "is"
      ) {
        search.warnings.push(`${operator}: needs a value.`);
      } else {
        pushLimited(search.terms, token, 20);
      }
      continue;
    }

    switch (operator) {
      case "from":
        pushLimited(search.from, value);
        break;
      case "to":
        pushLimited(search.to, value);
        break;
      case "subject":
        pushLimited(search.subject, value);
        break;
      case "label":
        pushLimited(search.labels, value);
        break;
      case "account":
        pushLimited(search.accounts, value);
        break;
      case "has":
        if (value.toLowerCase() === "attachment" || value.toLowerCase() === "attachments") {
          search.hasAttachment = true;
        } else {
          search.warnings.push(`has:${value} is not supported. Try has:attachment.`);
        }
        break;
      case "is":
        switch (value.toLowerCase()) {
          case "read":
            search.isRead = true;
            break;
          case "unread":
            search.isRead = false;
            break;
          case "starred":
          case "flagged":
            search.isStarred = true;
            break;
          default:
            search.warnings.push(`is:${value} is not supported.`);
        }
        break;
      case "before": {
        const date = parseDate(value);
        if (date) {
          search.before = date;
        } else {
          search.warnings.push(`before:${value} is not a valid date.`);
        }
        break;
      }
      case "after": {
        const date = parseDate(value);
        if (date) {
          search.after = date;
        } else {
          search.warnings.push(`after:${value} is not a valid date.`);
        }
        break;
      }
      default:
        pushLimited(search.terms, token, 20);
    }
  }

  search.warnings = search.warnings.slice(0, 5);
  return search;
}

/** True when the query has no terms and no filters. */
export function isEmptyMailSearch(search: MailSearch): boolean {
  return (
    search.terms.length === 0 &&
    search.from.length === 0 &&
    search.to.length === 0 &&
    search.subject.length === 0 &&
    search.labels.length === 0 &&
    search.accounts.length === 0 &&
    !search.hasAttachment &&
    search.isRead === undefined &&
    search.isStarred === undefined &&
    search.before === undefined &&
    search.after === undefined
  );
}

/** A short, stable description for result headers and accessible status text. */
export function describeMailSearch(search: MailSearch): string {
  if (isEmptyMailSearch(search)) return "Everything";
  if (search.terms.length > 0) return `“${search.terms.join(" ")}”`;
  const parts: string[] = [];
  if (search.from.length > 0) parts.push(`from ${search.from.join(", ")}`);
  if (search.subject.length > 0) parts.push(`subject ${search.subject.join(", ")}`);
  if (search.hasAttachment) parts.push("with attachments");
  if (search.isRead === false) parts.push("unread");
  if (search.isStarred) parts.push("starred");
  return parts.length > 0 ? parts.join(" · ") : "Filtered search";
}
