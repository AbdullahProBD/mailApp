/**
 * Parses provider-added Authentication-Results headers into the three results
 * the reader shows. This module is pure so it can be unit-tested with payloads
 * copied from Gmail, Microsoft 365 and generic IMAP servers.
 */

export const AUTHENTICATION_RESULTS = [
  "pass",
  "fail",
  "softfail",
  "neutral",
  "none",
  "policy",
  "temperror",
  "permerror",
  "unknown",
] as const;

export type AuthenticationResult = (typeof AUTHENTICATION_RESULTS)[number];

export interface AuthenticationSummary {
  spf: AuthenticationResult | null;
  dkim: AuthenticationResult | null;
  dmarc: AuthenticationResult | null;
}

export type AuthenticationRisk = "danger" | "warning" | "pass" | "unknown";

export interface AuthenticationAssessment {
  risk: AuthenticationRisk;
  title: string;
  detail: string;
}

const RESULT_SET = new Set<string>(AUTHENTICATION_RESULTS);

/** Coerces a stored result string; unknown or missing values become null. */
export function toAuthenticationResult(
  value: string | null | undefined,
): AuthenticationResult | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  return RESULT_SET.has(normalized) ? (normalized as AuthenticationResult) : null;
}

function normalizeResult(value: string): AuthenticationResult | null {
  return toAuthenticationResult(value);
}

/**
 * Uses only the first header value. A sender can include their own
 * Authentication-Results header inside the message body, but the receiving
 * provider's header is the first one, so later forged copies are ignored.
 * Folded continuation lines stay part of that value.
 */
export function firstAuthenticationResultsHeader(
  value: string | readonly string[] | null | undefined,
): string | null {
  if (!value) return null;
  const values = typeof value === "string" ? [value] : value;
  for (const entry of values) {
    if (entry.trim().length > 0) return entry.trim().slice(0, 8000);
  }
  return null;
}

function stripComments(value: string): string {
  let current = value;
  // Authentication-Results allows comments, including nested ones. A bounded
  // loop removes them without risking catastrophic backtracking.
  for (let index = 0; index < 8 && current.includes("("); index += 1) {
    const next = current.replace(/\([^()]*\)/gu, " ");
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Parses method results from a header such as:
 *
 *   mx.google.com; spf=pass smtp.mailfrom=example.com;
 *   dkim=pass header.i=@example.com; dmarc=pass header.from=example.com
 *
 * Multiple DKIM signatures are common; one pass is enough to report DKIM as
 * passing, while a failure is only reported when no signature passed.
 */
export function parseAuthenticationResults(
  value: string | readonly string[] | null | undefined,
): AuthenticationSummary {
  const header = firstAuthenticationResultsHeader(value);
  if (!header) return { spf: null, dkim: null, dmarc: null };

  const clean = stripComments(header);
  const tokens = [...clean.matchAll(/(?:^|[;\s])(spf|dkim|dmarc)\s*=\s*([a-z]+)/giu)];

  const found: Record<"spf" | "dkim" | "dmarc", AuthenticationResult[]> = {
    spf: [],
    dkim: [],
    dmarc: [],
  };
  for (const match of tokens) {
    const method = match[1]?.toLowerCase();
    const result = normalizeResult(match[2] ?? "");
    if (!method || !result) continue;
    if (method === "spf" || method === "dkim" || method === "dmarc") {
      found[method].push(result);
    }
  }

  const dkim = found.dkim.includes("pass")
    ? "pass"
    : (found.dkim.find((result) => result === "fail" || result === "permerror") ?? null);

  return {
    spf: found.spf[0] ?? null,
    dkim,
    dmarc: found.dmarc[0] ?? null,
  };
}

function failed(result: AuthenticationResult | null): boolean {
  return result === "fail" || result === "permerror";
}

function softFailed(result: AuthenticationResult | null): boolean {
  return result === "softfail" || result === "temperror";
}

function resultLabel(result: AuthenticationResult | null): string {
  return result ? result.replaceAll("_", " ") : "not provided";
}

/**
 * Decides whether the reader shows a phishing banner. DMARC failure is the
 * strongest signal; SPF failure alone is downgraded when DKIM passed because
 * forwarding legitimately breaks SPF. Missing results are not treated as a
 * failure, but they do not claim the message is authenticated either.
 */
export function assessAuthentication(
  summary: AuthenticationSummary,
  isPhishing = false,
): AuthenticationAssessment {
  const detail = `SPF ${resultLabel(summary.spf)} · DKIM ${resultLabel(summary.dkim)} · DMARC ${resultLabel(summary.dmarc)}.`;

  if (isPhishing || failed(summary.dmarc) || (failed(summary.spf) && summary.dkim !== "pass")) {
    return {
      risk: "danger",
      title: "This message may not be from who it claims to be",
      detail: `${detail} Treat links and attachments with care.`,
    };
  }

  if (failed(summary.dkim) || softFailed(summary.spf) || softFailed(summary.dmarc)) {
    return {
      risk: "warning",
      title: "This message could not be fully verified",
      detail: `${detail} Check the sender before acting on it.`,
    };
  }

  if (summary.spf === "pass" || summary.dkim === "pass" || summary.dmarc === "pass") {
    return {
      risk: "pass",
      title: "Sender authentication passed",
      detail,
    };
  }

  return {
    risk: "unknown",
    title: "Sender authentication was not provided",
    detail: "The receiving mail server did not include SPF, DKIM or DMARC results.",
  };
}
