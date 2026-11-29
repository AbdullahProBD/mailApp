import { z } from "zod";

/** Signature validation and display helpers shared by the UI and repository. */
export const signatureInputSchema = z.object({
  name: z.string().trim().min(1, "Give the signature a name").max(80),
  bodyHtml: z.string().trim().min(1, "Add some signature text").max(100_000),
  isDefault: z.boolean(),
});

export type SignatureInput = z.infer<typeof signatureInputSchema>;

export const MAX_SIGNATURES = 20;

const ENTITY_TEXT: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
};

/** Plain-text summary for the settings list; never rendered as HTML. */
export function summariseHtml(html: string, limit = 140): string {
  const text = html
    // One pass: tags become spaces and entities decode exactly once, so
    // `&amp;lt;` can never turn into a `<` from repeated unescaping.
    .replace(/<[^>]*>|&(nbsp|amp|lt|gt);/gu, (match: string, entity?: string) =>
      entity ? (ENTITY_TEXT[entity] ?? match) : " ",
    )
    .replace(/\s+/gu, " ")
    .trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}
