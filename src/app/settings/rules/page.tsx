import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { listLabels } from "@/server/repositories/labels.repository";
import { listRules } from "@/server/repositories/rules.repository";
import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { RulesPanel, type RuleLabelOption, type RuleView } from "./rules-panel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Rules and filters" };

export default async function RulesSettingsPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const [rules, labels] = await Promise.all([listRules(), listLabels()]);

  const views: RuleView[] = rules.map((rule) => ({
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    match: rule.match,
    priority: rule.priority,
    stopProcessing: rule.stopProcessing,
    conditions: rule.conditions,
    actions: rule.actions,
  }));
  const labelOptions: RuleLabelOption[] = labels.map((label) => ({
    id: label.id,
    name: label.name,
  }));

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / Rules &amp; filters
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Rules &amp; filters</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {authenticated.owner.email}. Sort incoming mail automatically with conditions
          and actions.
        </p>
        <SettingsNav active="rules" />
        <div className="mt-8">
          <RulesPanel rules={views} labels={labelOptions} />
        </div>
      </div>
    </main>
  );
}
