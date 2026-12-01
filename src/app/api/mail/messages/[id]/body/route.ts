import { NextResponse } from "next/server";
import { z } from "zod";

import { getReaderBody, ReaderBodyError } from "@/server/services/mail-body.service";
import { getOwner } from "@/server/services/auth.service";

export const dynamic = "force-dynamic";

const STATUS: Record<ReaderBodyError["code"], number> = {
  "not-found": 404,
  auth: 409,
  unavailable: 502,
  "too-large": 413,
  unsupported: 422,
};

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

/** Owner-only lazy body load for one message. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404 });
  }

  const url = new URL(request.url);
  const allowImagesOnce = url.searchParams.get("images") === "1";

  try {
    const body = await getReaderBody(id, { allowImagesOnce });
    return NextResponse.json({ ok: true, ...body }, { headers: HEADERS });
  } catch (error) {
    if (error instanceof ReaderBodyError) {
      return NextResponse.json(
        { ok: false, error: error.code, message: error.message },
        { status: STATUS[error.code], headers: HEADERS },
      );
    }
    throw error;
  }
}
