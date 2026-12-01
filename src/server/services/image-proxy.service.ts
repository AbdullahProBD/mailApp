import "server-only";

import { lookup as dnsLookup } from "node:dns/promises";

import {
  assertPublicRemoteUrl,
  isAllowedImageContentType,
  type Lookup,
} from "@/lib/mail/remote-url";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 10_000;

export class ImageProxyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ImageProxyError";
  }
}

export interface RemoteImage {
  bytes: Uint8Array;
  contentType: string;
}

export interface FetchRemoteImageOptions {
  fetchImpl?: typeof fetch;
  lookup?: Lookup;
}

const defaultLookup: Lookup = (hostname, options) => dnsLookup(hostname, options);

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readLimited(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    throw new ImageProxyError("That image is too large.", 413);
  }

  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > MAX_IMAGE_BYTES) {
      throw new ImageProxyError("That image is too large.", 413);
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ImageProxyError("That image is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/**
 * Fetches one remote image through the proxy's SSRF boundary.
 *
 * Every hop is resolved and checked, only raster image content types are
 * accepted, and the body is read with a hard byte cap rather than trusting
 * Content-Length.
 */
export async function fetchRemoteImage(
  rawUrl: string,
  options: FetchRemoteImageOptions = {},
): Promise<RemoteImage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const lookup = options.lookup ?? defaultLookup;
  let current: URL;
  try {
    current = await assertPublicRemoteUrl(rawUrl, lookup);
  } catch (error) {
    throw new ImageProxyError(
      error instanceof Error ? error.message : "That address is not allowed.",
      502,
    );
  }

  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    let response: Response;
    try {
      response = await fetchImpl(current, {
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          accept: "image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp;q=0.9",
          "user-agent": "MailApp image proxy",
        },
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new ImageProxyError("That image took too long to respond.", 504);
      }
      throw new ImageProxyError("That image could not be reached.", 502);
    }

    if (isRedirect(response.status)) {
      if (redirect === MAX_REDIRECTS) {
        throw new ImageProxyError("That image redirects too many times.", 502);
      }
      const location = response.headers.get("location");
      if (!location) throw new ImageProxyError("That image returned an invalid redirect.", 502);
      try {
        current = await assertPublicRemoteUrl(new URL(location, current), lookup);
      } catch {
        throw new ImageProxyError("That image redirects to a local or private address.", 502);
      }
      continue;
    }

    if (!response.ok) {
      throw new ImageProxyError("That image is not available.", 502);
    }

    const contentType = response.headers.get("content-type");
    if (!isAllowedImageContentType(contentType)) {
      throw new ImageProxyError("That address is not a supported image.", 415);
    }

    return {
      bytes: await readLimited(response),
      contentType: (contentType ?? "application/octet-stream").split(";")[0]?.trim() ?? "",
    };
  }

  throw new ImageProxyError("That image redirects too many times.", 502);
}
