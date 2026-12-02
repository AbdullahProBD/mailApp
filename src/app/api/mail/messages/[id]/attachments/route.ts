import { NextResponse } from "next/server";
import { z } from "zod";

import {
  listReaderAttachments,
  ReaderAttachmentError,
  type ReaderAttachmentErrorCode,
} from "@/server/services/mail-attachment.service";
import { getOwner } from "@/server/services/auth.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const STATUS: Record<ReaderAttachmentErrorCode, number> = {
  "not-found": 404,
  auth: 409,
  unavailable: 502,
  "too-large": 413,
  unsupported: 422,
};

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

/** Owner-only lazy attachment metadata for one message. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }

  try {
    const attachments = await listReaderAttachments(id);
    return NextResponse.json({ ok: true, attachments }, { headers: HEADERS });
  } catch (error) {
    if (error instanceof ReaderAttachmentError) {
      return NextResponse.json(
        { ok: false, error: error.code, message: error.message },
        { status: STATUS[error.code], headers: HEADERS },
      );
    }
    throw error;
  }
}
