"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { Icon, type IconName } from "@/components/icons/icon";
import { cn } from "@/lib/utils/cn";
import { Kbd } from "./kbd";

export interface MenuItem {
  type: "item";
  value: string;
  label: ReactNode;
  icon?: IconName;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  onSelect?: () => void;
}

export interface MenuSubmenu {
  type: "submenu";
  value: string;
  label: ReactNode;
  items: MenuEntry[];
  icon?: IconName;
  disabled?: boolean;
}

export interface MenuSeparator {
  type: "separator";
}

export interface MenuLabel {
  type: "label";
  label: ReactNode;
}

export type MenuEntry = MenuItem | MenuSubmenu | MenuSeparator | MenuLabel;

export interface DropdownMenuProps {
  /** In contextMenu mode, this is the content area that opens the menu. */
  trigger: ReactNode;
  items: MenuEntry[];
  triggerClassName?: string;
  triggerLabel?: string;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  className?: string;
  contextMenu?: boolean;
}

function pathKey(path: string[]): string {
  return JSON.stringify(path);
}

function firstEnabledItem(menu: HTMLDivElement | null): HTMLButtonElement | undefined {
  return (
    menu?.querySelector<HTMLButtonElement>(
      ':scope > [data-menu-entry] > [role="menuitem"]:not(:disabled)',
    ) ?? undefined
  );
}

/**
 * An accessible action menu with nested submenus, context-menu invocation, and
 * arrow/Home/End/Escape keyboard support. Selecting an item closes the menu.
 */
