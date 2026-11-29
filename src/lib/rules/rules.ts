import { z } from "zod";

/**
 * Rule conditions and actions shared by the settings UI, server actions and
 * the repository. Client-safe: no server imports.
 *
 * The matching engine itself ships with the Phase 6 mail sync service; these
 * schemas define the stored contract it will execute.
 */

export const RULE_TEXT_FIELDS = ["from", "to", "cc", "subject", "body"] as const;
export const RULE_TEXT_OPERATORS = [
  "contains",
  "not_contains",
  "equals",
  "starts_with",
  "ends_with",
] as const;
export const RULE_MATCH_MODES = ["all", "any"] as const;
export const RULE_LABEL_ACTION_TYPES = ["add_label", "remove_label", "move_to_label"] as const;
export const RULE_FLAG_ACTION_TYPES = [
  "star",
  "unstar",
  "mark_read",
  "mark_unread",
  "archive",
  "delete",
  "mark_spam",
] as const;
export const RULE_ACTION_TYPES = [...RULE_LABEL_ACTION_TYPES, ...RULE_FLAG_ACTION_TYPES] as const;

export type RuleTextField = (typeof RULE_TEXT_FIELDS)[number];
export type RuleTextOperator = (typeof RULE_TEXT_OPERATORS)[number];
export type RuleMatchMode = (typeof RULE_MATCH_MODES)[number];
export type RuleActionType = (typeof RULE_ACTION_TYPES)[number];

const textConditionSchema = z.object({
  field: z.enum(RULE_TEXT_FIELDS),
  operator: z.enum(RULE_TEXT_OPERATORS),
  value: z.string().trim().min(1, "Enter a value to match").max(200),
});

const attachmentConditionSchema = z.object({
  field: z.literal("has_attachment"),
  operator: z.literal("is"),
  value: z.boolean(),
});

export const ruleConditionSchema = z.discriminatedUnion("field", [
  textConditionSchema,
  attachmentConditionSchema,
]);

const labelActionSchema = z.object({
  type: z.enum(RULE_LABEL_ACTION_TYPES),
  labelId: z.uuid(),
});

const flagActionSchema = z.object({
  type: z.enum(RULE_FLAG_ACTION_TYPES),
});

export const ruleActionSchema = z.union([labelActionSchema, flagActionSchema]);

export const ruleInputSchema = z.object({
  name: z.string().trim().min(1, "Give the rule a name").max(80),
  enabled: z.boolean(),
  match: z.enum(RULE_MATCH_MODES),
  stopProcessing: z.boolean(),
  conditions: z.array(ruleConditionSchema).min(1).max(10),
  actions: z.array(ruleActionSchema).min(1).max(10),
});

export type RuleCondition = z.infer<typeof ruleConditionSchema>;
export type RuleAction = z.infer<typeof ruleActionSchema>;
export type RuleInput = z.infer<typeof ruleInputSchema>;

export const RULE_TEXT_FIELD_LABELS: Record<RuleTextField, string> = {
  from: "From",
  to: "To",
  cc: "Cc",
  subject: "Subject",
  body: "Body",
};

export const RULE_TEXT_OPERATOR_LABELS: Record<RuleTextOperator, string> = {
  contains: "contains",
  not_contains: "does not contain",
  equals: "is exactly",
  starts_with: "starts with",
  ends_with: "ends with",
};

export const RULE_ACTION_LABELS: Record<RuleActionType, string> = {
  add_label: "Add label",
  remove_label: "Remove label",
  move_to_label: "Move to label",
  star: "Star",
  unstar: "Remove star",
  mark_read: "Mark as read",
  mark_unread: "Mark as unread",
  archive: "Archive",
  delete: "Delete",
  mark_spam: "Mark as spam",
};

/** True when the action needs a label id. */
export function actionNeedsLabel(type: RuleActionType): boolean {
  return type === "add_label" || type === "remove_label" || type === "move_to_label";
}

export function describeCondition(condition: RuleCondition): string {
  if (condition.field === "has_attachment") {
    return condition.value ? "Has an attachment" : "Has no attachment";
  }
  return `${RULE_TEXT_FIELD_LABELS[condition.field]} ${RULE_TEXT_OPERATOR_LABELS[condition.operator]} “${condition.value}”`;
}

export function describeAction(
  action: RuleAction,
  labelNames: ReadonlyMap<string, string>,
): string {
  if ("labelId" in action) {
    return `${RULE_ACTION_LABELS[action.type]}: ${labelNames.get(action.labelId) ?? "deleted label"}`;
  }
  return RULE_ACTION_LABELS[action.type];
}
