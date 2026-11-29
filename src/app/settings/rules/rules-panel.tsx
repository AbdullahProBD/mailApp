"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type SubmitEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { Switch } from "@/components/ui/switch";
import {
  RULE_ACTION_LABELS,
  RULE_ACTION_TYPES,
  RULE_TEXT_FIELDS,
  RULE_TEXT_FIELD_LABELS,
  RULE_TEXT_OPERATORS,
  RULE_TEXT_OPERATOR_LABELS,
  actionNeedsLabel,
  describeAction,
  describeCondition,
  type RuleAction,
  type RuleActionType,
  type RuleCondition,
  type RuleMatchMode,
  type RuleTextField,
  type RuleTextOperator,
} from "@/lib/rules/rules";
import { cn } from "@/lib/utils/cn";
import {
  createRuleAction,
  deleteRuleAction,
  moveRuleAction,
  setRuleEnabledAction,
  updateRuleAction,
} from "./actions";

export interface RuleView {
  id: string;
  name: string;
  enabled: boolean;
  match: RuleMatchMode;
  priority: number;
  stopProcessing: boolean;
  conditions: RuleCondition[];
  actions: RuleAction[];
}

export interface RuleLabelOption {
  id: string;
  name: string;
}

const inputClass =
  "h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none transition-colors focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

type ConditionField = RuleTextField | "has_attachment";

interface ConditionDraft {
  key: string;
  field: ConditionField;
  operator: RuleTextOperator | "is";
  value: string;
}

interface ActionDraft {
  key: string;
  type: RuleActionType;
  labelId: string;
}

type Editor = { mode: "create" } | { mode: "edit"; rule: RuleView };

let keyCounter = 0;
function nextKey(): string {
  keyCounter += 1;
  return `draft-${String(keyCounter)}`;
}

function conditionDraft(condition: RuleCondition): ConditionDraft {
  return condition.field === "has_attachment"
    ? {
        key: nextKey(),
        field: "has_attachment",
        operator: "is",
        value: condition.value ? "true" : "false",
      }
    : {
        key: nextKey(),
        field: condition.field,
        operator: condition.operator,
        value: condition.value,
      };
}

function actionDraft(action: RuleAction): ActionDraft {
  return {
    key: nextKey(),
    type: action.type,
    labelId: "labelId" in action ? action.labelId : "",
  };
}

