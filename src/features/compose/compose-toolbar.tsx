"use client";

import { useState } from "react";
import type { Editor } from "@tiptap/react";

import { Icon } from "@/components/icons/icon";
import { IconButton } from "@/components/ui/icon-button";
import { Popover } from "@/components/ui/popover";
import { cn } from "@/lib/utils/cn";

const COLOURS = [
  { name: "Ink", value: "#374151" },
  { name: "Red", value: "#dc2626" },
  { name: "Orange", value: "#ea580c" },
  { name: "Green", value: "#16a34a" },
  { name: "Blue", value: "#2563eb" },
  { name: "Violet", value: "#9333ea" },
] as const;

function ToolButton({
  label,
  active = false,
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <IconButton
      label={label}
      size="sm"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "rounded-sm",
        active && "bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent",
      )}
    >
      {children}
    </IconButton>
  );
}

function LinkControl({ editor }: { editor: Editor }) {
  const [value, setValue] = useState("");
  return (
    <Popover
      trigger={<Icon name="link" size={15} />}
      triggerLabel="Add or edit link"
      triggerClassName={cn(
        "inline-flex size-8 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground",
        editor.isActive("link") && "bg-accent-soft text-accent",
      )}
      align="start"
    >
      {(close) => (
        <form
          className="w-64 space-y-2 p-1"
          onSubmit={(event) => {
            event.preventDefault();
            const raw = value.trim();
            let url: URL;
            try {
              url = new URL(raw);
            } catch {
              return;
            }
            if (!["http:", "https:", "mailto:"].includes(url.protocol)) return;
            editor.chain().focus().extendMarkRange("link").setLink({ href: raw }).run();
            close();
          }}
        >
          <label className="block text-xs font-medium text-foreground" htmlFor="compose-link-url">
            Link address
          </label>
          <input
            id="compose-link-url"
            type="url"
            inputMode="url"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
            }}
            placeholder="https://example.com"
            className="h-9 w-full rounded-md border border-border bg-surface px-2 text-sm outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]"
          />
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                editor.chain().focus().unsetLink().run();
                close();
              }}
              className="text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              Remove
            </button>
            <button
              type="submit"
              className="rounded-md bg-accent px-2.5 py-1.5 text-xs font-semibold text-accent-foreground"
            >
              Apply
            </button>
          </div>
        </form>
      )}
    </Popover>
  );
}

