import { NextResponse } from "next/server";
import { z } from "zod";

import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { allowSenderImages, disallowSenderImages } from "@/server/repositories/reader.repository";

export const dynamic = "force-dynamic";

const schema = z.object({ address: z.email().max(320) });

function checkOrigin(request: Request): boolean {
  try {
    assertSameOrigin(request.headers);
    return true;
  } catch {
    return false;
  }
}

/** Remembers "always load images from this sender". */
export async function POST(request: Request) {
  if (!checkOrigin(request)) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 403 });
  }
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400 });
  }

  await allowSenderImages(parsed.data.address);
  return NextResponse.json(
    { ok: true },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
}

/** Removes a sender from the image allowlist. */
export async function DELETE(request: Request) {
  if (!checkOrigin(request)) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 403 });
  }
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const parsed = schema.safeParse({
    address: new URL(request.url).searchParams.get("address"),
  });
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400 });
  }

  await disallowSenderImages(parsed.data.address);
  return NextResponse.json(
    { ok: true },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
}
