"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type SubmitEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { LABEL_COLORS } from "@/lib/labels/labels";
import { cn } from "@/lib/utils/cn";
import { createLabelAction, deleteLabelAction, updateLabelAction } from "./actions";

export interface LabelView {
  id: string;
  name: string;
  color: string | null;
  parentId: string | null;
}

const inputClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none transition-colors focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

type Editor = { mode: "create" } | { mode: "edit"; label: LabelView };

export function LabelsPanel({ labels }: { labels: LabelView[] }) {
  const router = useRouter();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleting, setDeleting] = useState<LabelView | null>(null);
  const [name, setName] = useState("");
  const [color, setColor] = useState<string>(LABEL_COLORS[0]);
  const [parentId, setParentId] = useState("");
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  const topLevel = labels.filter((label) => !label.parentId);
  const childrenOf = (id: string) => labels.filter((label) => label.parentId === id);
  const editingId = editor?.mode === "edit" ? editor.label.id : null;
  const parentOptions = topLevel.filter((label) => label.id !== editingId);

  function openCreate() {
    setMessage("");
    setEditor({ mode: "create" });
    setName("");
    setColor(LABEL_COLORS[0]);
    setParentId("");
  }

  function openEdit(label: LabelView) {
    setMessage("");
    setEditor({ mode: "edit", label });
    setName(label.name);
    setColor(label.color ?? LABEL_COLORS[0]);
    setParentId(label.parentId ?? "");
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    const input = {
      name,
      color,
      parentId: parentId || null,
    };
    startTransition(async () => {
      const result =
        editor.mode === "create"
          ? await createLabelAction(input)
          : await updateLabelAction({ id: editor.label.id, label: input });
      if (!result.ok) {
        setMessage(result.error ?? "Could not save that label.");
        return;
      }
      setEditor(null);
      setMessage(editor.mode === "create" ? "Label created." : "Label updated.");
      router.refresh();
    });
  }

  function remove() {
    if (!deleting) return;
    const id = deleting.id;
    startTransition(async () => {
      const result = await deleteLabelAction({ id });
      if (!result.ok) {
        setMessage(result.error ?? "Could not delete that label.");
        return;
      }
      setDeleting(null);
      setMessage("Label deleted. Its child labels moved to the top level.");
      router.refresh();
    });
  }

  function LabelRow({ label, nested = false }: { label: LabelView; nested?: boolean }) {
    return (
      <li className={cn("flex items-center gap-3 py-3", nested && "pl-8")}>
        <span
          aria-hidden="true"
          className="size-3 shrink-0 rounded-full"
          style={{ backgroundColor: label.color ?? LABEL_COLORS[0] }}
        />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{label.name}</span>
        {nested ? (
          <span className="text-2xs uppercase tracking-wide text-muted-foreground">Nested</span>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            openEdit(label);
          }}
        >
          Edit
        </Button>
        <IconButton
          label={`Delete ${label.name}`}
          size="sm"
          disabled={pending}
          onClick={() => {
            setDeleting(label);
          }}
        >
          <Icon name="trash" size={15} />
        </IconButton>
      </li>
    );
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-surface p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Labels</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Labels are available to every account. Folders imported from providers appear here
              after the mail engine lands.
            </p>
          </div>
          <Button variant="primary" onClick={openCreate} disabled={pending}>
            New label
          </Button>
        </div>
        {message ? (
          <p role="status" className="mt-4 text-sm text-muted-foreground">
            {message}
          </p>
        ) : null}
      </section>

      <section className="rounded-xl border border-border bg-surface p-6">
        {labels.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border-strong p-6 text-center text-sm text-muted-foreground">
            No labels yet. Create one to start organising mail.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {topLevel.map((label) => (
              <li key={label.id} className="list-none">
                <ul>
                  <LabelRow label={label} />
                  {childrenOf(label.id).map((child) => (
                    <LabelRow key={child.id} label={child} nested />
                  ))}
                </ul>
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
        title={editor?.mode === "edit" ? "Edit label" : "New label"}
        description="Labels are global and can be nested one level deep."
      >
        <form className="space-y-4" onSubmit={submit}>
          <label className="block text-sm font-medium">
            Name
            <input
              className={inputClass}
              maxLength={60}
              required
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </label>

          <div>
            <p className="text-sm font-medium">Colour</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {LABEL_COLORS.map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-label={option}
                  aria-pressed={color === option}
                  onClick={() => {
                    setColor(option);
                  }}
                  className={cn(
                    "size-7 rounded-full border-2 transition-transform focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
                    color === option
                      ? "scale-110 border-foreground"
                      : "border-transparent hover:scale-105",
                  )}
                  style={{ backgroundColor: option }}
                />
              ))}
              <input
                type="color"
                aria-label="Custom label colour"
                value={color}
                onChange={(event) => {
                  setColor(event.target.value);
                }}
                className="h-8 w-10 cursor-pointer rounded border border-border bg-surface"
              />
            </div>
          </div>

          <label className="block text-sm font-medium">
            Parent label
            <select
              className={inputClass}
              value={parentId}
              onChange={(event) => {
                setParentId(event.target.value);
              }}
            >
              <option value="">Top level</option>
              {parentOptions.map((label) => (
                <option key={label.id} value={label.id}>
                  {label.name}
                </option>
              ))}
            </select>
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
              Save label
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete label?"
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
              Delete label
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted-foreground">
          Messages keep their mail but lose this label. Any nested labels move to the top level.
        </p>
      </Dialog>
    </div>
  );
}