function ColourControl({ editor }: { editor: Editor }) {
  return (
    <Popover
      trigger={
        <span className="inline-flex flex-col items-center gap-0.5 text-xs font-semibold leading-none">
          A<span aria-hidden="true" className="h-0.5 w-3 rounded-full bg-danger" />
        </span>
      }
      triggerLabel="Text colour"
      triggerClassName="inline-flex size-8 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground"
    >
      {(close) => (
        <div className="grid w-40 grid-cols-3 gap-1 p-1">
          {COLOURS.map((colour) => (
            <button
              key={colour.value}
              type="button"
              title={colour.name}
              aria-label={colour.name}
              onClick={() => {
                editor.chain().focus().setColor(colour.value).run();
                close();
              }}
              className="flex h-8 items-center justify-center rounded-sm border border-border hover:bg-surface-2"
            >
              <span
                aria-hidden="true"
                className="size-4 rounded-full"
                style={{ backgroundColor: colour.value }}
              />
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              editor.chain().focus().unsetColor().run();
              close();
            }}
            className="col-span-3 rounded-sm px-2 py-1 text-xs text-muted-foreground hover:bg-surface-2 hover:text-foreground"
          >
            Default colour
          </button>
        </div>
      )}
    </Popover>
  );
}

function HeadingControl({ editor }: { editor: Editor }) {
  const current = editor.isActive("heading", { level: 1 })
    ? "Heading 1"
    : editor.isActive("heading", { level: 2 })
      ? "Heading 2"
      : editor.isActive("heading", { level: 3 })
        ? "Heading 3"
        : "Paragraph";
  return (
    <Popover
      trigger={<span className="px-1 text-2xs font-medium text-foreground">{current}</span>}
      triggerLabel={`Text style: ${current}`}
      triggerClassName="inline-flex h-8 min-w-20 items-center justify-center rounded-sm border border-transparent px-1 text-muted-foreground hover:bg-surface-3 hover:text-foreground"
    >
      {(close) => (
        <div className="grid w-40 gap-0.5 p-1">
          {[
            { label: "Paragraph", level: null },
            { label: "Heading 1", level: 1 },
            { label: "Heading 2", level: 2 },
            { label: "Heading 3", level: 3 },
          ].map((entry) => (
            <button
              key={entry.label}
              type="button"
              onClick={() => {
                const chain = editor.chain().focus();
                if (entry.level === null) chain.setParagraph().run();
                else chain.toggleHeading({ level: entry.level as 1 | 2 | 3 }).run();
                close();
              }}
              className={cn(
                "rounded-sm px-2 py-1.5 text-left text-sm text-foreground hover:bg-surface-2",
                (entry.level === null && editor.isActive("paragraph")) ||
                  (entry.level !== null && editor.isActive("heading", { level: entry.level }))
                  ? "bg-accent-soft font-medium text-accent"
                  : "",
              )}
            >
              {entry.label}
            </button>
          ))}
        </div>
      )}
    </Popover>
  );
}

export function ComposeToolbar({ editor }: { editor: Editor }) {
  return (
    <div
      role="toolbar"
      aria-label="Message formatting"
      className="flex flex-wrap items-center gap-0.5 border-b border-border bg-surface-2 px-2 py-1"
    >
      <HeadingControl editor={editor} />
      <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
      <ToolButton
        label="Bold"
        active={editor.isActive("bold")}
        onClick={() => {
          editor.chain().focus().toggleBold().run();
        }}
      >
        <Icon name="bold" size={15} />
      </ToolButton>
      <ToolButton
        label="Italic"
        active={editor.isActive("italic")}
        onClick={() => {
          editor.chain().focus().toggleItalic().run();
        }}
      >
        <Icon name="italic" size={15} />
      </ToolButton>
      <ToolButton
        label="Underline"
        active={editor.isActive("underline")}
        onClick={() => {
          editor.chain().focus().toggleUnderline().run();
        }}
      >
        <span className="text-xs font-semibold underline underline-offset-2">U</span>
      </ToolButton>
      <ToolButton
        label="Strikethrough"
        active={editor.isActive("strike")}
        onClick={() => {
          editor.chain().focus().toggleStrike().run();
        }}
      >
        <span className="text-xs font-semibold line-through">S</span>
      </ToolButton>
      <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
      <ToolButton
        label="Bullet list"
        active={editor.isActive("bulletList")}
        onClick={() => {
          editor.chain().focus().toggleBulletList().run();
        }}
      >
        <Icon name="list" size={15} />
      </ToolButton>
      <ToolButton
        label="Numbered list"
        active={editor.isActive("orderedList")}
        onClick={() => {
          editor.chain().focus().toggleOrderedList().run();
        }}
      >
        <span className="text-xs font-semibold">1.</span>
      </ToolButton>
      <ToolButton
        label="Checklist"
        active={editor.isActive("taskList")}
        onClick={() => {
          editor.chain().focus().toggleTaskList().run();
        }}
      >
        <Icon name="check-circle" size={15} />
      </ToolButton>
      <ToolButton
        label="Quote"
        active={editor.isActive("blockquote")}
        onClick={() => {
          editor.chain().focus().toggleBlockquote().run();
        }}
      >
        <span className="font-serif text-base leading-none">”</span>
      </ToolButton>
      <ToolButton
        label="Code block"
        active={editor.isActive("codeBlock")}
        onClick={() => {
          editor.chain().focus().toggleCodeBlock().run();
        }}
      >
        <span className="font-mono text-2xs font-semibold">{"</>"}</span>
      </ToolButton>
      <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
      <LinkControl editor={editor} />
      <ColourControl editor={editor} />
      <ToolButton
        label="Insert table"
        active={editor.isActive("table")}
        onClick={() => {
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
        }}
      >
        <span className="grid size-3.5 grid-cols-2 gap-px" aria-hidden="true">
          <span className="rounded-[1px] border border-current" />
          <span className="rounded-[1px] border border-current" />
          <span className="rounded-[1px] border border-current" />
          <span className="rounded-[1px] border border-current" />
        </span>
      </ToolButton>
      {editor.isActive("table") ? (
        <ToolButton
          label="Delete table"
          onClick={() => {
            editor.chain().focus().deleteTable().run();
          }}
        >
          <Icon name="trash" size={14} />
        </ToolButton>
      ) : null}
      <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
      <ToolButton
        label="Undo"
        disabled={!editor.can().undo()}
        onClick={() => {
          editor.chain().focus().undo().run();
        }}
      >
        <Icon name="arrow-left" size={15} />
      </ToolButton>
      <ToolButton
        label="Redo"
        disabled={!editor.can().redo()}
        onClick={() => {
          editor.chain().focus().redo().run();
        }}
      >
        <Icon name="arrow-right" size={15} />
      </ToolButton>
    </div>
  );
}
