# Phase 7 — Idempotent send and the unknown-outcome guard

Status: implemented. Every send request now carries a client-generated
idempotency key. One live claim owns a draft at a time, a successful key is
recorded as a durable receipt, and an ambiguous provider outcome blocks further
attempts instead of silently resending. This is a safety slice, not a
background retry queue or an exactly-once guarantee.

## Schema

Migration `0026_send_idempotency.sql` adds two tables.

### `draft_send_claims`

| Column             | Meaning                                                      |
| ------------------ | ------------------------------------------------------------ |
| `draft_id`         | Primary key and FK to `drafts`, `ON DELETE CASCADE`          |
| `idempotency_key`  | UUID of the request that owns the claim, globally unique     |
| `state`            | `sending` while the lease is live, `unknown` after ambiguity |
| `lease_expires_at` | End of the short send lease (120 seconds)                    |
| `created_at`       | Claim creation time                                          |
| `updated_at`       | Last state or lease change                                   |

The draft row is the unit of exclusion: at most one claim exists per draft.
`draft_send_claims_lease_idx` supports later maintenance of expired leases.

### `send_receipts`

| Column            | Meaning                                                      |
| ----------------- | ------------------------------------------------------------ |
| `idempotency_key` | Primary key; the durable “this key already succeeded” record |
| `draft_id`        | Historical draft id only; deliberately no FK and no cascade  |
| `message_id`      | The safe Message-ID returned to the client                   |
| `created_at`      | Acceptance time                                              |

Receipts outlive the draft they came from. A receipt replay returns its stored
`message_id` without loading the draft and without contacting a provider. A
receipt is scoped to the draft it was recorded for: reusing its key on a
different draft returns `invalid` instead of reporting success, leaves the
second draft intact and never reveals the first message id.

Both tables enable row-level security like every other table. There is no
policy for `anon` or `authenticated`; only the service role writes them.

The claim lease is 120 seconds. Nodemailer may spend up to 30 seconds each on
the SMTP connection, greeting and socket timeouts, so a 90-second lease could
expire while a slow but valid send is still running. The extra 30 seconds keeps
the claim live across that path and leaves room for MIME construction, token
refresh and the best-effort Sent append.

## Contract

`sendDraftSchema` is strict:

```json
{ "version": 4, "idempotencyKey": "<uuid>" }
```

`version` is a positive integer and `idempotencyKey` is a UUID. The composer
generates the key with `crypto.randomUUID()` when a send intent starts and keeps
it in a ref across retries of that intent. It clears the key only after a
definitive success or a definitive failure that proves nothing was delivered.

The route keeps its existing same-origin, owner, draft-UUID and 4 KB-body
guards. It returns only the existing safe payload (`ok`, `messageId`, optional
`draftRetained`) or a stable error code. Two codes are new:

| Code               | HTTP | Meaning                                                         |
| ------------------ | ---- | --------------------------------------------------------------- |
| `send-in-progress` | 409  | Another request owns a live claim for this draft                |
| `send-unknown`     | 409  | A previous attempt may have reached the provider; do not resend |

## Claim and receipt state machine

`sendDraft(draftId, { version, idempotencyKey })` runs in this order:

1. **Receipt short-circuit.** If `send_receipts` contains the key, return
   success with its `message_id` immediately. The draft is not loaded, validated
   or delivered, and the draft is not deleted by this replay.
2. **Atomic claim.** In a transaction, lock the draft row and read its claim.
   - no claim: insert `sending` with a 120-second lease and continue;
   - live `sending` claim (same or different key): `send-in-progress`;
   - `unknown` claim: `send-unknown`;
   - expired `sending` lease: persist `unknown`, then `send-unknown`.
     Nothing is taken over automatically.
3. **Existing pipeline.** Load the draft, check the version, recipients, account,
   alias, threading headers, attachment ciphertext and message construction.
4. **Provider dispatch.**
5. **Outcome handling.**

