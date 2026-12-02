import { NextResponse } from "next/server";
import { z } from "zod";

import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_REQUEST_BYTES,
  type AttachmentErrorCode,
} from "@/lib/mail/attachments";
import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { addDraftAttachment } from "@/server/repositories/draft-attachments.repository";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

const ERROR_STATUS: Record<AttachmentErrorCode, number> = {
  "not-found": 404,
  invalid: 422,
  "too-large": 413,
  "too-many": 422,
};

function sameOrigin(request: Request): boolean {
  try {
    assertSameOrigin(request.headers);
    return true;
  } catch {
    return false;
  }
}

function failure(error: AttachmentErrorCode): NextResponse {
  return NextResponse.json({ ok: false, error }, { status: ERROR_STATUS[error], headers: HEADERS });
}

/**
 * Uploads one file for a local draft. The declared request size is checked
 * before the multipart body is buffered, then the actual `File.size` is checked
 * again before encryption.
 */
export async function POST(request: Request, { params }: { params: Promise<{ draftId: string }> }) {
  if (!sameOrigin(request)) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 403, headers: HEADERS });
  }
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }

  const { draftId } = await params;
  if (!z.uuid().safeParse(draftId).success) return failure("not-found");

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_REQUEST_BYTES) {
    return failure("too-large");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return failure("invalid");
  }

  const file = form.get("file");
  if (!(file instanceof File)) return failure("invalid");
  if (file.size === 0) return failure("invalid");
  if (file.size > MAX_ATTACHMENT_BYTES) return failure("too-large");

  let content: Buffer;
  try {
    content = Buffer.from(await file.arrayBuffer());
  } catch {
    return failure("invalid");
  }
  if (content.length === 0) return failure("invalid");
  if (content.length > MAX_ATTACHMENT_BYTES) return failure("too-large");

  const result = await addDraftAttachment({
    draftId,
    filename: file.name,
    mimeType: file.type,
    content,
  });
  if (!result.ok) return failure(result.error);

  return NextResponse.json(
    { ok: true, attachment: result.attachment },
    { status: 201, headers: HEADERS },
  );
}
