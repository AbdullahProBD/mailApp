import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { ICON_OUTPUT_SIZE, MAX_ICON_UPLOAD_BYTES } from "@/lib/mail/icon";
import { processAccountIcon } from "@/server/services/account-icon.service";

function arrayBufferOf(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

async function pngFixture(): Promise<Buffer> {
  return sharp({
    create: { width: 600, height: 400, channels: 3, background: { r: 51, g: 102, b: 255 } },
  })
    .png()
    .toBuffer();
}

describe("account icon processing", () => {
  it("re-encodes a PNG into a square WebP with metadata stripped", async () => {
    const input = await pngFixture();
    const result = await processAccountIcon(arrayBufferOf(input));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.contentType).toBe("image/webp");
    const metadata = await sharp(result.bytes).metadata();
    expect(metadata.format).toBe("webp");
    expect(metadata.width).toBe(ICON_OUTPUT_SIZE);
    expect(metadata.height).toBe(ICON_OUTPUT_SIZE);
    expect(metadata.exif).toBeUndefined();
  });

  it("rejects text that is not an image", async () => {
    const result = await processAccountIcon(arrayBufferOf(Buffer.from("definitely not an image")));
    expect(result).toMatchObject({ ok: false, error: "invalid" });
  });

  it("rejects oversized uploads before decoding", async () => {
    const result = await processAccountIcon(new ArrayBuffer(MAX_ICON_UPLOAD_BYTES + 1));
    expect(result).toEqual({ ok: false, error: "too-large" });
  });

  it("rejects empty uploads", async () => {
    const result = await processAccountIcon(new ArrayBuffer(0));
    expect(result).toEqual({ ok: false, error: "empty" });
  });

  it("rejects SVG input even though sharp can rasterize it", async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
    );
    const result = await processAccountIcon(arrayBufferOf(svg));
    expect(result).toMatchObject({ ok: false, error: "unsupported" });
  });
});
