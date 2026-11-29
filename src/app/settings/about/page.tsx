import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import packageMetadata from "../../../../package.json";
import { getOwner } from "@/server/services/auth.service";
import { SettingsNav } from "../settings-nav";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "About" };

interface DependencyVersions {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const dependencies = packageMetadata as DependencyVersions;

function version(name: string): string {
  return (
    dependencies.dependencies?.[name] ?? dependencies.devDependencies?.[name] ?? "not installed"
  );
}

export default async function AboutSettingsPage() {
  const authenticated = await getOwner();
  if (!authenticated) redirect("/login");

  const commit = process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GIT_COMMIT_SHA ?? "local build";

  return (
    <main className="min-h-full bg-surface-2 px-6 py-12 text-foreground">
      <div className="mx-auto max-w-3xl">
        <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
          <Link className="underline-offset-4 hover:underline" href="/">
            Inbox
          </Link>{" "}
          / Settings / About
        </nav>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">About</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Signed in as {authenticated.owner.email}. Version and runtime details for this
          installation.
        </p>
        <SettingsNav active="about" />

        <div className="mt-8 space-y-6">
          <section className="rounded-xl border border-border bg-surface p-6">
            <h2 className="text-lg font-semibold">MailApp</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              A private, self-hosted mailbox for unlimited accounts, with unified views, labels,
              rules, drip scheduling and an owner-only security model.
            </p>
            <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">Version</dt>
                <dd className="font-medium">{packageMetadata.version}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Build</dt>
                <dd className="truncate font-mono text-xs">{commit.slice(0, 12)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Environment</dt>
                <dd className="font-medium">{process.env.NODE_ENV}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Node.js</dt>
                <dd className="font-medium">{process.version}</dd>
              </div>
            </dl>
          </section>

          <section className="rounded-xl border border-border bg-surface p-6">
            <h2 className="text-lg font-semibold">Built with</h2>
            <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">Next.js</dt>
                <dd className="font-mono text-xs">{version("next")}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">React</dt>
                <dd className="font-mono text-xs">{version("react")}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">PostgreSQL driver</dt>
                <dd className="font-mono text-xs">{version("postgres")}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">Drizzle ORM</dt>
                <dd className="font-mono text-xs">{version("drizzle-orm")}</dd>
              </div>
            </dl>
          </section>

          <section className="rounded-xl border border-border bg-surface p-6">
            <h2 className="text-lg font-semibold">Privacy</h2>
            <ul className="mt-3 space-y-2 text-sm leading-6 text-muted-foreground">
              <li>
                Mail credentials and OAuth tokens are encrypted at rest and never sent to the
                browser.
              </li>
              <li>
                Account icons are stored as private bytes and served only to the signed-in owner.
              </li>
              <li>
                Remote images are blocked by default; message HTML is sanitised in a sandboxed
                frame.
              </li>
              <li>
                Exports exclude secrets, and deleting data keeps your login and audit trail intact.
              </li>
            </ul>
          </section>

          <section className="rounded-xl border border-border bg-surface p-6">
            <h2 className="text-lg font-semibold">Settings</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Every setting is validated on the server, saved without a reload and rolled back if
              the save fails.
            </p>
            <div className="mt-3 flex flex-wrap gap-2 text-sm">
              <Link className="underline underline-offset-4" href="/settings/data">
                Data &amp; privacy
              </Link>
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
              <Link className="underline underline-offset-4" href="/settings/security">
                Security
              </Link>
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
              <Link className="underline underline-offset-4" href="/settings/accounts">
                Accounts
              </Link>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
