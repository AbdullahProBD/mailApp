import { NextResponse } from "next/server";

import { verifyImageProxyToken } from "@/lib/mail/image-proxy";
import { fetchRemoteImage, ImageProxyError } from "@/server/services/image-proxy.service";
import { getOwner } from "@/server/services/auth.service";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const HEADERS = {
  "cache-control": "private, max-age=86400",
  "content-security-policy": "default-src 'none'",
  // The reader iframe has an opaque origin, so CORP must allow it. The route
  // still requires the owner session and a signed token.
  "cross-origin-resource-policy": "cross-origin",
  "x-content-type-options": "nosniff",
} as const;

/**
 * Signed, owner-only image proxy. It never accepts an arbitrary URL from the
 * query string; the signature is only issued for URLs already inside a
 * sanitised message body.
 */
export async function GET(request: Request) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return new NextResponse(null, { status: 401 });
  }

  const url = new URL(request.url);
  const target = verifyImageProxyToken(url.searchParams.get("t"), url.searchParams.get("s"));
  if (!target) {
    return new NextResponse(null, { status: 404 });
  }

  try {
    const image = await fetchRemoteImage(target);
    return new NextResponse(Buffer.from(image.bytes), {
      headers: {
        ...HEADERS,
        "content-type": image.contentType,
        "content-length": String(image.bytes.byteLength),
        "content-disposition": "inline",
      },
    });
  } catch (error) {
    const status = error instanceof ImageProxyError ? error.status : 502;
    return new NextResponse(null, { status });
  }
}
