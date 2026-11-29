"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type SubmitEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/utils/cn";
import { beginStepUpAction, completeStepUpAction } from "../actions";
import { deleteAllDataAction, importDataAction } from "./actions";

const inputClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none transition-colors focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

const downloadLinkClass =
  "inline-flex h-[var(--control-h-md)] items-center justify-center gap-2 rounded-md border border-border bg-surface px-[var(--control-px)] text-sm font-medium text-foreground shadow-xs transition-colors hover:border-border-strong hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]";

type StepUpChallenge = {
  challengeId: string;
  challengeToken: string;
  mfaType: "totp" | "email_otp";
};

export function DataPrivacyPanel({ ownerEmail }: { ownerEmail: string }) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [importError, setImportError] = useState("");
  const [importPayload, setImportPayload] = useState<unknown>(null);
  const [importName, setImportName] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [stepUpNeeded, setStepUpNeeded] = useState(false);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<StepUpChallenge | null>(null);
  const [pending, startTransition] = useTransition();

  function readFile(file: File | undefined) {
    setImportError("");
    setImportPayload(null);
    setImportName("");
    if (!file) return;
    if (file.size > 2_000_000) {
      setImportError("That file is larger than 2 MB. Export files are much smaller.");
      return;
    }
    startTransition(async () => {
      try {
        const text = await file.text();
        const parsed: unknown = JSON.parse(text);
        setImportPayload(parsed);
        setImportName(file.name);
      } catch {
        setImportError("That file is not valid JSON.");
      }
    });
  }

  function runImport() {
    if (importPayload === null) return;
    setImportError("");
    setMessage("");
    startTransition(async () => {
      const result = await importDataAction(importPayload);
      if (!result.ok) {
        setImportError(
          result.error === "invalid"
            ? "That file is not a MailApp export, or one of its values is invalid."
            : result.error === "rate"
              ? "Too many imports. Try again in an hour."
              : "Could not import that file.",
        );
        return;
      }
      setMessage(
        `Import complete: ${String(result.labelsAdded)} labels, ${String(result.rulesAdded)} rules, ${String(result.signaturesAdded)} signatures and ${String(result.templatesAdded)} templates added, settings applied. ${String(result.labelsSkipped + result.rulesSkipped + result.signaturesSkipped + result.templatesSkipped)} duplicates skipped.`,
      );
      setImportPayload(null);
      setImportName("");
      router.refresh();
    });
  }

  function resetDelete() {
    setDeleting(false);
    setConfirmEmail("");
    setDeleteError("");
    setStepUpNeeded(false);
    setPassword("");
    setCode("");
    setChallenge(null);
  }

  function finishDelete() {
    setMessage("All mail data, labels, rules and saved content were deleted.");
    resetDelete();
    router.refresh();
  }

  function attemptDelete() {
    startTransition(async () => {
      const result = await deleteAllDataAction({ confirmEmail });
      if (!result.ok) {
        if (result.error === "step-up") {
          setStepUpNeeded(true);
          setDeleteError("Confirm your password and security code to continue.");
        } else if (result.error === "confirm") {
          setDeleteError("Type the owner email exactly to confirm.");
        } else {
          setDeleteError("Could not delete data. Try again.");
        }
        return;
      }
      finishDelete();
    });
  }

  function verifyStepUp(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setDeleteError("");
    startTransition(async () => {
      if (!challenge) {
        const started = await beginStepUpAction({ password });
        if (!started.ok) {
          setDeleteError("Could not verify your password or send a security code.");
          return;
        }
        setChallenge({
          challengeId: started.challengeId,
          challengeToken: started.challengeToken,
          mfaType: started.mfaType,
        });
        setPassword("");
        return;
      }

      const verified = await completeStepUpAction({ ...challenge, code });
      if (!verified.ok) {
        setDeleteError("That code could not be verified. Check it and try again.");
        return;
      }
      setChallenge(null);
      setCode("");
      setStepUpNeeded(false);

      const result = await deleteAllDataAction({ confirmEmail });
      if (!result.ok) {
        setDeleteError("Security verification passed, but deletion failed. Try again.");
        return;
      }
      finishDelete();
    });
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-surface p-6">
        <h2 className="text-lg font-semibold">Export your data</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Download settings, labels, rules, signatures, templates and account metadata as JSON.
          Passwords, OAuth tokens, message bodies and attachments are never included.
        </p>
        <a className={cn(downloadLinkClass, "mt-4")} href="/api/settings/export" download>
          <Icon name="download" size={16} />
          Download JSON export
        </a>
      </section>

      <section className="rounded-xl border border-border bg-surface p-6">
        <h2 className="text-lg font-semibold">Import data</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Merge a MailApp export into this installation. Labels, rules, signatures and templates
          with the same name are skipped, and account credentials are never imported — reconnect
          accounts separately.
        </p>
        <label className="mt-4 block max-w-md text-sm font-medium">
          Export file
          <input
            type="file"
            accept="application/json,.json"
            className="mt-2 block w-full cursor-pointer rounded-md border border-border bg-surface p-2 text-sm file:mr-3 file:rounded file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-sm file:font-medium"
            disabled={pending}
            onChange={(event) => {
              readFile(event.target.files?.[0]);
            }}
          />
        </label>
        {importName ? (
          <p className="mt-2 text-xs text-muted-foreground">Ready to import: {importName}</p>
        ) : null}
        {importError ? (
          <p role="alert" className="mt-3 text-sm text-danger">
            {importError}
          </p>
        ) : null}
        <Button
          className="mt-4"
          variant="secondary"
          disabled={pending || importPayload === null}
          loading={pending}
          onClick={runImport}
        >
          Import selected file
        </Button>
      </section>

      <section className="rounded-xl border border-danger/40 bg-surface p-6">
        <h2 className="text-lg font-semibold text-danger">Delete everything</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Removes every mail account and its credentials, cached mail, labels, rules, drafts,
          scheduled sends, signatures, templates, contacts, notes, calendar events and saved
          searches. Your owner login, security settings and audit log stay intact.
        </p>
        <Button
          className="mt-4"
          variant="danger"
          onClick={() => {
            setDeleting(true);
            setDeleteError("");
            setConfirmEmail("");
            setStepUpNeeded(false);
            setPassword("");
            setCode("");
            setChallenge(null);
          }}
        >
          Delete all data…
        </Button>
      </section>

      {message ? (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      ) : null}

      <Dialog
        open={deleting}
        onOpenChange={(open) => {
          if (!open && !pending) resetDelete();
        }}
        title="Delete all mail data?"
        description="This cannot be undone."
        dismissible={!pending}
        footer={
          <>
            <Button variant="secondary" disabled={pending} onClick={resetDelete}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={pending}
              disabled={confirmEmail.trim().length === 0}
              onClick={attemptDelete}
            >
              Delete everything
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Type <strong className="text-foreground">{ownerEmail}</strong> to confirm.
          </p>
          <label className="block text-sm font-medium">
            Owner email
            <input
              className={inputClass}
              autoComplete="off"
              value={confirmEmail}
              onChange={(event) => {
                setConfirmEmail(event.target.value);
              }}
            />
          </label>

          {stepUpNeeded ? (
            <form className="space-y-3 rounded-lg border border-border p-3" onSubmit={verifyStepUp}>
              <p className="text-sm font-medium">Security check</p>
              {challenge ? (
                <label className="block text-sm font-medium">
                  {challenge.mfaType === "totp" ? "Authenticator code" : "Email code"}
                  <input
                    className={inputClass}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    value={code}
                    onChange={(event) => {
                      setCode(event.target.value);
                    }}
                  />
                </label>
              ) : (
                <label className="block text-sm font-medium">
                  Password
                  <input
                    className={inputClass}
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(event) => {
                      setPassword(event.target.value);
                    }}
                  />
                </label>
              )}
              <Button type="submit" variant="secondary" loading={pending}>
                {challenge ? "Verify and delete" : "Continue"}
              </Button>
            </form>
          ) : null}

          {deleteError ? (
            <p role="alert" className="text-sm text-danger">
              {deleteError}
            </p>
          ) : null}
        </div>
      </Dialog>
    </div>
  );
}
