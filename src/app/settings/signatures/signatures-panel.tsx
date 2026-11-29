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
import {
  assignSignatureAction,
  createSignatureAction,
  deleteSignatureAction,
  setDefaultSignatureAction,
  updateSignatureAction,
} from "./actions";

export interface SignatureView {
  id: string;
  name: string;
  bodyHtml: string;
  isDefault: boolean;
}

export interface AccountSignatureView {
  id: string;
  label: string;
  signatureId: string | null;
}

const inputClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none transition-colors focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

type Editor = { mode: "create" } | { mode: "edit"; signature: SignatureView };

export function SignaturesPanel({
  signatures,
  accounts,
}: {
  signatures: SignatureView[];
  accounts: AccountSignatureView[];
}) {
  const router = useRouter();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleting, setDeleting] = useState<SignatureView | null>(null);
  const [name, setName] = useState("");
  const [bodyHtml, setBodyHtml] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const [assignments, setAssignments] = useState<Record<string, string>>(
    Object.fromEntries(accounts.map((account) => [account.id, account.signatureId ?? ""])),
  );
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  function openCreate() {
    setMessage("");
    setEditor({ mode: "create" });
    setName("");
    setBodyHtml("");
    setIsDefault(signatures.length === 0);
    setEditorKey((key) => key + 1);
  }

  function openEdit(signature: SignatureView) {
    setMessage("");
    setEditor({ mode: "edit", signature });
    setName(signature.name);
    setBodyHtml(signature.bodyHtml);
    setIsDefault(signature.isDefault);
    setEditorKey((key) => key + 1);
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    const payload = { name, bodyHtml, isDefault };
    startTransition(async () => {
      const result =
        editor.mode === "create"
          ? await createSignatureAction(payload)
          : await updateSignatureAction({ id: editor.signature.id, signature: payload });
      if (!result.ok) {
        setMessage(result.error ?? "Could not save that signature.");
        return;
      }
      setEditor(null);
      setMessage(editor.mode === "create" ? "Signature created." : "Signature updated.");
      router.refresh();
    });
  }

  function makeDefault(signature: SignatureView) {
    startTransition(async () => {
      const result = await setDefaultSignatureAction({ id: signature.id });
      if (!result.ok) {
        setMessage(result.error ?? "Could not set the default signature.");
        return;
      }
      setMessage("Default signature updated.");
      router.refresh();
    });
  }

  function remove() {
    if (!deleting) return;
    const id = deleting.id;
    startTransition(async () => {
      const result = await deleteSignatureAction({ id });
      if (!result.ok) {
        setMessage(result.error ?? "Could not delete that signature.");
        return;
      }
      setDeleting(null);
      setMessage("Signature deleted.");
      router.refresh();
    });
  }

  function assign(account: AccountSignatureView, signatureId: string) {
    const previous = assignments[account.id] ?? "";
    setAssignments((current) => ({ ...current, [account.id]: signatureId }));
    startTransition(async () => {
      const result = await assignSignatureAction({
        accountId: account.id,
        signatureId: signatureId === "" ? null : signatureId,
      });
      if (!result.ok) {
        setAssignments((current) => ({ ...current, [account.id]: previous }));
        setMessage(result.error ?? "Could not assign that signature.");
        return;
      }
      setMessage(`Signature updated for ${account.label}.`);
      router.refresh();
    });
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-surface p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Signatures</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Reusable sign-offs for the composer. One signature is the default; each account can
              use its own.
            </p>
          </div>
          <Button
            variant="primary"
            onClick={openCreate}
            disabled={pending || signatures.length >= 20}
          >
            New signature
          </Button>
        </div>
        {message ? (
          <p role="status" className="mt-4 text-sm text-muted-foreground">
            {message}
          </p>
        ) : null}
      </section>

      <section className="rounded-xl border border-border bg-surface p-6">
        {signatures.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border-strong p-6 text-center text-sm text-muted-foreground">
            No signatures yet. Create one to append it to outgoing mail.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {signatures.map((signature) => (
              <li key={signature.id} className="flex flex-wrap items-start gap-3 py-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{signature.name}</span>
                    {signature.isDefault ? (
                      <span className="rounded-full border border-border px-2 py-0.5 text-2xs uppercase tracking-wide text-muted-foreground">
                        Default
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                    {summariseHtml(signature.bodyHtml)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {!signature.isDefault ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => {
                        makeDefault(signature);
                      }}
                    >
                      Make default
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => {
                      openEdit(signature);
                    }}
                  >
                    Edit
                  </Button>
                  <IconButton
                    label={`Delete ${signature.name}`}
                    size="sm"
                    disabled={pending}
                    onClick={() => {
                      setDeleting(signature);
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

      <section className="rounded-xl border border-border bg-surface p-6">
        <h2 className="text-lg font-semibold">Per-account signature</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Accounts without their own choice use the default signature.
        </p>
        {accounts.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">
            Connect an account to assign a signature to it.
          </p>
        ) : (
          <ul className="mt-4 space-y-3">
            {accounts.map((account) => (
              <li
                key={account.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3"
              >
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{account.label}</span>
                <select
                  aria-label={`Signature for ${account.label}`}
                  className={cn(inputClass, "mt-0 w-auto max-w-56")}
                  disabled={pending}
                  value={assignments[account.id] ?? ""}
                  onChange={(event) => {
                    assign(account, event.target.value);
                  }}
                >
                  <option value="">Use default</option>
                  {signatures.map((signature) => (
                    <option key={signature.id} value={signature.id}>
                      {signature.name}
                    </option>
                  ))}
                </select>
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
        title={editor?.mode === "edit" ? "Edit signature" : "New signature"}
        description="Signatures are plain rich text and are appended below your reply."
        className="w-[min(42rem,calc(100vw-2rem))]"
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

          <div>
            <p className="text-sm font-medium">Signature</p>
            <div className="mt-2 rounded-lg border border-border p-3">
              <NotesEditor
                key={`signature-${String(editorKey)}`}
                content={bodyHtml}
                onChange={setBodyHtml}
                placeholder="Kind regards, …"
                ariaLabel="Signature body"
                className="min-h-40"
              />
            </div>
          </div>

          <label className="flex items-start gap-3 rounded-lg border border-border p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={isDefault}
              onChange={(event) => {
                setIsDefault(event.target.checked);
              }}
            />
            <span>
              Use as the default signature
              <span className="mt-0.5 block text-xs text-muted-foreground">
                Accounts without their own signature use this one.
              </span>
            </span>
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
              Save signature
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete signature?"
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
              Delete signature
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted-foreground">
          Accounts assigned to it fall back to the default signature.
        </p>
      </Dialog>
    </div>
  );
}
