import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { listTemplates } from "@/server/repositories/templates.repository";
import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";
import { TemplatesPanel, type TemplateView } from "./templates-panel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Templates" };

export default async function TemplatesSettingsPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const templates = await listTemplates();
  const views: TemplateView[] = templates.map((template) => ({
    id: template.id,
    name: template.name,
    subject: template.subject,
    bodyHtml: template.bodyHtml,
    bodyText: template.bodyText,
    variables: template.variables,
  }));

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / Templates
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Templates</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {authenticated.owner.email}. Save reusable subjects and bodies for the
          composer.
        </p>
        <SettingsNav active="templates" />
        <div className="mt-8">
          <TemplatesPanel templates={views} />
        </div>
      </div>
    </main>
  );
}
