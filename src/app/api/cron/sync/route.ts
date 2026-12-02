import { NextResponse } from "next/server";

import { isCronRequestAuthorized } from "@/server/services/cron-auth.service";
import { runScheduledMailSync } from "@/server/services/mail-sync/cron.service";
import { runPushMaintenance } from "@/server/services/mail-push/push.service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

async function run(request: Request): Promise<NextResponse> {
  if (!isCronRequestAuthorized(request.headers)) {
    // No body and no WWW-Authenticate hint: the scheduler secret is the only
    // supported credential and failures should not help an attacker.
    return new NextResponse(null, { status: 401 });
  }

  const summary = await runScheduledMailSync();
  const push = await runPushMaintenance({ limit: 3, maxDurationMs: 8_000 }).catch(() => null);
  return NextResponse.json(
    {
      ok: true,
      considered: summary.considered,
      attempted: summary.attempted,
      succeeded: summary.succeeded,
      failed: summary.failed,
      skipped: summary.skipped,
      expiredBodies: summary.expiredBodies,
      expiredUndos: summary.expiredUndos,
      expiredAttachments: summary.expiredAttachments,
      push: push
        ? {
            considered: push.considered,
            created: push.created,
            renewed: push.renewed,
            failed: push.failed,
            skipped: push.skipped,
          }
        : null,
    },
    { headers: HEADERS },
  );
}

/** POST for explicit schedulers and tests. */
export async function POST(request: Request): Promise<NextResponse> {
  return run(request);
}

/** Vercel Cron invokes configured paths with GET. */
export async function GET(request: Request): Promise<NextResponse> {
  return run(request);
}
