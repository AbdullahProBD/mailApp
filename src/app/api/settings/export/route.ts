import { NextResponse } from "next/server";

import { buildOwnerDataExport } from "@/server/services/data-privacy.service";
import { getOwner } from "@/server/services/auth.service";
import { consumeDistributedRateLimit } from "@/server/services/rate-limit.service";

export const dynamic = "force-dynamic";

/** Downloads a credential-free JSON snapshot of owner data. */
export async function GET() {
  const authenticated = await getOwner();
  if (!authenticated) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  const rate = await consumeDistributedRateLimit({
    key: `settings:export:${authenticated.owner.id}`,
    limit: 10,
    windowSeconds: 60 * 60,
  });
  if (!rate.allowed) {
    return new NextResponse("Too many exports. Try again later.", { status: 429 });
  }

  const data = await buildOwnerDataExport();
  const filename = `mailapp-export-${new Date().toISOString().slice(0, 10)}.json`;

  return new NextResponse(JSON.stringify(data, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