export function RulesPanel({ rules, labels }: { rules: RuleView[]; labels: RuleLabelOption[] }) {
  const router = useRouter();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleting, setDeleting] = useState<RuleView | null>(null);
  const [name, setName] = useState("");
  const [conditionMode, setConditionMode] = useState<RuleMatchMode>("all");
  const [conditions, setConditions] = useState<ConditionDraft[]>([]);
  const [actions, setActions] = useState<ActionDraft[]>([]);
  const [stopProcessing, setStopProcessing] = useState(false);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  const labelNames = new Map(labels.map((label) => [label.id, label.name]));

  function openCreate() {
    setMessage("");
    setEditor({ mode: "create" });
    setName("");
    setConditionMode("all");
    setStopProcessing(false);
    setConditions([{ key: nextKey(), field: "subject", operator: "contains", value: "" }]);
    setActions([{ key: nextKey(), type: "star", labelId: "" }]);
  }

  function openEdit(rule: RuleView) {
    setMessage("");
    setEditor({ mode: "edit", rule });
    setName(rule.name);
    setConditionMode(rule.match);
    setStopProcessing(rule.stopProcessing);
    setConditions(rule.conditions.map(conditionDraft));
    setActions(rule.actions.map(actionDraft));
  }

  function updateCondition(key: string, patch: Partial<ConditionDraft>) {
    setConditions((current) =>
      current.map((condition) => (condition.key === key ? { ...condition, ...patch } : condition)),
    );
  }

  function updateAction(key: string, patch: Partial<ActionDraft>) {
    setActions((current) =>
      current.map((action) => (action.key === key ? { ...action, ...patch } : action)),
    );
  }

  function buildPayload() {
    return {
      name,
      enabled: editor?.mode === "edit" ? editor.rule.enabled : true,
      match: conditionMode,
      stopProcessing,
      conditions: conditions.map((condition) =>
        condition.field === "has_attachment"
          ? {
              field: "has_attachment" as const,
              operator: "is" as const,
              value: condition.value === "true",
            }
          : {
              field: condition.field,
              operator: condition.operator === "is" ? ("contains" as const) : condition.operator,
              value: condition.value.trim(),
            },
      ),
      actions: actions.map((action) =>
        actionNeedsLabel(action.type)
          ? { type: action.type, labelId: action.labelId }
          : { type: action.type },
      ),
    };
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    if (conditions.length === 0 || actions.length === 0) {
      setMessage("Add at least one condition and one action.");
      return;
    }

    const payload = buildPayload();
    startTransition(async () => {
      const result =
        editor.mode === "create"
          ? await createRuleAction(payload)
          : await updateRuleAction({ id: editor.rule.id, rule: payload });
      if (!result.ok) {
        setMessage(result.error ?? "Could not save that rule.");
        return;
      }
      setEditor(null);
      setMessage(editor.mode === "create" ? "Rule created." : "Rule updated.");
      router.refresh();
    });
  }

  function toggle(rule: RuleView, enabled: boolean) {
    startTransition(async () => {
      const result = await setRuleEnabledAction({ id: rule.id, enabled });
      if (!result.ok) {
        setMessage(result.error ?? "Could not update that rule.");
        return;
      }
      setMessage(enabled ? "Rule enabled." : "Rule paused.");
      router.refresh();
    });
  }

  function move(rule: RuleView, direction: "up" | "down") {
    startTransition(async () => {
      const result = await moveRuleAction({ id: rule.id, direction });
      if (!result.ok) {
        setMessage(result.error ?? "Could not reorder rules.");
        return;
      }
      router.refresh();
    });
  }

  function remove() {
    if (!deleting) return;
    const id = deleting.id;
    startTransition(async () => {
      const result = await deleteRuleAction({ id });
      if (!result.ok) {
        setMessage(result.error ?? "Could not delete that rule.");
        return;
      }
      setDeleting(null);
      setMessage("Rule deleted.");
      router.refresh();
    });
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-surface p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Rules and filters</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Rules run on incoming mail in priority order. The first matching rule applies its
              actions; stop processing prevents the rules below it from running.
            </p>
          </div>
          <Button variant="primary" onClick={openCreate} disabled={pending}>
            New rule
          </Button>
        </div>
        {message ? (
          <p role="status" className="mt-4 text-sm text-muted-foreground">
            {message}
          </p>
        ) : null}
      </section>

      <section className="rounded-xl border border-border bg-surface p-6">
        {rules.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border-strong p-6 text-center text-sm text-muted-foreground">
            No rules yet. Create one to sort incoming mail automatically.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {rules.map((rule, index) => (
              <li key={rule.id} className="flex flex-wrap items-start gap-3 py-4">
                <div className="flex flex-col gap-1 pt-0.5">
                  <IconButton
                    label={`Move ${rule.name} up`}
                    size="sm"
                    disabled={pending || index === 0}
                    onClick={() => {
                      move(rule, "up");
                    }}
                  >
                    <Icon name="chevron-up" size={14} />
                  </IconButton>
                  <IconButton
                    label={`Move ${rule.name} down`}
                    size="sm"
                    disabled={pending || index === rules.length - 1}
                    onClick={() => {
                      move(rule, "down");
                    }}
                  >
                    <Icon name="chevron-down" size={14} />
                  </IconButton>
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={cn(
                        "text-sm font-semibold",
                        rule.enabled ? "text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {rule.name}
                    </span>
                    <span className="rounded-full border border-border px-2 py-0.5 text-2xs uppercase tracking-wide text-muted-foreground">
                      {rule.match === "all" ? "Match all" : "Match any"}
                    </span>
                    {rule.stopProcessing ? (
                      <span className="rounded-full border border-border px-2 py-0.5 text-2xs uppercase tracking-wide text-muted-foreground">
                        Stops processing
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {rule.conditions
                      .map(describeCondition)
                      .join(rule.match === "all" ? " · " : " or ")}
                  </p>
                  <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                    → {rule.actions.map((action) => describeAction(action, labelNames)).join(" · ")}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <Switch
                    checked={rule.enabled}
                    disabled={pending}
                    aria-label={`${rule.enabled ? "Pause" : "Enable"} ${rule.name}`}
                    onCheckedChange={(checked) => {
                      toggle(rule, checked);
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => {
                      openEdit(rule);
                    }}
                  >
                    Edit
                  </Button>
                  <IconButton
                    label={`Delete ${rule.name}`}
                    size="sm"
                    disabled={pending}
                    onClick={() => {
                      setDeleting(rule);
                    }}
                  >
                    <Icon name="trash" size={15} />
                  </IconButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
        title={editor?.mode === "edit" ? "Edit rule" : "New rule"}
        description="Rules apply to new mail as it arrives. Existing messages are not moved."
        className="w-[min(42rem,calc(100vw-2rem))]"
      >
        <form className="space-y-5" onSubmit={submit}>
          <label className="block text-sm font-medium">
            Rule name
            <input
              className={cn(inputClass, "mt-2")}
              maxLength={80}
              required
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </label>

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium">Conditions</p>
              <label className="flex items-center gap-2 text-sm text-muted-foreground">
                Match
                <select
                  className={cn(inputClass, "w-auto")}
                  value={conditionMode}
                  onChange={(event) => {
                    setConditionMode(event.target.value === "any" ? "any" : "all");
                  }}
                >
                  <option value="all">all conditions</option>
                  <option value="any">any condition</option>
                </select>
              </label>
            </div>

            <div className="mt-2 space-y-2">
              {conditions.map((condition) => (
                <div
                  key={condition.key}
                  className="grid gap-2 rounded-lg border border-border p-2 sm:grid-cols-[1fr_1fr_1.4fr_auto]"
                >
                  <select
                    aria-label="Condition field"
                    className={inputClass}
                    value={condition.field}
                    onChange={(event) => {
                      const field = event.target.value as ConditionField;
                      if (field === "has_attachment") {
                        updateCondition(condition.key, {
                          field,
                          operator: "is",
                          value: "true",
                        });
                      } else {
                        updateCondition(condition.key, {
                          field,
                          operator: "contains",
                          value: "",
                        });
                      }
                    }}
                  >
                    {RULE_TEXT_FIELDS.map((field) => (
                      <option key={field} value={field}>
                        {RULE_TEXT_FIELD_LABELS[field]}
                      </option>
                    ))}
                    <option value="has_attachment">Attachment</option>
                  </select>

                  {condition.field === "has_attachment" ? (
                    <select
                      aria-label="Attachment condition"
                      className={inputClass}
                      value={condition.value}
                      onChange={(event) => {
                        updateCondition(condition.key, { value: event.target.value });
                      }}
                    >
                      <option value="true">is present</option>
                      <option value="false">is missing</option>
                    </select>
                  ) : (
                    <select
                      aria-label="Condition operator"
                      className={inputClass}
                      value={condition.operator}
                      onChange={(event) => {
                        updateCondition(condition.key, {
                          operator: event.target.value as RuleTextOperator,
                        });
                      }}
                    >
                      {RULE_TEXT_OPERATORS.map((operator) => (
                        <option key={operator} value={operator}>
                          {RULE_TEXT_OPERATOR_LABELS[operator]}
                        </option>
                      ))}
                    </select>
                  )}

                  {condition.field === "has_attachment" ? (
                    <span className="self-center text-xs text-muted-foreground">
                      Matches messages with an attached file.
                    </span>
                  ) : (
                    <input
                      aria-label="Condition value"
                      className={inputClass}
                      maxLength={200}
                      required
                      placeholder="Value to match"
                      value={condition.value}
                      onChange={(event) => {
                        updateCondition(condition.key, { value: event.target.value });
                      }}
                    />
                  )}

                  <IconButton
                    label="Remove condition"
                    size="sm"
                    disabled={conditions.length <= 1}
                    onClick={() => {
                      setConditions((current) =>
                        current.filter((item) => item.key !== condition.key),
                      );
                    }}
                  >
                    <Icon name="x" size={15} />
                  </IconButton>
                </div>
              ))}
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="mt-2"
              disabled={conditions.length >= 10}
              onClick={() => {
                setConditions((current) => [
                  ...current,
                  { key: nextKey(), field: "subject", operator: "contains", value: "" },
                ]);
              }}
            >
              Add condition
            </Button>
          </div>

          <div>
            <p className="text-sm font-medium">Actions</p>
            <div className="mt-2 space-y-2">
              {actions.map((action) => (
                <div
                  key={action.key}
                  className="grid gap-2 rounded-lg border border-border p-2 sm:grid-cols-[1.4fr_1fr_auto]"
                >
                  <select
                    aria-label="Action"
                    className={inputClass}
                    value={action.type}
                    onChange={(event) => {
                      const type = event.target.value as RuleActionType;
                      updateAction(action.key, {
                        type,
                        labelId: actionNeedsLabel(type) ? action.labelId : "",
                      });
                    }}
                  >
                    {RULE_ACTION_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {RULE_ACTION_LABELS[type]}
                      </option>
                    ))}
                  </select>

                  {actionNeedsLabel(action.type) ? (
                    <select
                      aria-label="Action label"
                      className={inputClass}
                      required
                      value={action.labelId}
                      onChange={(event) => {
                        updateAction(action.key, { labelId: event.target.value });
                      }}
                    >
                      <option value="" disabled>
                        Choose a label
                      </option>
                      {labels.map((label) => (
                        <option key={label.id} value={label.id}>
                          {label.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="self-center text-xs text-muted-foreground">
                      Applied to every matching message.
                    </span>
                  )}

                  <IconButton
                    label="Remove action"
                    size="sm"
                    disabled={actions.length <= 1}
                    onClick={() => {
                      setActions((current) => current.filter((item) => item.key !== action.key));
                    }}
                  >
                    <Icon name="x" size={15} />
                  </IconButton>
                </div>
              ))}
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="mt-2"
              disabled={actions.length >= 10}
              onClick={() => {
                setActions((current) => [
                  ...current,
                  { key: nextKey(), type: "star", labelId: "" },
                ]);
              }}
            >
              Add action
            </Button>
            {labels.length === 0 ? (
              <p className="mt-2 text-xs text-muted-foreground">
                Create a label first to use label actions.
              </p>
            ) : null}
          </div>

          <label className="flex items-start gap-3 rounded-lg border border-border p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={stopProcessing}
              onChange={(event) => {
                setStopProcessing(event.target.checked);
              }}
            />
            <span>
              Stop processing further rules
              <span className="mt-0.5 block text-xs text-muted-foreground">
                Lower-priority rules will not run when this rule matches.
              </span>
            </span>
          </label>

          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setEditor(null);
              }}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={pending}>
              Save rule
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete rule?"
        description={deleting?.name}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setDeleting(null);
              }}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button variant="danger" loading={pending} onClick={remove}>
              Delete rule
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted-foreground">
          Messages already sorted by this rule keep their labels and folders.
        </p>
      </Dialog>
    </div>
  );
}
