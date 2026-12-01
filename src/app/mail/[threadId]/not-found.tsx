import Link from "next/link";

import { Icon } from "@/components/icons/icon";

export default function ConversationNotFound() {
  return (
    <main className="flex min-h-full items-center justify-center bg-surface-2 px-4 py-12 text-foreground">
      <div className="max-w-md rounded-xl border border-border bg-surface p-6 text-center shadow-sm">
        <span className="mx-auto flex size-10 items-center justify-center rounded-full bg-surface-3 text-muted-foreground">
          <Icon name="alert-circle" size={20} />
        </span>
        <h1 className="mt-3 text-lg font-semibold">Conversation not found</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          It may have been deleted, moved to another account, or the link may be incomplete.
        </p>
        <Link
          href="/"
          className="mt-5 inline-flex h-[var(--control-h-sm)] items-center rounded-md border border-border bg-surface px-3 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-surface-2"
        >
          Back to inbox
        </Link>
      </div>
    </main>
  );
}
