import Link from "next/link";

import { cn } from "@/lib/utils/cn";

export type SettingsSection =
  | "general"
  | "security"
  | "accounts"
  | "signatures"
  | "templates"
  | "formats"
  | "reading"
  | "composing"
  | "notifications"
  | "scheduling"
  | "labels"
  | "rules"
  | "shortcuts"
  | "data"
  | "about";

const SECTIONS: ReadonlyArray<{ id: SettingsSection; href: string; label: string }> = [
  { id: "general", href: "/settings/general", label: "General" },
  { id: "accounts", href: "/settings/accounts", label: "Accounts" },
  { id: "signatures", href: "/settings/signatures", label: "Signatures" },
  { id: "templates", href: "/settings/templates", label: "Templates" },
  { id: "formats", href: "/settings/formats", label: "Time & formats" },
  { id: "reading", href: "/settings/reading", label: "Reading" },
  { id: "composing", href: "/settings/composing", label: "Composing" },
  { id: "notifications", href: "/settings/notifications", label: "Notifications" },
  { id: "scheduling", href: "/settings/scheduling", label: "Scheduling" },
  { id: "rules", href: "/settings/rules", label: "Rules & filters" },
  { id: "labels", href: "/settings/labels", label: "Labels & folders" },
  { id: "shortcuts", href: "/settings/shortcuts", label: "Keyboard shortcuts" },
  { id: "data", href: "/settings/data", label: "Data & privacy" },
  { id: "about", href: "/settings/about", label: "About" },
  { id: "security", href: "/settings", label: "Security" },
];

/** Shared settings navigation. Add a section here when its page ships. */
export function SettingsNav({ active }: { active: SettingsSection }) {
  return (
    <nav aria-label="Settings" className="mt-6 flex gap-1 overflow-x-auto border-b border-border">
      {SECTIONS.map((section) => (
        <Link
          key={section.id}
          href={section.href}
          aria-current={active === section.id ? "page" : undefined}
          className={cn(
            "-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors",
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
            active === section.id
              ? "border-accent text-foreground"
              : "border-transparent text-muted-foreground hover:border-border-strong hover:text-foreground",
          )}
        >
          {section.label}
        </Link>
      ))}
    </nav>
  );
}
