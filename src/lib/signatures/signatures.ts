import { z } from "zod";

/** Signature validation and display helpers shared by the UI and repository. */
export const signatureInputSchema = z.object({
  name: z.string().trim().min(1, "Give the signature a name").max(80),
  bodyHtml: z.string().trim().min(1, "Add some signature text").max(100_000),
  isDefault: z.boolean(),
});

export type SignatureInput = z.infer<typeof signatureInputSchema>;

export const MAX_SIGNATURES = 20;

/** Plain-text summary for the settings list; never rendered as HTML. */
export function summariseHtml(html: string, limit = 140): string {
  const text = html
    .replace(/<[^>]*>/gu, " ")
    .replace(/&nbsp;/gu, " ")
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/\s+/gu, " ")
    .trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}