| Outcome                                                    | Claim action                                           | Client result                        |
| ---------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------ |
| Provider accepted the message                              | Insert receipt and delete the claim in one transaction | `ok` with `messageId`                |
| Provider accepted, newer autosave retained the draft       | Insert receipt, delete the claim, keep the draft       | `ok` with `draftRetained: true`      |
| Definitive non-delivery failure                            | Delete the claim so the same key may retry             | Original safe error                  |
| Network, timeout, catch-all or unexpected post-claim error | Keep the claim and set `state = unknown`               | Original safe error or `send-failed` |

Definitive failures are `invalid`, `not-found`, `conflict`,
`recipients-required`, `account-unavailable`, `account-needs-reauth`,
`smtp-not-configured`, `smtp-credentials-missing`, `provider-auth`,
`provider-rejected` and `rate-limited`. Everything else is treated as a possible
delivery: `provider-network`, `provider-timeout`, `send-failed` and any
unexpected exception.

Since the Phase 8 quota slice, a definitive failure also refunds the account's
quota slot. The retry may still be answered with `rate-limited` until the
minimum send interval elapses or the next UTC day begins; the claim stays
released, so the same key can retry once pacing allows.

The success transaction also removes the claim for a retained draft. Deleting
the draft cascades the claim anyway. A receipt conflict during acceptance does
not fail the send; the existing receipt wins and its message id is returned.

## Unknown-outcome rule

An expired lease is not proof that nothing was sent. The provider may have
accepted the message just before the response was lost, so an expired claim and
an explicit `unknown` claim both return `send-unknown` for every key, including
the original key. A new key cannot take over the draft either, because the claim
is keyed by draft rather than by request.

The composer maps `send-in-progress` to “A previous attempt is still being
confirmed. Try again in a moment.” and `send-unknown` to “We could not confirm
this send. Check Sent before trying again.” It never retries an unknown outcome
automatically and it keeps the send spinner, disabled state and inline error
surface.

## Why this is not exactly-once

This slice removes the common duplicate: a client retry after a lost response
with the same key returns the recorded receipt instead of sending again. It
cannot make the provider call itself atomic with the local database. If the
process dies after the provider accepts the message but before the receipt
commits, the claim becomes `unknown`; the owner must check Sent. If a lease
expires while the original request is still running, the original may still
complete and write a receipt, while a concurrent retry sees `send-unknown`.

Explicitly not claimed:

- exactly-once delivery;
- automatic recovery from an unknown outcome;
- a background Outbox, retry queue or scheduled resend;
- provider-side idempotency or reconciliation of Sent copies.

## Verified by tests

`tests/unit/send-idempotency.test.ts` runs against PGlite and scripted provider
fetches:

- a receipt returns its message id without a provider call, draft load or claim;
- a receipt key reused on another draft returns `invalid` and leaves that draft
  intact;
- one live claim wins while same-key and different-key retries get
  `send-in-progress`;
- an expired lease becomes `unknown` and returns `send-unknown`;
- an explicit `unknown` claim never resends;
- provider rejection releases the claim so the same key can retry;
- a stale-version conflict releases the claim before any provider contact;
- network and timeout failures leave the claim `unknown` and block retries;
- success writes the receipt, deletes the draft and clears the claim;
- a version-retained success still writes the receipt;
- attachments still travel with an idempotent send.

`tests/unit/send-route.test.ts` covers the required UUID key, strict body, 4 KB
limit, hardening headers, the two 409 codes and the existing origin/owner/draft
guards. `tests/app-visual/app.spec.ts` exercises the real composer send path
with a generated key and reaches the safe `smtp-not-configured` error without
network delivery.

## Deferred

- **Outbox and background retry.** Unknown outcomes stay blocked; there is no
  worker that confirms or re-drives them.
- **Manual unknown-outcome resolution.** There is no “I checked Sent, allow a
  resend” control.
- **Receipt retention and cleanup.** Receipts are intentionally durable; a
  retention policy is later work.
- **Provider-side idempotency.** Gmail, Graph and SMTP requests do not carry a
  provider idempotency token.
- **Cross-draft key reuse.** A key is global. Reusing one on another draft is a
  client error: a receipt mismatch returns `invalid`, and a live or unknown
  claim is treated as in-progress/unknown rather than a second send.
