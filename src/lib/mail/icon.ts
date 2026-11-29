/** Account icon upload limits shared by the server pipeline and its tests. */
export const MAX_ICON_UPLOAD_BYTES = 512 * 1024;
export const MAX_ICON_INPUT_PIXELS = 20_000_000;
export const ICON_OUTPUT_SIZE = 256;
export const ICON_CONTENT_TYPE = "image/webp";

export const ALLOWED_ICON_FORMATS = ["jpeg", "png", "webp"] as const;
export type AllowedIconFormat = (typeof ALLOWED_ICON_FORMATS)[number];

export function isAllowedIconFormat(format: string | undefined): format is AllowedIconFormat {
  return format !== undefined && (ALLOWED_ICON_FORMATS as readonly string[]).includes(format);
}
