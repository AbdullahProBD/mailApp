import { NextResponse } from "next/server";

import { isCronRequestAuthorized } from "@/server/services/cron-auth.service";
import { runScheduledSendTick } from "@/server/services/mail-send/scheduled-send.service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** One invocation stays well inside the function limit; the next tick resumes. */
const TICK_LIMIT = 3;
const TICK_BUDGET_MS = 30_000;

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

  try {
    const summary = await runScheduledSendTick({
      limit: TICK_LIMIT,
      maxDurationMs: TICK_BUDGET_MS,
    });
    return NextResponse.json(
      {
        ok: true,
        paused: summary.paused,
        considered: summary.considered,
        attempted: summary.attempted,
        sent: summary.sent,
        retried: summary.retried,
        deferred: summary.deferred,
        failed: summary.failed,
        skipped: summary.skipped,
        held: summary.held,
        durationMs: summary.durationMs,
        autoPauseReason: summary.autoPauseReason,
      },
      { headers: HEADERS },
    );
  } catch {
    // Never return a stack, provider text or queue contents to the scheduler.
    return new NextResponse(null, { status: 500 });
  }
}

/** POST for explicit schedulers and tests. */
export async function POST(request: Request): Promise<NextResponse> {
  return run(request);
}

/** Vercel Cron invokes configured paths with GET. */
export async function GET(request: Request): Promise<NextResponse> {
  return run(request);
}
