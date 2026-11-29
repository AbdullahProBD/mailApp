import { z } from "zod";

/** Template validation and variable extraction shared by the UI and repository. */
export const TEMPLATE_VARIABLE_PATTERN = /\{\{\s*([a-zA-Z0-9_]{1,40})\s*\}\}/gu;

export const templateInputSchema = z.object({
  name: z.string().trim().min(1, "Give the template a name").max(80),
  subject: z.string().trim().max(200).nullable(),
  bodyHtml: z.string().trim().min(1, "Add some template content").max(200_000),
  bodyText: z.string().max(200_000).nullable(),
});

export type TemplateInput = z.infer<typeof templateInputSchema>;

/** Unique variable names, in first-appearance order. */
export function extractTemplateVariables(...sources: Array<string | null>): string[] {
  const found: string[] = [];
  for (const source of sources) {
    if (!source) continue;
    for (const match of source.matchAll(TEMPLATE_VARIABLE_PATTERN)) {
      const name = match[1];
      if (name && !found.includes(name)) found.push(name);
    }
  }
  return found;
}
