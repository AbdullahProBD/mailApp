import type { Metadata } from "next";
import Link from "next/link";

import { Icon } from "@/components/icons/icon";
import { Alert } from "@/components/ui/alert";
import { verifyLinkConfirmationToken } from "@/lib/mail/link-token";

export const metadata: Metadata = { title: "Open link" };
export const dynamic = "force-dynamic";

function first(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export default async function LinkConfirmationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const verified = verifyLinkConfirmationToken(first(params.t), first(params.s));
  const assessed = verified ? { link: verified.link } : null;
  const messageId = verified?.messageId ?? null;
  const backHref = messageId ? `/mail/${messageId}` : "/";

  return (
    <main className="min-h-full bg-surface-2 px-4 py-12 text-foreground sm:px-6">
      <div className="mx-auto max-w-lg">
        <Link
          href={backHref}
          className="inline-flex h-[var(--control-h-sm)] items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
        >
          <Icon name="arrow-left" size={14} />
          {messageId ? "Back to message" : "Back to inbox"}
        </Link>

        <section className="mt-4 rounded-xl border border-border bg-surface p-6 shadow-sm">
          {!assessed ? (
            <>
              <span className="flex size-10 items-center justify-center rounded-full bg-danger-soft text-danger">
                <Icon name="alert-triangle" size={20} />
              </span>
              <h1 className="mt-3 text-lg font-semibold">This link cannot be opened</h1>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">
                The link is incomplete, expired, or has been changed.
              </p>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">
                Go back to the message and check the sender before trying another link.
              </p>
            </>
          ) : (
            <>
              <p className="text-2xs font-semibold uppercase tracking-[0.2em] text-accent">
                Leaving MailApp
              </p>
              <h1 className="mt-1 text-xl font-semibold tracking-tight text-balance">
                {assessed.link.kind === "email" ? "Open this email address?" : "Open this link?"}
              </h1>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">
                {assessed.link.kind === "email"
                  ? "This will hand the address to your device's email app."
                  : "Check the destination before you continue. MailApp does not open it for you."}
              </p>

              <div className="mt-4 rounded-lg border border-border bg-surface-2 px-4 py-3">
                <p className="text-2xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                  {assessed.link.kind === "email" ? "Email address" : "Destination"}
                </p>
                <p className="mt-1 break-all font-mono text-xs leading-5 text-foreground" dir="ltr">
                  {assessed.link.href}
                </p>
              </div>

              {assessed.link.warnings.length > 0 ? (
                <Alert
                  tone="warning"
                  className="mt-4"
                  title="Check this link carefully"
                  icon={<Icon name="alert-triangle" size={18} />}
                >
                  <ul className="list-disc space-y-1 ps-4">
                    {assessed.link.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </Alert>
              ) : null}

              <div className="mt-5 flex flex-wrap items-center gap-2">
                <a
                  href={assessed.link.href}
                  target={assessed.link.kind === "web" ? "_blank" : undefined}
                  rel="noopener noreferrer nofollow"
                  referrerPolicy="no-referrer"
                  className="inline-flex h-[var(--control-h-md)] items-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground shadow-sm transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
                >
                  {assessed.link.kind === "email" ? "Open email app" : "Continue"}
                  <Icon name="external-link" size={14} />
                </a>
                <Link
                  href={backHref}
                  className="inline-flex h-[var(--control-h-md)] items-center rounded-md border border-border bg-surface px-4 text-sm font-medium text-foreground shadow-xs transition-colors hover:bg-surface-2"
                >
                  Cancel
                </Link>
              </div>

              <p className="mt-4 text-2xs leading-5 text-muted-foreground">
                MailApp will never ask for your password on a linked page.
              </p>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
