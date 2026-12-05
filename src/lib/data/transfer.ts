import { z } from "zod";

import { labelInputSchema } from "@/lib/labels/labels";
import {
  RULE_FLAG_ACTION_TYPES,
  RULE_LABEL_ACTION_TYPES,
  RULE_MATCH_MODES,
  ruleConditionSchema,
} from "@/lib/rules/rules";
import {
  composingPreferencesSchema,
  generalPreferencesSchema,
  notificationPreferencesSchema,
  readingPreferencesSchema,
  schedulingPreferencesSchema,
} from "@/lib/settings/preferences";
import { MAX_SIGNATURES, signatureInputSchema } from "@/lib/signatures/signatures";
import { templateInputSchema } from "@/lib/templates/templates";

/**
 * Portable export/import format for owner data. Credentials, OAuth tokens and
 * cached mail are never included; only settings, labels, rules and account
 * metadata are transferable. Client-safe: no server imports.
 */

export const DATA_EXPORT_FORMAT = "mailapp-export";
export const DATA_EXPORT_VERSION = 1;

const timeFormatsSchema = z.object({
  timezone: z.string().min(1).max(64),
  hourCycle: z.union([z.literal(12), z.literal(24)]),
  dateFormat: z.enum(["dmy", "mdy", "ymd"]),
  weekStartsOn: z.int().min(0).max(6),
});

export const exportSettingsSchema = z.object({
  ...timeFormatsSchema.shape,
  ...generalPreferencesSchema.shape,
  ...readingPreferencesSchema.shape,
  ...composingPreferencesSchema.shape,
  ...notificationPreferencesSchema.shape,
  ...schedulingPreferencesSchema.shape,
  // Older exports predate the emergency stop; restore them as "not paused".
  sendPaused: z.boolean().default(false),
});

export const labelTransferSchema = z.object({
  name: labelInputSchema.shape.name,
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/u)
    .nullable(),
  icon: z.string().max(64).nullable(),
  parentName: z.string().trim().min(1).max(60).nullable(),
});

const transferActionSchema = z.union([
  z.object({
    type: z.enum(RULE_LABEL_ACTION_TYPES),
    labelName: z.string().trim().min(1).max(60),
  }),
  z.object({
    type: z.enum(RULE_FLAG_ACTION_TYPES),
  }),
]);

export const ruleTransferSchema = z.object({
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  match: z.enum(RULE_MATCH_MODES),
  stopProcessing: z.boolean(),
  conditions: z.array(ruleConditionSchema).min(1).max(10),
  actions: z.array(transferActionSchema).min(1).max(10),
});

export const accountTransferSchema = z.object({
  address: z.email().max(320),
  displayName: z.string().trim().min(1).max(120),
  providerType: z.string().min(1).max(40),
  iconColor: z.string().max(32).nullable(),
  replyTo: z.email().max(320).nullable(),
  syncIntervalMinutes: z.int().min(1).max(1440),
});

export const signatureTransferSchema = z.object({
  name: signatureInputSchema.shape.name,
  bodyHtml: signatureInputSchema.shape.bodyHtml,
  isDefault: z.boolean(),
});

export const templateTransferSchema = z.object({
  name: templateInputSchema.shape.name,
  subject: templateInputSchema.shape.subject,
  bodyHtml: templateInputSchema.shape.bodyHtml,
  bodyText: templateInputSchema.shape.bodyText,
});

export const dataExportSchema = z.object({
  format: z.literal(DATA_EXPORT_FORMAT),
  version: z.literal(DATA_EXPORT_VERSION),
  exportedAt: z.string().min(1).max(40),
  settings: exportSettingsSchema,
  labels: z.array(labelTransferSchema).max(200),
  rules: z.array(ruleTransferSchema).max(100),
  signatures: z.array(signatureTransferSchema).max(MAX_SIGNATURES).default([]),
  templates: z.array(templateTransferSchema).max(200).default([]),
  accounts: z.array(accountTransferSchema).max(50).default([]),
});

export type DataExport = z.infer<typeof dataExportSchema>;
export type ExportSettings = z.infer<typeof exportSettingsSchema>;
export type LabelTransfer = z.infer<typeof labelTransferSchema>;
export type RuleTransfer = z.infer<typeof ruleTransferSchema>;
export type SignatureTransfer = z.infer<typeof signatureTransferSchema>;
export type TemplateTransfer = z.infer<typeof templateTransferSchema>;
export type AccountTransfer = z.infer<typeof accountTransferSchema>;
