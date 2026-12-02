import { NextResponse } from "next/server";
import { z } from "zod";

import { attachmentContentDisposition, normalizeAttachmentMimeType } from "@/lib/mail/attachments";
import {
  getReaderAttachment,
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

const ERROR_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

/**
 * Owner-only attachment download.
 *
 * The response is always a forced download with a normalized content type and a
 * sandboxed CSP, so a stored HTML or SVG file cannot execute on the app origin.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; attachmentId: string }> },
) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: ERROR_HEADERS },
    );
  }

  const { id, attachmentId } = await params;
  if (!z.uuid().safeParse(id).success || !z.uuid().safeParse(attachmentId).success) {
    return NextResponse.json(
      { ok: false, error: "not-found" },
      { status: 404, headers: ERROR_HEADERS },
    );
  }

  try {
    const { attachment, bytes } = await getReaderAttachment(id, attachmentId);
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        "content-type": normalizeAttachmentMimeType(attachment.mimeType),
        "content-disposition": attachmentContentDisposition(attachment.filename),
        "content-length": String(bytes.length),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-security-policy": "sandbox; default-src 'none'",
        "referrer-policy": "no-referrer",
      },
    });
  } catch (error) {
    if (error instanceof ReaderAttachmentError) {
      return NextResponse.json(
        { ok: false, error: error.code, message: error.message },
        { status: STATUS[error.code], headers: ERROR_HEADERS },
      );
    }
    throw error;
  }
}
