import { z } from "zod";

/**
 * Mail keyboard shortcuts: defaults, canonical binding strings and helpers
 * shared by the settings UI and the owner-profile repository.
 *
 * A binding is `[mod+][shift+][alt+]key`, where `mod` is Command on macOS and
 * Control elsewhere. Client-safe: no server imports.
 */

export const SHORTCUT_ACTION_IDS = [
  "compose",
  "reply",
  "reply_all",
  "forward",
  "archive",
  "delete",
  "mark_read",
  "mark_unread",
  "star",
  "search",
  "next_message",
  "previous_message",
  "command_palette",
  "show_shortcuts",
] as const;

export type ShortcutActionId = (typeof SHORTCUT_ACTION_IDS)[number];

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  group: "Mail" | "Navigation";
  defaultBinding: string;
  description: string;
}

export const SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    id: "compose",
    label: "Compose message",
    group: "Mail",
    defaultBinding: "c",
    description: "Open a new message.",
  },
  {
    id: "reply",
    label: "Reply",
    group: "Mail",
    defaultBinding: "r",
    description: "Reply to the selected message.",
  },
  {
    id: "reply_all",
    label: "Reply all",
    group: "Mail",
    defaultBinding: "a",
    description: "Reply to the sender and every recipient.",
  },
  {
    id: "forward",
    label: "Forward",
    group: "Mail",
    defaultBinding: "f",
    description: "Forward the selected message.",
  },
  {
    id: "archive",
    label: "Archive",
    group: "Mail",
    defaultBinding: "e",
    description: "Archive the selected messages.",
  },
  {
    id: "delete",
    label: "Delete",
    group: "Mail",
    defaultBinding: "#",
    description: "Move the selected messages to Trash.",
  },
  {
    id: "mark_read",
    label: "Mark as read",
    group: "Mail",
    defaultBinding: "shift+i",
    description: "Mark the selected messages as read.",
  },
  {
    id: "mark_unread",
    label: "Mark as unread",
    group: "Mail",
    defaultBinding: "shift+u",
    description: "Mark the selected messages as unread.",
  },
  {
    id: "star",
    label: "Toggle star",
    group: "Mail",
    defaultBinding: "s",
    description: "Star or unstar the selected messages.",
  },
  {
    id: "search",
    label: "Search mail",
    group: "Navigation",
    defaultBinding: "/",
    description: "Focus the search field.",
  },
  {
    id: "next_message",
    label: "Next message",
    group: "Navigation",
    defaultBinding: "j",
    description: "Move down the list.",
  },
  {
    id: "previous_message",
    label: "Previous message",
    group: "Navigation",
    defaultBinding: "k",
    description: "Move up the list.",
  },
  {
    id: "command_palette",
    label: "Command palette",
    group: "Navigation",
    defaultBinding: "mod+k",
    description: "Jump to any action or folder.",
  },
  {
    id: "show_shortcuts",
    label: "Show shortcuts",
    group: "Navigation",
    defaultBinding: "?",
    description: "Open this shortcut reference anywhere.",
  },
];

export const DEFAULT_SHORTCUT_BINDINGS = Object.fromEntries(
  SHORTCUTS.map((shortcut) => [shortcut.id, shortcut.defaultBinding]),
) as Record<ShortcutActionId, string>;

const BINDING_PATTERN =
  /^(?:mod\+)?(?:shift\+)?(?:alt\+)?(?:[a-z0-9]|enter|backspace|delete|arrowup|arrowdown|arrowleft|arrowright|\/|\?|#)$/u;

export const shortcutBindingSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(BINDING_PATTERN, "Use a key with optional mod, shift or alt");

/** Stored overrides may cover any subset of actions. */
export const shortcutOverridesSchema = z.partialRecord(
  z.enum(SHORTCUT_ACTION_IDS),
  shortcutBindingSchema,
);

export type ShortcutOverrides = z.infer<typeof shortcutOverridesSchema>;

/** Merges stored overrides over the defaults, ignoring malformed data. */
export function resolveShortcutBindings(value: unknown): Record<ShortcutActionId, string> {
  const parsed = shortcutOverridesSchema.safeParse(value);
  if (!parsed.success) return { ...DEFAULT_SHORTCUT_BINDINGS };
  return { ...DEFAULT_SHORTCUT_BINDINGS, ...parsed.data };
}

/** Returns the other action already using this binding, if any. */
export function findShortcutConflict(
  bindings: Record<ShortcutActionId, string>,
  actionId: ShortcutActionId,
): ShortcutActionId | null {
  const binding = bindings[actionId];
  for (const shortcut of SHORTCUTS) {
    if (shortcut.id !== actionId && bindings[shortcut.id] === binding) return shortcut.id;
  }
  return null;
}

const RESERVED_BINDINGS = new Set([
  "mod+w",
  "mod+t",
  "mod+n",
  "mod+q",
  "mod+l",
  "mod+r",
  "mod+p",
  "mod+shift+i",
  "mod+shift+j",
  "mod+shift+c",
]);

/** Browser-reserved combinations cannot be captured reliably. */
export function isReservedBinding(binding: string): boolean {
  return RESERVED_BINDINGS.has(binding);
}

const NAMED_KEYS: Record<string, string> = {
  Enter: "enter",
  Backspace: "backspace",
  Delete: "delete",
  ArrowUp: "arrowup",
  ArrowDown: "arrowdown",
  ArrowLeft: "arrowleft",
  ArrowRight: "arrowright",
};

export interface ShortcutKeyEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * Converts a keydown event into a canonical binding. Returns null for modifier
 * keys, Escape (used to cancel capture) and keys we cannot store.
 */
export function bindingFromKeyEvent(event: ShortcutKeyEvent): string | null {
  if (["Control", "Shift", "Alt", "Meta", "CapsLock", "Tab", "Escape"].includes(event.key)) {
    return null;
  }

  const named = NAMED_KEYS[event.key];
  let key: string;
  if (named) {
    key = named;
  } else if (event.key.length === 1) {
    key = event.key.toLowerCase();
    if (!/[a-z0-9/?#]/u.test(key)) return null;
  } else {
    return null;
  }

  const symbol = key.length === 1 && !/[a-z0-9]/u.test(key);
  const parts: string[] = [];
  if (event.metaKey || event.ctrlKey) parts.push("mod");
  if (event.shiftKey && !symbol) parts.push("shift");
  if (event.altKey) parts.push("alt");
  parts.push(key);
  return parts.join("+");
}

const KEY_LABELS: Record<string, string> = {
  enter: "Enter",
  backspace: "Backspace",
  delete: "Delete",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
};

/** Human-readable binding; macOS uses symbols and no separators. */
export function formatBinding(binding: string, mac: boolean): string {
  const parts = binding.split("+").map((part) => {
    if (part === "mod") return mac ? "⌘" : "Ctrl";
    if (part === "shift") return mac ? "⇧" : "Shift";
    if (part === "alt") return mac ? "⌥" : "Alt";
    if (KEY_LABELS[part]) return KEY_LABELS[part];
    return part.toUpperCase();
  });
  return mac ? parts.join("") : parts.join("+");
}
