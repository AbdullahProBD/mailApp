import "server-only";

import sharp from "sharp";

import {
  ICON_CONTENT_TYPE,
  ICON_OUTPUT_SIZE,
  isAllowedIconFormat,
  MAX_ICON_INPUT_PIXELS,
  MAX_ICON_UPLOAD_BYTES,
} from "@/lib/mail/icon";

export type IconProcessingError = "empty" | "too-large" | "unsupported" | "invalid";

export type IconProcessingResult =
  | { ok: true; bytes: Buffer; contentType: typeof ICON_CONTENT_TYPE }
  | { ok: false; error: IconProcessingError };

/**
 * Validates and re-encodes an uploaded account icon.
 *
 * Only raster PNG/JPEG/WebP input is accepted; SVG is rejected. The output is
 * always a square 256×256 WebP with metadata stripped, so stored bytes never
 * contain EXIF, scripts or the original filename.
 */
export async function processAccountIcon(input: ArrayBuffer): Promise<IconProcessingResult> {
  const buffer = Buffer.from(input);
  if (buffer.length === 0) return { ok: false, error: "empty" };
  if (buffer.length > MAX_ICON_UPLOAD_BYTES) return { ok: false, error: "too-large" };

  try {
    // `failOn: "error"` rejects truncated or malformed images instead of
    // silently producing a partial picture.
    const image = sharp(buffer, { limitInputPixels: MAX_ICON_INPUT_PIXELS, failOn: "error" });
    const metadata = await image.metadata();
    if (!isAllowedIconFormat(metadata.format)) return { ok: false, error: "unsupported" };
    if (!metadata.width || !metadata.height) return { ok: false, error: "invalid" };

    const bytes = await image
      .rotate()
      .resize(ICON_OUTPUT_SIZE, ICON_OUTPUT_SIZE, { fit: "cover", position: "centre" })
      .webp({ quality: 82 })
      .toBuffer();

    return { ok: true, bytes, contentType: ICON_CONTENT_TYPE };
  } catch {
    return { ok: false, error: "invalid" };
  }
}

export const ICON_ERROR_MESSAGES: Record<IconProcessingError, string> = {
  empty: "Choose an image file to upload.",
  "too-large": "That image is too large. Use a file under 512 KB.",
  unsupported: "Upload a PNG, JPEG or WebP image.",
  invalid: "That file could not be read as an image.",
};
