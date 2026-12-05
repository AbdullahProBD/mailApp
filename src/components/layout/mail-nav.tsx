import Link from "next/link";

import { Icon, type IconName } from "@/components/icons/icon";
import { cn } from "@/lib/utils/cn";

export type MailNavSection = "inbox" | "scheduled" | "batches";

const SECTIONS: ReadonlyArray<{ id: MailNavSection; href: string; label: string; icon: IconName }> =
  [
    { id: "inbox", href: "/", label: "Inbox", icon: "inbox" },
    { id: "scheduled", href: "/scheduled", label: "Scheduled", icon: "clock" },
    { id: "batches", href: "/scheduled/batches", label: "Batches", icon: "list" },
  ];

/** Primary mail navigation shared by the inbox, scheduled list and batches. */
export function MailNav({ active }: { active: MailNavSection }) {
  return (
    <nav aria-label="Mail" className="flex items-center gap-1">
      {SECTIONS.map((section) => (
        <Link
          key={section.id}
          href={section.href}
          aria-current={active === section.id ? "page" : undefined}
          className={cn(
            "inline-flex h-[var(--control-h-sm)] items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
            active === section.id
              ? "bg-accent-soft text-accent-soft-foreground"
              : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
          )}
        >
          <Icon name={section.icon} size={14} aria-hidden="true" />
          {section.label}
        </Link>
      ))}
    </nav>
  );
}
