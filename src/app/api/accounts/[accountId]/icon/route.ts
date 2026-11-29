import { z } from "zod";

import { getAccountIcon } from "@/server/repositories/account-icons.repository";
import { getOwner } from "@/server/services/auth.service";

/**
 * Serves the re-encoded account icon to the authenticated owner only.
 *
 * The response is always a WebP image with a sandbox CSP and `nosniff`, so the
 * bytes can never execute as markup or be reused as another content type.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ accountId: string }> },
) {
  const { accountId } = await params;
  if (!z.uuid().safeParse(accountId).success) {
    return new Response("Not found", { status: 404 });
  }

  const authenticated = await getOwner();
  if (!authenticated) return new Response("Not found", { status: 404 });

  const icon = await getAccountIcon(accountId);
  if (!icon) return new Response("Not found", { status: 404 });

  return new Response(new Uint8Array(icon.bytes), {
    headers: {
      "content-type": icon.contentType,
      "content-length": String(icon.bytes.length),
      "cache-control": "private, max-age=300, must-revalidate",
      "content-disposition": 'inline; filename="account-icon.webp"',
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
    },
  });
}
