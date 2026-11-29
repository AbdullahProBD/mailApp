import { z } from "zod";

/** Send-as alias validation shared by the account UI, actions and repository. */
export const MAX_ALIASES_PER_ACCOUNT = 20;

export const aliasInputSchema = z.object({
  address: z.email("Enter a valid email address").max(320),
  displayName: z.string().trim().min(1).max(120).nullable(),
  isDefault: z.boolean(),
});

export type AliasInput = z.infer<typeof aliasInputSchema>;
