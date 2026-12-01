"use client";

import { forwardRef, useImperativeHandle, useRef } from "react";
import Color from "@tiptap/extension-color";
import Placeholder from "@tiptap/extension-placeholder";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { TextStyle } from "@tiptap/extension-text-style";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";

import { plainTextToHtml } from "@/lib/mail/compose";
import { cn } from "@/lib/utils/cn";
import { ComposeToolbar } from "./compose-toolbar";

export interface ComposeEditorHandle {
  focus: () => void;
  getHtml: () => string;
  getText: () => string;
  setHtml: (html: string) => void;
  insertHtml: (html: string) => void;
  isEmpty: () => boolean;
}

interface ComposeEditorProps {
  initialHtml: string;
  signatureHtml?: string | undefined;
  plainMode: boolean;
  plainText: string;
  onPlainTextChange: (text: string) => void;
  onChange: (html: string, text: string) => void;
  onReady?: ((editor: Editor) => void) | undefined;
  className?: string | undefined;
}

/** Strip pasted styling and anything the email schema does not understand. */
function cleanPastedHtml(html: string): string {
  if (typeof DOMParser === "undefined") return html;
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed
    .querySelectorAll("script, style, iframe, object, embed, link, meta, form, input, button, svg")
    .forEach((element) => {
      element.remove();
    });
  for (const element of Array.from(parsed.body.querySelectorAll("*"))) {
    for (const attribute of Array.from(element.attributes)) {
      if (!["href", "title"].includes(attribute.name)) element.removeAttribute(attribute.name);
    }
  }
  return parsed.body.innerHTML;
}

/**
 * The rich-text composer body. Plain-text mode keeps the same draft and swaps
 * only the surface; switching back re-parses the text into safe paragraphs.
 */
export const ComposeEditor = forwardRef<ComposeEditorHandle, ComposeEditorProps>(
  function ComposeEditor(
    {
      initialHtml,
      signatureHtml,
      plainMode,
      plainText,
      onPlainTextChange,
      onChange,
      onReady,
      className,
    },
    ref,
  ) {
    const changeRef = useRef(onChange);
    const plainChangeRef = useRef(onPlainTextChange);
    const plainModeRef = useRef(plainMode);
    changeRef.current = onChange;
    plainChangeRef.current = onPlainTextChange;
    plainModeRef.current = plainMode;

    const editor = useEditor({
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3] },
          link: {
            openOnClick: false,
            autolink: true,
            linkOnPaste: true,
            HTMLAttributes: { rel: "noopener noreferrer nofollow" },
          },
        }),
        TaskList,
        TaskItem.configure({ nested: true }),
        Placeholder.configure({
          placeholder: "Write your message…",
        }),
        TextStyle,
        Color,
        Table.configure({ resizable: false }),
        TableRow,
        TableHeader,
        TableCell,
      ],
      content: initialHtml || "",
      immediatelyRender: false,
      editorProps: {
        attributes: {
          class: "tiptap compose-tiptap min-h-44 focus:outline-none",
          role: "textbox",
          "aria-label": "Message body",
          "aria-multiline": "true",
        },
        transformPastedHTML: cleanPastedHtml,
      },
      onCreate: ({ editor: instance }) => {
        if (!initialHtml.trim() && signatureHtml) {
          instance.commands.setContent(`<p></p>${signatureHtml}`, { emitUpdate: true });
          instance.commands.focus("start");
        }
        onReady?.(instance);
      },
      onUpdate: ({ editor: instance }) => {
        if (plainModeRef.current) return;
        changeRef.current(
          instance.getHTML(),
          instance.getText({ blockSeparator: "\n" }).slice(0, 500_000),
        );
      },
    });

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          editor?.commands.focus();
        },
        getHtml: () => editor?.getHTML() ?? "",
        getText: () => editor?.getText({ blockSeparator: "\n" }) ?? "",
        setHtml: (html: string) => {
          editor?.commands.setContent(html || "", { emitUpdate: true });
        },
        insertHtml: (html: string) => {
          editor?.chain().focus().insertContent(html).run();
        },
        isEmpty: () => !editor || editor.isEmpty,
      }),
      [editor],
    );

    if (plainMode) {
      return (
        <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
          <label htmlFor="compose-plain-text" className="sr-only">
            Message body, plain text
          </label>
          <textarea
            id="compose-plain-text"
            value={plainText}
            onChange={(event) => {
              plainChangeRef.current(event.target.value);
            }}
            spellCheck
            className="min-h-44 flex-1 resize-none bg-surface px-5 py-4 font-mono text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground"
            placeholder="Write your message in plain text…"
          />
          <p className="border-t border-border bg-surface-2 px-4 py-1.5 text-2xs text-muted-foreground">
            Plain text removes formatting. Switching back keeps line breaks and links you type.
          </p>
        </div>
      );
    }

    return (
      <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
        {editor ? <ComposeToolbar editor={editor} /> : null}
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {editor ? (
            <EditorContent editor={editor} className="text-sm leading-6 text-foreground" />
          ) : null}
        </div>
      </div>
    );
  },
);

/** Replaces the editor body from a plain-text value (used by conflict reload). */
export function composeHtmlFromText(text: string): string {
  return plainTextToHtml(text);
}
