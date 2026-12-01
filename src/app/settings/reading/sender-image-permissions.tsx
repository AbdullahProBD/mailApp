"use client";

import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { revokeSenderImagesAction } from "../actions";

export function SenderImagePermissions({ initial }: { initial: string[] }) {
  const [senders, setSenders] = useState(initial);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  const [pendingAddress, setPendingAddress] = useState<string | null>(null);

  function revoke(address: string) {
    setMessage("");
    setPendingAddress(address);
    startTransition(async () => {
      const result = await revokeSenderImagesAction({ address });
      if (!result.ok) {
        setMessage("Could not revoke that sender. Try again.");
      } else {
        setSenders((current) => current.filter((entry) => entry !== address));
        setMessage(`Images from ${address} will be blocked again.`);
      }
      setPendingAddress(null);
    });
  }

  return (
    <section
      aria-labelledby="allowed-senders-heading"
      className="rounded-xl border border-border bg-surface p-6"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="allowed-senders-heading" className="text-lg font-semibold">
          Allowed senders
        </h2>
        <p className="text-xs text-muted-foreground">
          {senders.length === 1 ? "1 sender" : `${String(senders.length)} senders`}
        </p>
      </div>
      <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
        Remote images load automatically for these senders when the image policy allows it. Revoking
        a sender returns it to the image policy default; a failed authentication result still
        overrides the allowlist.
      </p>

      {senders.length === 0 ? (
        <p className="mt-4 rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
          No senders are allowed yet. Use{" "}
          <strong className="font-semibold">Always from this sender</strong> in a message to add
          one.
        </p>
      ) : (
        <ul className="mt-4 divide-y divide-border rounded-lg border border-border">
          {senders.map((address) => (
            <li key={address} className="flex items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1 truncate text-sm text-foreground" dir="auto">
                {address}
              </span>
              <Button
                size="sm"
                variant="secondary"
                loading={pending && pendingAddress === address}
                disabled={pending}
                onClick={() => {
                  revoke(address);
                }}
                aria-label={`Revoke image permission for ${address}`}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}

      {message ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          {message}
        </p>
      ) : null}
    </section>
  );
}
