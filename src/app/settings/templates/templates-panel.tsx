"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type SubmitEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { NotesEditor } from "@/components/ui/notes-editor";
import { summariseHtml } from "@/lib/signatures/signatures";
import { cn } from "@/lib/utils/cn";
import { createTemplateAction, deleteTemplateAction, updateTemplateAction } from "./actions";

export interface TemplateView {
  id: string;
  name: string;
  subject: string | null;
  bodyHtml: string;
  bodyText: string | null;
  variables: string[];
}

const inputClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none transition-colors focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

type Editor = { mode: "create" } | { mode: "edit"; template: TemplateView };

export function TemplatesPanel({ templates }: { templates: TemplateView[] }) {
  const router = useRouter();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleting, setDeleting] = useState<TemplateView | null>(null);
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [bodyHtml, setBodyHtml] = useState("");
  const [bodyText, setBodyText] = useState("");
  const [editorKey, setEditorKey] = useState(0);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  function openCreate() {
    setMessage("");
    setEditor({ mode: "create" });
    setName("");
    setSubject("");
    setBodyHtml("");
    setBodyText("");
    setEditorKey((key) => key + 1);
  }

  function openEdit(template: TemplateView) {
    setMessage("");
    setEditor({ mode: "edit", template });
    setName(template.name);
    setSubject(template.subject ?? "");
    setBodyHtml(template.bodyHtml);
    setBodyText(template.bodyText ?? "");
    setEditorKey((key) => key + 1);
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    const payload = {
      name,
      subject: subject.trim() === "" ? null : subject,
      bodyHtml,
      bodyText: bodyText.trim() === "" ? null : bodyText,
    };
    startTransition(async () => {
      const result =
        editor.mode === "create"
          ? await createTemplateAction(payload)
          : await updateTemplateAction({ id: editor.template.id, template: payload });
      if (!result.ok) {
        setMessage(result.error ?? "Could not save that template.");
        return;
      }
      setEditor(null);
      setMessage(editor.mode === "create" ? "Template created." : "Template updated.");
      router.refresh();
    });
  }

  function remove() {
    if (!deleting) return;
    const id = deleting.id;
    startTransition(async () => {
      const result = await deleteTemplateAction({ id });
      if (!result.ok) {
        setMessage(result.error ?? "Could not delete that template.");
        return;
      }
      setDeleting(null);
      setMessage("Template deleted.");
      router.refresh();
    });
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-surface p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Templates</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Reusable subjects and bodies for the composer. Insert variables such as{" "}
              <code className="rounded bg-surface-2 px-1 text-xs">{"{{name}}"}</code> and they are
              listed for the composer.
            </p>
          </div>
          <Button variant="primary" onClick={openCreate} disabled={pending}>
            New template
          </Button>
        </div>
        {message ? (
          <p role="status" className="mt-4 text-sm text-muted-foreground">
            {message}
          </p>
        ) : null}
      </section>

      <section className="rounded-xl border border-border bg-surface p-6">
        {templates.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border-strong p-6 text-center text-sm text-muted-foreground">
            No templates yet. Create one to reuse a message.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {templates.map((template) => (
              <li key={template.id} className="flex flex-wrap items-start gap-3 py-4">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold">{template.name}</p>
                  {template.subject ? (
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      Subject: {template.subject}
                    </p>
                  ) : null}
                  <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                    {summariseHtml(template.bodyHtml)}
                  </p>
                  {template.variables.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {template.variables.map((variable) => (
                        <span
                          key={variable}
                          className="rounded-full border border-border bg-surface-2 px-2 py-0.5 font-mono text-2xs text-muted-foreground"
                        >
                          {`{{${variable}}}`}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => {
                      openEdit(template);
                    }}
                  >
                    Edit
                  </Button>
                  <IconButton
                    label={`Delete ${template.name}`}
                    size="sm"
                    disabled={pending}
                    onClick={() => {
                      setDeleting(template);
                    }}
                  >
                    <Icon name="trash" size={15} />
                  </IconButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
        title={editor?.mode === "edit" ? "Edit template" : "New template"}
        description="Variables are detected automatically from {{name}} placeholders."
        className="w-[min(48rem,calc(100vw-2rem))]"
      >
        <form className="space-y-4" onSubmit={submit}>
          <label className="block text-sm font-medium">
            Name
            <input
              className={inputClass}
              maxLength={80}
              required
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </label>

          <label className="block text-sm font-medium">
            Subject
            <input
              className={inputClass}
              maxLength={200}
              placeholder="Optional"
              value={subject}
              onChange={(event) => {
                setSubject(event.target.value);
              }}
            />
          </label>

          <div>
            <p className="text-sm font-medium">Body</p>
            <div className="mt-2">
              <NotesEditor
                key={`template-${String(editorKey)}`}
                content={bodyHtml}
                onChange={setBodyHtml}
                placeholder="Write the reusable message…"
                ariaLabel="Template body"
              />
            </div>
          </div>

          <label className="block text-sm font-medium">
            Plain-text version
            <textarea
              className={cn(inputClass, "h-24 py-2")}
              maxLength={200_000}
              placeholder="Optional alternative for text-only readers"
              value={bodyText}
              onChange={(event) => {
                setBodyText(event.target.value);
              }}
            />
          </label>

          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setEditor(null);
              }}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={pending}>
              Save template
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete template?"
        description={deleting?.name}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setDeleting(null);
              }}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button variant="danger" loading={pending} onClick={remove}>
              Delete template
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted-foreground">
          Drafts created from this template keep their content.
        </p>
      </Dialog>
    </div>
  );
}