export function DropdownMenu({
  trigger,
  items,
  triggerClassName,
  triggerLabel,
  disabled = false,
  align = "start",
  className,
  contextMenu = false,
}: DropdownMenuProps) {
  const [open, setOpen] = useState(false);
  const [openPath, setOpenPath] = useState<string[]>([]);
  const [contextPoint, setContextPoint] = useState<{ x: number; y: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRefs = useRef(new Map<string, HTMLDivElement>());
  const typeahead = useRef({ buffer: "", timer: 0 });
  const pendingFocus = useRef<{
    path: string[];
    target: "first" | "parent";
    value?: string;
  } | null>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    firstEnabledItem(menuRefs.current.get(pathKey([])) ?? null)?.focus();
  }, [open]);

  useEffect(() => {
    if (pendingFocus.current === null) return;
    const pending = pendingFocus.current;
    pendingFocus.current = null;
    const focusPath = pending.target === "parent" ? pending.path.slice(0, -1) : pending.path;
    const menu = menuRefs.current.get(pathKey(focusPath));
    if (pending.target === "parent") {
      menu
        ?.querySelector<HTMLButtonElement>(
          `[data-submenu-value="${CSS.escape(pending.value ?? "")}"]`,
        )
        ?.focus();
      return;
    }
    firstEnabledItem(menu ?? null)?.focus();
  }, [openPath]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        setOpenPath([]);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  useEffect(() => {
    if (!contextMenu || !open || !contextPoint) return;
    const frame = requestAnimationFrame(() => {
      const rect = menuRefs.current.get(pathKey([]))?.getBoundingClientRect();
      if (!rect) return;
      setContextPoint((point) => {
        if (!point) return point;
        const next = {
          x: Math.max(0, Math.min(point.x, window.innerWidth - rect.width)),
          y: Math.max(0, Math.min(point.y, window.innerHeight - rect.height)),
        };
        return next.x === point.x && next.y === point.y ? point : next;
      });
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [contextMenu, open, contextPoint]);

  function close() {
    setOpen(false);
    setOpenPath([]);
    if (contextMenu) rootRef.current?.focus();
    else triggerRef.current?.focus();
  }

  function showContextMenu(x: number, y: number) {
    setContextPoint({ x, y });
    setOpenPath([]);
    setOpen(true);
    requestAnimationFrame(() => {
      firstEnabledItem(menuRefs.current.get(pathKey([])) ?? null)?.focus();
    });
  }

  function closeSubmenu(path: string[]) {
    const parentPath = path.slice(0, -1);
    setOpenPath(parentPath);
    pendingFocus.current = {
      path,
      target: "parent",
      value: path[path.length - 1] ?? "",
    };
  }

  function openSubmenu(path: string[], focusFirst: boolean) {
    setOpenPath(path);
    if (focusFirst) pendingFocus.current = { path, target: "first" };
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>, path: string[]) {
    const menu = event.currentTarget;
    const enabled = Array.from(
      menu.querySelectorAll<HTMLButtonElement>(
        ':scope > [data-menu-entry] > [role="menuitem"]:not(:disabled)',
      ),
    );
    if (enabled.length === 0) return;

    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>('[role="menuitem"]')
        : null;
    const current =
      target && target.parentElement?.parentElement === menu ? enabled.indexOf(target) : -1;

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const position = current < 0 ? (delta > 0 ? 0 : enabled.length - 1) : current + delta;
      enabled[(position + enabled.length) % enabled.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      (event.key === "Home" ? enabled[0] : enabled[enabled.length - 1])?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (path.length > 0) closeSubmenu(path);
      else close();
    } else if (event.key === "ArrowLeft" && path.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      closeSubmenu(path);
    } else if (event.key === "ArrowRight" && target?.dataset.submenuPath) {
      let submenuPath: string[];
      try {
        submenuPath = JSON.parse(target.dataset.submenuPath) as string[];
      } catch {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      openSubmenu(submenuPath, true);
    } else if (event.key === "Tab") {
      close();
    } else if (
      event.key.length === 1 &&
      /\S/u.test(event.key) &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      const now = event.timeStamp;
      if (now - typeahead.current.timer > 600) typeahead.current.buffer = "";
      typeahead.current.timer = now;
      typeahead.current.buffer += event.key.toLowerCase();
      const query = typeahead.current.buffer;
      const match = enabled.find((button) =>
        button.textContent.trim().toLowerCase().startsWith(query),
      );
      match?.focus();
    }
  }

  function renderMenu(entries: MenuEntry[], path: string[], root = false): ReactNode {
    const key = pathKey(path);
    const isOpen =
      open &&
      (root ||
        (path.length <= openPath.length && path.every((part, index) => openPath[index] === part)));

    return (
      <div
        ref={(element) => {
          if (element) menuRefs.current.set(key, element);
          else menuRefs.current.delete(key);
        }}
        id={`${id}-${root ? "root" : path.map((part) => encodeURIComponent(part)).join("-")}`}
        data-menu-path={key}
        role="menu"
        aria-label={root ? (triggerLabel ?? "Actions") : undefined}
        aria-labelledby={
          root ? undefined : `${id}-submenu-trigger-${encodeURIComponent(path.join("/"))}`
        }
        onKeyDown={(event) => {
          onMenuKeyDown(event, path);
        }}
        className={cn(
          "min-w-56 rounded-lg border border-border bg-surface p-1.5 text-foreground shadow-lg",
          "open:animate-[dialog-in_var(--motion-fast)_var(--ease-out)]",
          root && !contextMenu && "absolute z-[var(--z-dropdown)] top-[calc(100%+0.375rem)]",
          root && align === "start" && !contextMenu && "left-0",
          root && align === "end" && !contextMenu && "right-0",
          root && align === "center" && !contextMenu && "left-1/2 -translate-x-1/2",
          !root && "absolute left-[calc(100%+0.25rem)] top-0 z-[var(--z-dropdown)]",
          className,
          !isOpen && "hidden",
        )}
        style={
          root && contextMenu && contextPoint
            ? { position: "fixed", left: contextPoint.x, top: contextPoint.y, zIndex: 1000 }
            : undefined
        }
      >
        {entries.map((entry, index) => {
          if (entry.type === "separator") {
            return (
              <div
                key={`sep-${pathKey(path)}-${String(index)}`}
                role="separator"
                className="my-1 h-px bg-border"
              />
            );
          }
          if (entry.type === "label") {
            return (
              <div
                key={`label-${pathKey(path)}-${String(index)}`}
                className="px-2 py-1.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground"
              >
                {entry.label}
              </div>
            );
          }

          const entryPath = [...path, entry.value];
          const submenu = entry.type === "submenu";
          const childOpen =
            submenu &&
            openPath.length >= entryPath.length &&
            entryPath.every((part, pathIndex) => openPath[pathIndex] === part);
          return (
            <div key={`${pathKey(path)}-${entry.value}`} data-menu-entry className="relative">
              <button
                type="button"
                role="menuitem"
                id={
                  submenu
                    ? `${id}-submenu-trigger-${encodeURIComponent(entryPath.join("/"))}`
                    : undefined
                }
                aria-haspopup={submenu ? "menu" : undefined}
                aria-expanded={submenu ? childOpen : undefined}
                aria-controls={
                  submenu
                    ? `${id}-${entryPath.map((part) => encodeURIComponent(part)).join("-")}`
                    : undefined
                }
                data-submenu-path={submenu ? JSON.stringify(entryPath) : undefined}
                data-submenu-value={submenu ? entry.value : undefined}
                disabled={entry.disabled}
                onPointerEnter={() => {
                  if (submenu) setOpenPath(entryPath);
                  else if (openPath.length > path.length) setOpenPath(path);
                }}
                onClick={() => {
                  if (submenu) {
                    if (childOpen) setOpenPath(path);
                    else openSubmenu(entryPath, true);
                  } else {
                    entry.onSelect?.();
                    close();
                  }
                }}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                  "hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                  entry.type === "item" && entry.danger ? "text-danger" : "text-foreground",
                )}
              >
                {entry.icon ? (
                  <span aria-hidden="true" className="text-muted-foreground">
                    <Icon name={entry.icon} size={16} />
                  </span>
                ) : null}
                <span className="flex-1 truncate">{entry.label}</span>
                {entry.type === "item" && entry.shortcut ? <Kbd>{entry.shortcut}</Kbd> : null}
                {submenu ? (
                  <Icon name="chevron-right" size={16} className="text-muted-foreground" />
                ) : null}
              </button>
              {submenu && childOpen ? renderMenu(entry.items, entryPath) : null}
            </div>
          );
        })}
      </div>
    );
  }

  if (contextMenu) {
    return (
      <div
        ref={(element) => {
          containerRef.current = element;
          rootRef.current = element;
        }}
        role="group"
        aria-label={triggerLabel ?? "Context menu"}
        tabIndex={0}
        className={cn("relative", triggerClassName)}
        onContextMenu={(event) => {
          event.preventDefault();
          showContextMenu(event.clientX, event.clientY);
        }}
        onKeyDown={(event) => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            showContextMenu(rect.left, rect.bottom);
          }
        }}
      >
        {trigger}
        {renderMenu(items, [], true)}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="relative inline-block">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        disabled={disabled}
        onClick={() => {
          setOpenPath([]);
          setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setOpenPath([]);
            setOpen(true);
          }
        }}
        className={triggerClassName}
      >
        {trigger}
      </button>
      {renderMenu(items, [], true)}
    </div>
  );
}

export interface ContextMenuProps {
  children: ReactNode;
  items: MenuEntry[];
  label: string;
  className?: string;
}

/** Right-click and ContextMenu/Shift+F10 menu for a content region. */
export function ContextMenu({ children, items, label, className }: ContextMenuProps) {
  const props: DropdownMenuProps = {
    trigger: children,
    triggerLabel: label,
    items,
    contextMenu: true,
  };
  if (className !== undefined) props.triggerClassName = className;
  return <DropdownMenu {...props} />;
}
