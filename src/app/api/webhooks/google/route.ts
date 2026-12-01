import type { NextResponse } from "next/server";

import { handleGoogleWebhook } from "@/server/services/mail-push/google-webhook.service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Gmail Pub/Sub push endpoint.
 *
 * Google signs every delivery with an OIDC token. The service verifies that
 * token before touching the body, then resolves the mailbox through the stored
 * watch row. It never returns mail content or provider error text.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return handleGoogleWebhook(request);
}
