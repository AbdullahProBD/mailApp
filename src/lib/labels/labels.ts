import { z } from "zod";

/**
 * Label validation shared by the settings UI and server actions.
 * Colours are restricted to hex so they can be rendered as CSS safely.
 */
export const LABEL_COLORS = [
  "#4f46e5",
  "#2563eb",
  "#0891b2",
  "#059669",
  "#65a30d",
  "#d97706",
  "#dc2626",
  "#db2777",
  "#7c3aed",
  "#475569",
] as const;

export const labelInputSchema = z.object({
  name: z.string().trim().min(1, "Enter a label name").max(60),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/u, "Pick a colour")
    .nullable()
    .optional(),
  icon: z.string().max(64).nullable().optional(),
  parentId: z.uuid().nullable().optional(),
});

export type LabelInput = z.infer<typeof labelInputSchema>;
