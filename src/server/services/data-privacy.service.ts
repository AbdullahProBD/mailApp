import "server-only";

import { and, eq, isNull } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import {
  calendarEvents,
  contacts,
  labels,
  mailAccounts,
  notes,
  rules,
  savedSearches,
  signatures as signatureTable,
  templates as templateTable,
} from "@/lib/db/schema";
import {
  DATA_EXPORT_FORMAT,
  DATA_EXPORT_VERSION,
  dataExportSchema,
  type DataExport,
} from "@/lib/data/transfer";
import { isSupportedTimeZone } from "@/lib/datetime/timezone";
import type { RuleAction } from "@/lib/rules/rules";
import { extractTemplateVariables } from "@/lib/templates/templates";
import { createLabel, listLabels } from "@/server/repositories/labels.repository";
import { listMailAccounts } from "@/server/repositories/mail-accounts.repository";
import {
  requireOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import { createRule, listRules } from "@/server/repositories/rules.repository";
import { listSignatures } from "@/server/repositories/signatures.repository";
import { listTemplates } from "@/server/repositories/templates.repository";
import { stopGmailWatchForAccount } from "@/server/services/mail-push/gmail-watch.service";

/** Builds a portable snapshot without credentials, tokens or cached mail. */
export async function buildOwnerDataExport(
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<DataExport> {
  const owner = await requireOwnerProfile(db);
  const [labelRows, ruleRows, accounts, signatureList, templateList] = await Promise.all([
    listLabels(db),
    listRules(db),
    listMailAccounts(db),
    listSignatures(db),
    listTemplates(db),
  ]);

  const labelNames = new Map(labelRows.map((label) => [label.id, label.name]));
  const parentNames = new Map(labelRows.map((label) => [label.id, label.name]));

  return {
    format: DATA_EXPORT_FORMAT,
    version: DATA_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    settings: {
      timezone: owner.timezone,
      hourCycle: owner.hourCycle,
      dateFormat: owner.dateFormat,
      weekStartsOn: owner.weekStartsOn,
      theme: owner.theme,
      accent: owner.accent,
      density: owner.density,
      startPage: owner.startPage,
      locale: owner.locale,
      remoteImagePolicy: owner.remoteImagePolicy,
      conversationView: owner.conversationView,
      markReadDelaySeconds: owner.markReadDelaySeconds,
      readingPanePosition: owner.readingPanePosition,
      replyBehavior: owner.replyBehavior,
      undoSendSeconds: owner.undoSendSeconds,
      inApp: owner.notifyInApp,
      browserPush: owner.notifyBrowserPush,
      quietHoursEnabled: owner.quietHoursEnabled,
      quietHoursStart: owner.quietHoursStart,
      quietHoursEnd: owner.quietHoursEnd,
      dripIntervalSeconds: owner.dripIntervalSeconds,
      dailySendCap: owner.defaultDailySendCap,
      lateSendThresholdMinutes: owner.lateSendThresholdMinutes,
      maxBatchSize: owner.maxBatchSize,
      sendPaused: owner.sendPaused,
    },
    labels: labelRows.map((label) => ({
      name: label.name,
      color: label.color,
      icon: label.icon,
      parentName: label.parentId ? (parentNames.get(label.parentId) ?? null) : null,
    })),
    rules: ruleRows.map((rule) => ({
      name: rule.name,
      enabled: rule.enabled,
      match: rule.match,
      stopProcessing: rule.stopProcessing,
      conditions: rule.conditions,
      actions: rule.actions.map((action) =>
        "labelId" in action
          ? { type: action.type, labelName: labelNames.get(action.labelId) ?? "deleted label" }
          : { type: action.type },
      ),
    })),
    signatures: signatureList.map((signature) => ({
      name: signature.name,
      bodyHtml: signature.bodyHtml,
      isDefault: signature.isDefault,
    })),
    templates: templateList.map((template) => ({
      name: template.name,
      subject: template.subject,
      bodyHtml: template.bodyHtml,
      bodyText: template.bodyText,
    })),
    accounts: accounts.map((account) => ({
      address: account.address,
      displayName: account.displayName,
      providerType: account.providerType,
      iconColor: account.iconColor,
      replyTo: account.replyTo,
      syncIntervalMinutes: account.syncIntervalMinutes,
    })),
  };
}

export interface ImportSummary {
  labelsAdded: number;
  labelsSkipped: number;
  rulesAdded: number;
  rulesSkipped: number;
  signaturesAdded: number;
  signaturesSkipped: number;
  templatesAdded: number;
  templatesSkipped: number;
  settingsApplied: boolean;
}

/**
 * Merges an export into the current installation. Existing labels and rules
 * with the same name are skipped; account credentials are never imported.
 */
export async function importOwnerData(
  input: unknown,
  db: DbExecutor = getDb(),
): Promise<ImportSummary> {
  const data = dataExportSchema.parse(input);
  if (!isSupportedTimeZone(data.settings.timezone)) {
    throw new Error("The export contains an unknown time zone");
  }

  return db.transaction(async (tx) => {
    const owner = await requireOwnerProfile(tx);
    const existingLabels = await listLabels(tx);
    const labelIds = new Map(existingLabels.map((label) => [label.name.toLowerCase(), label.id]));

    let labelsAdded = 0;
    let labelsSkipped = 0;
    // Roots first so a child can resolve its parent's fresh id.
    const ordered = [...data.labels].sort(
      (left, right) => Number(left.parentName !== null) - Number(right.parentName !== null),
    );
    for (const label of ordered) {
      const key = label.name.toLowerCase();
      if (labelIds.has(key)) {
        labelsSkipped += 1;
        continue;
      }
      const parentId = label.parentName
        ? (labelIds.get(label.parentName.toLowerCase()) ?? null)
        : null;
      const created = await createLabel(
        { name: label.name, color: label.color, icon: label.icon, parentId },
        tx,
      );
      if (!created.ok) {
        labelsSkipped += 1;
        continue;
      }
      labelIds.set(key, created.label.id);
      labelsAdded += 1;
    }

    const existingSignatures = await tx
      .select({ name: signatureTable.name, isDefault: signatureTable.isDefault })
      .from(signatureTable)
      .where(isNull(signatureTable.accountId));
    const signatureNames = new Set(
      existingSignatures.map((signature) => signature.name.toLowerCase()),
    );
    let hasDefaultSignature = existingSignatures.some((signature) => signature.isDefault);
    let signaturesAdded = 0;
    let signaturesSkipped = 0;
    for (const signature of data.signatures) {
      const key = signature.name.toLowerCase();
      if (signatureNames.has(key)) {
        signaturesSkipped += 1;
        continue;
      }
      const makeDefault = signature.isDefault || !hasDefaultSignature;
      if (makeDefault) {
        await tx
          .update(signatureTable)
          .set({ isDefault: false })
          .where(and(isNull(signatureTable.accountId), eq(signatureTable.isDefault, true)));
      }
      await tx.insert(signatureTable).values({
        name: signature.name,
        bodyHtml: signature.bodyHtml,
        isDefault: makeDefault,
      });
      signatureNames.add(key);
      signaturesAdded += 1;
      if (makeDefault) hasDefaultSignature = true;
    }

    const existingTemplates = await tx.select({ name: templateTable.name }).from(templateTable);
    const templateNames = new Set(existingTemplates.map((template) => template.name.toLowerCase()));
    let templatesAdded = 0;
    let templatesSkipped = 0;
    for (const template of data.templates) {
      const key = template.name.toLowerCase();
      if (templateNames.has(key)) {
        templatesSkipped += 1;
        continue;
      }
      const variables = extractTemplateVariables(
        template.subject,
        template.bodyHtml,
        template.bodyText,
      );
      await tx.insert(templateTable).values({
        name: template.name,
        subject: template.subject,
        bodyHtml: template.bodyHtml,
        bodyText: template.bodyText,
        variables,
      });
      templateNames.add(key);
      templatesAdded += 1;
    }

    const existingRules = await listRules(tx);
    const ruleNames = new Set(existingRules.map((rule) => rule.name.toLowerCase()));
    let rulesAdded = 0;
    let rulesSkipped = 0;
    for (const rule of data.rules) {
      const key = rule.name.toLowerCase();
      if (ruleNames.has(key)) {
        rulesSkipped += 1;
        continue;
      }

      const actions: RuleAction[] = [];
      let resolved = true;
      for (const action of rule.actions) {
        if ("labelName" in action) {
          const labelId = labelIds.get(action.labelName.toLowerCase());
          if (!labelId) {
            resolved = false;
            break;
          }
          actions.push({ type: action.type, labelId });
        } else {
          actions.push({ type: action.type });
        }
      }
      if (!resolved) {
        rulesSkipped += 1;
        continue;
      }

      const created = await createRule({ ...rule, actions }, tx);
      if (!created.ok) {
        rulesSkipped += 1;
        continue;
      }
      ruleNames.add(key);
      rulesAdded += 1;
    }

    await updateOwnerProfile(
      owner.id,
      {
        timezone: data.settings.timezone,
        hourCycle: data.settings.hourCycle,
        dateFormat: data.settings.dateFormat,
        weekStartsOn: data.settings.weekStartsOn,
        theme: data.settings.theme,
        accent: data.settings.accent,
        density: data.settings.density,
        startPage: data.settings.startPage,
        locale: data.settings.locale,
        remoteImagePolicy: data.settings.remoteImagePolicy,
        conversationView: data.settings.conversationView,
        markReadDelaySeconds: data.settings.markReadDelaySeconds,
        readingPanePosition: data.settings.readingPanePosition,
        replyBehavior: data.settings.replyBehavior,
        undoSendSeconds: data.settings.undoSendSeconds,
        notifyInApp: data.settings.inApp,
        notifyBrowserPush: data.settings.browserPush,
        quietHoursEnabled: data.settings.quietHoursEnabled,
        quietHoursStart: data.settings.quietHoursStart,
        quietHoursEnd: data.settings.quietHoursEnd,
        dripIntervalSeconds: data.settings.dripIntervalSeconds,
        defaultDailySendCap: data.settings.dailySendCap,
        lateSendThresholdMinutes: data.settings.lateSendThresholdMinutes,
        maxBatchSize: data.settings.maxBatchSize,
        sendPaused: data.settings.sendPaused,
      },
      tx,
    );
    return {
      labelsAdded,
      labelsSkipped,
      rulesAdded,
      rulesSkipped,
      signaturesAdded,
      signaturesSkipped,
      templatesAdded,
      templatesSkipped,
      settingsApplied: true,
    };
  });
}

/**
 * Deletes mail data and owner content while keeping the owner identity,
 * security settings, sessions and the append-only audit log.
 */
export async function deleteAllOwnerData(db: DbExecutor = getDb()): Promise<void> {
  // Stop every Gmail watch before the accounts and their tokens are deleted.
  // Each call is best-effort and bounded; a Gmail outage never blocks the
  // owner's delete-all-data action.
  const accounts = await listMailAccounts(db);
  await Promise.allSettled(
    accounts
      .filter((account) => account.providerType === "gmail")
      .map((account) => stopGmailWatchForAccount(account.id, { db })),
  );

  await db.transaction(async (tx) => {
    await tx.delete(mailAccounts);
    await tx.delete(labels);
    await tx.delete(rules);
    await tx.delete(signatureTable);
    await tx.delete(templateTable);
    await tx.delete(notes);
    await tx.delete(contacts);
    await tx.delete(calendarEvents);
    await tx.delete(savedSearches);
  });
}
