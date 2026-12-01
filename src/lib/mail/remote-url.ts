import "server-only";

import { isIP } from "node:net";

/**
 * URL classification and SSRF guards for the reader.
 *
 * Nothing here fetches a URL. The image proxy and the link confirmation page
 * both use these checks, so their rules cannot drift apart.
 */

export const MAX_URL_LENGTH = 4096;

export class UnsafeRemoteUrlError extends Error {
  constructor(message = "That address is not allowed.") {
    super(message);
    this.name = "UnsafeRemoteUrlError";
  }
}

export interface LinkAssessment {
  kind: "web" | "email";
  href: string;
  host: string;
  warnings: string[];
}

export type LinkAssessmentResult =
  { ok: true; link: LinkAssessment } | { ok: false; reason: string };

function hasMixedScriptHost(hostname: string): boolean {
  const letters = hostname.replace(/[^\p{L}]/gu, "");
  if (letters.length === 0) return false;
  let hasLatin = false;
  let hasOther = false;
  for (const character of letters) {
    if (/\p{Script=Latin}/u.test(character)) hasLatin = true;
    else hasOther = true;
  }
  return hasLatin && hasOther;
}

/**
 * Validates a link before it is shown on the confirmation page or rewritten
 * into a message. Only http, https and mailto are accepted; credentials in a
 * URL are rejected because they are a common way to disguise the real host.
 */
export function assessExternalLink(raw: string): LinkAssessmentResult {
  const value = raw.trim();
  if (!value) return { ok: false, reason: "This link has no address." };
  if (value.length > MAX_URL_LENGTH) {
    return { ok: false, reason: "This link is too long to open safely." };
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "This link is not a valid address." };
  }

  if (url.protocol === "mailto:") {
    const address = url.pathname.trim();
    if (!address || address.length > 320) {
      return { ok: false, reason: "This email link has no valid address." };
    }
    const warnings: string[] = [];
    if (url.searchParams.getAll("to").length > 1) {
      warnings.push("This link addresses more than one recipient.");
    }
    return {
      ok: true,
      link: { kind: "email", href: value, host: address, warnings },
    };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "Only web and email links can be opened." };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "This link hides the real destination behind credentials." };
  }
  if (!url.hostname) {
    return { ok: false, reason: "This link has no destination host." };
  }

  const warnings: string[] = [];
  const hostname = url.hostname.toLowerCase();
  if (url.protocol === "http:") {
    warnings.push("This site does not use a secure connection.");
  }
  if (isIP(hostname.replace(/^\[|\]$/gu, "")) !== 0) {
    warnings.push("This link uses a numeric address instead of a domain name.");
  } else if (hostname.includes("xn--")) {
    warnings.push("This domain uses international characters; check the spelling carefully.");
  } else if (hasMixedScriptHost(hostname)) {
    warnings.push("This domain mixes writing systems; check the spelling carefully.");
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    warnings.push(`This link uses the unusual port ${url.port}.`);
  }
  if (value.length > 2048) {
    warnings.push("This link is unusually long.");
  }

  return {
    ok: true,
    link: { kind: "web", href: url.toString(), host: hostname, warnings },
  };
}

/** Parses an IPv4 literal and returns its four octets, or null. */
function parseIpv4(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isBlockedIpv4(octets: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

/** Expands an IPv6 literal into eight hextets, or returns null. */
function parseIpv6(address: string): number[] | null {
  let value = address.toLowerCase();
  const zoneIndex = value.indexOf("%");
  if (zoneIndex >= 0) value = value.slice(0, zoneIndex);

  // IPv4-mapped form: ::ffff:192.0.2.1
  const lastColon = value.lastIndexOf(":");
  if (lastColon >= 0 && value.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4(value.slice(lastColon + 1));
    if (!ipv4) return null;
    value = `${value.slice(0, lastColon + 1)}${((ipv4[0] ?? 0) * 256 + (ipv4[1] ?? 0)).toString(16)}:${((ipv4[2] ?? 0) * 256 + (ipv4[3] ?? 0)).toString(16)}`;
  }

  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const parts = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (parts.length !== 8) return null;
  const hextets: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/u.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function isBlockedIpv6(hextets: readonly number[]): boolean {
  const [first = 0, second = 0, third = 0] = hextets;
  const allZero = hextets.every((value) => value === 0);
  if (allZero) return true; // ::
  if (hextets.slice(0, 7).every((value) => value === 0) && hextets[7] === 1) return true; // ::1

  // IPv4-mapped ::ffff:a.b.c.d
  const sixth = hextets[6];
  const seventh = hextets[7];
  if (
    hextets.slice(0, 5).every((value) => value === 0) &&
    hextets[5] === 0xffff &&
    sixth !== undefined &&
    seventh !== undefined
  ) {
    return isBlockedIpv4([sixth >> 8, sixth & 0xff, seventh >> 8, seventh & 0xff]);
  }

  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (first === 0x2001 && second === 0x0db8) return true; // documentation
  if (first === 0x2002) return true; // 6to4 embeds an IPv4 address
  if (first === 0x2001 && second === 0x0000) return true; // Teredo
  if (first === 0x0064 && second === 0xff9b) return true; // NAT64
  if (first === 0x0000 && second === 0x0000 && third === 0x0000) return true;
  return false;
}

/** True when an IP literal is loopback, private, link-local or otherwise local. */
export function isBlockedIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const octets = parseIpv4(address);
    return octets ? isBlockedIpv4(octets) : true;
  }
  if (family === 6) {
    const hextets = parseIpv6(address);
    return hextets ? isBlockedIpv6(hextets) : true;
  }
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const value = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (!value) return true;
  if (value === "localhost" || value.endsWith(".localhost")) return true;
  if (value.endsWith(".local") || value.endsWith(".internal")) return true;
  if (isIP(value) !== 0) return isBlockedIpAddress(value);
  return false;
}

export interface DnsRecord {
  address: string;
  family: number;
}

export type Lookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly DnsRecord[]>;

/**
 * Resolves a host and rejects it when any answer is local. Checking every
 * answer stops a host that returns one public and one private address from
 * slipping through.
 */
export async function assertPublicRemoteUrl(value: string | URL, lookup: Lookup): Promise<URL> {
  let url: URL;
  try {
    url = value instanceof URL ? value : new URL(value);
  } catch {
    throw new UnsafeRemoteUrlError("That address is not valid.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeRemoteUrlError("Only web addresses can be loaded.");
  }
  if (url.username || url.password) {
    throw new UnsafeRemoteUrlError("Addresses with credentials are not allowed.");
  }
  if (!url.hostname || isBlockedHostname(url.hostname)) {
    throw new UnsafeRemoteUrlError("That address points to a local or private network.");
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw new UnsafeRemoteUrlError("That address uses an unsupported port.");
  }

  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  if (isIP(hostname) === 0) {
    let records: readonly DnsRecord[];
    try {
      records = await lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new UnsafeRemoteUrlError("That address could not be resolved.");
    }
    if (records.length === 0) {
      throw new UnsafeRemoteUrlError("That address could not be resolved.");
    }
    if (records.some((record) => isBlockedIpAddress(record.address))) {
      throw new UnsafeRemoteUrlError("That address points to a local or private network.");
    }
  }

  return url;
}

const IMAGE_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);

/** SVG is deliberately excluded: it can carry scripts and external references. */
export function isAllowedImageContentType(value: string | null): boolean {
  if (!value) return false;
  const type = value.split(";")[0]?.trim().toLowerCase() ?? "";
  return IMAGE_CONTENT_TYPES.has(type);
}
