# Phase 7 — Outgoing draft attachments

Status: the composer can attach files to a local draft (file picker, OS
drag-and-drop or clipboard), store them encrypted, remove them, reopen them with
the draft and send them through Gmail, Microsoft Graph and IMAP+SMTP. Received
attachments are implemented separately in
`docs/phase-6-reader-attachments.md`; inline (CID) images remain out of scope.

## Storage

Migration `0025_draft_attachments.sql` adds `draft_attachments`, one row per
uploaded file:

| Column              | Meaning                                                |
| ------------------- | ------------------------------------------------------ |
| `id`                | UUID primary key, also the AEAD associated-data row id |
| `draft_id`          | FK to `drafts`, `ON DELETE CASCADE`                    |
| `filename`          | Sanitized display name sent to the recipient           |
| `mime_type`         | Declared type, normalized before storage               |
| `size_bytes`        | Actual byte length of the plaintext file               |
| `content_encrypted` | AES-256-GCM envelope, never plaintext bytes            |
| `created_at`        | Upload time, first ordering key                        |
| `updated_at`        | Audit timestamp                                        |

`src/server/repositories/draft-attachments.repository.ts` is the only writer.
The existing `drafts.attachments` JSON column stays empty; attachment content
and metadata live exclusively in the new table so autosave never rewrites
files. Deleting a draft removes its rows, and deleting an account removes its
drafts and therefore their attachments.

`src/lib/db/schema.ts` mirrors the migration as `draftAttachments`.

## Encryption

`src/lib/crypto/aead.ts` now exposes `encryptBytes`/`decryptBytes`. Bytes are
carried through the existing UTF-8 `encryptString` envelope as base64, with the
same AES-256-GCM keyring and rotation behaviour. Associated data binds each
envelope to `{ table: "draft_attachments", rowId: <attachment id> }`, so a
ciphertext cannot be moved to another row or table.

Decryption happens only inside `sendDraft()`. Routes and client payloads never
see ciphertext or file bytes. A tampered or undecryptable row fails the send
with the stable `invalid` code, keeps the draft, and contacts no provider.

## Limits and validation

`src/lib/mail/attachments.ts` owns the shared contract:

- at most 8 files per draft (`MAX_DRAFT_ATTACHMENTS`);
- 10 MiB per file (`MAX_ATTACHMENT_BYTES`);
- 20 MiB total per draft (`MAX_DRAFT_ATTACHMENT_BYTES`);
- filenames are trimmed, limited to 180 characters and rejected when empty,
  containing C0/DEL control characters, path separators (`/`, `\`), `..` or the
  special names `.`/`..`; Unicode names are otherwise allowed;
- MIME types must match a conservative `type/subtype` token grammar, otherwise
  the attachment is sent as `application/octet-stream`;
- empty files are rejected.

The upload route checks the declared `content-length` before buffering the
multipart body, then checks the actual `File.size` and buffered byte length
before encryption. The repository repeats the per-file and draft-level checks
so direct callers cannot bypass them. File types are not allow-listed; ordinary
office, image, archive and text files are accepted.

Uploads to the same draft are serialized. `addDraftAttachment` locks the draft
row (`SELECT … FOR UPDATE`) inside a transaction before counting the existing
files and inserting, so concurrent uploads cannot both pass the count or total
cap. If the draft was deleted before or while the lock was acquired, the insert
returns `not-found` instead of surfacing a foreign-key error. A caller that is
already inside a transaction keeps using that transaction.

## API

Both routes are owner-only, same-origin and UUID-validated, and return
`cache-control: no-store`, `nosniff`, `DENY` framing, a deny-all CSP and
`referrer-policy: no-referrer`.

### `POST /api/mail/drafts/[draftId]/attachments`

`multipart/form-data` with one `file` field.

```json
{
  "ok": true,
  "attachment": { "id": "…", "filename": "notes.txt", "mimeType": "text/plain", "sizeBytes": 5 }
}
```

| Code           | HTTP | Meaning                                        |
| -------------- | ---- | ---------------------------------------------- |
| `invalid`      | 422  | Missing/empty field, unsafe name, failed parse |
| `too-large`    | 413  | Declared or actual size over a limit           |
| `too-many`     | 422  | Draft already has the maximum number of files  |
| `not-found`    | 404  | Draft missing or malformed id                  |
| `unauthorized` | 401  | No owner session                               |

### `DELETE /api/mail/drafts/[draftId]/attachments/[attachmentId]`

Returns `{ "ok": true }`; a missing or mismatched row returns `404` with
`not-found`. Delete is scoped by both ids, so an attachment id from another
draft is never removed.

The success payload contains metadata only. Ciphertext, provider data and stack
traces are never returned.

## Composer behaviour

`src/features/compose/compose-window.tsx` adds an accessible **Attach files**
button backed by a hidden multi-file input. Uploaded files are listed in an
ARIA-labelled `Attachments` list with filename and human-readable size, and each
row has a **Remove &lt;filename&gt;** button. Upload and removal disable the
relevant controls and surface safe inline errors for the count, size, filename
and auth cases. The floating, minimised and full-screen layouts are unchanged.

### Drag, drop and paste

The composer draft surface accepts files dragged from the OS. A dashed,
backdrop-blurred **Drop files to attach** overlay appears over the whole window
while a file drag is inside it. Enter/leave events are counted, so moving across
child elements does not flicker the overlay. `dragover` and `drop` call
`preventDefault()`, so the browser never navigates to the dropped file.

File-bearing pastes are captured before TipTap sees them and attach through the
same path; ordinary text and rich-text paste still reach the editor untouched.
Drops and file pastes are ignored while a send, removal or upload is in flight.
The hidden file input and its accessible label remain the keyboard path.

All three entry points call one `uploadFiles()` function. It pre-checks the
existing limits (8 files, 10 MiB per file, 20 MiB total) with the same safe
error copy, uploads sequentially and keeps the existing busy/disabled states.
The server still validates every file and remains authoritative.

Draft load (`GET /api/mail/drafts/[id]`) now includes `attachments` metadata.
Autosave (`PATCH`) never touches the attachment table, so editing a draft keeps
its files. The attachment list survives reopening a draft or a cold reload.
Only metadata crosses the browser boundary; the file input uses the browser's
`File`/`FormData` path.

## Send pipeline

`OutboundMessage` and `buildOutboundMessage` accept
`attachments: { filename, mimeType, content: Buffer }[]`. The send service loads
the draft's encrypted rows, decrypts them inside the service and verifies each
decrypted length against the stored `size_bytes` before construction. The
builder re-validates names, MIME types and the draft-level limits.

### Provider mapping

| Provider        | Mapping                                                                                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gmail           | nodemailer `MailComposer` adds `attachments` with `content`, `filename`, `contentType` and `contentDisposition: "attachment"`; the raw RFC 5322 message is base64url-encoded for `messages/send`. |
| IMAP + SMTP     | The same raw MIME message is delivered over SMTP and appended to Sent.                                                                                                                            |
| Microsoft Graph | JSON `sendMail` adds `attachments` entries with `@odata.type: "#microsoft.graph.fileAttachment"`, `name`, `contentType` and base64 `contentBytes`.                                                |

File and URL access remain disabled on MailComposer. The builder ignores no
attachment silently: a name or size that fails validation becomes a stable
`invalid` send error.

Graph's JSON request has a practical size ceiling well below the 20 MiB draft
cap because `contentBytes` inflates files by roughly a third. The Graph payload
is rejected locally with `invalid` when its JSON exceeds
`MAX_GRAPH_JSON_BYTES` (3 MiB), instead of letting Graph return a 413. Gmail and
SMTP can carry the full draft cap.

### Deletion semantics

- A successful send deletes the draft only if its version still matches the
  send snapshot. The cascade removes its attachment rows.
- If a newer autosave advanced the version while the provider was sending, the
  draft is retained with `draftRetained: true` and its attachments stay intact.
- Any failure, including decryption failure, provider rejection or a Graph
  payload-size error, leaves the draft and its files in place.

## Deferred

- **Received attachments.** Implemented in
  `docs/phase-6-reader-attachments.md`: the reader lists and downloads non-inline
  received files through an encrypted cache. Inline/CID rendering remains out of
  scope for this phase.
- **Inline images / CID.** Attachments are always `attachment`; content-id and
  inline rendering are not supported.
- **Virus scanning and type allow-lists.** Files are validated by name, size and
  declared MIME type only.
- **Resumable uploads and chunked-body limits.** The route relies on
  `content-length` plus the parsed `File.size`; a streaming quota limiter is
  later work.
- **Graph MIME / upload sessions.** Large Graph attachments need the MIME send
  path or an upload session; this slice returns `invalid` above the JSON limit.
- **Provider draft sync.** Attachments belong to local drafts; syncing them to
  a provider Drafts folder is part of the deferred provider-draft work.

## Verified by tests

`tests/unit/draft-attachments.test.ts` covers encryption round-trips (the stored
ciphertext is not the plaintext), empty/unsafe/oversized files, count and total
limits, deterministic metadata ordering, autosave retention, delete scoping,
draft/account cascades and tampered ciphertext.

`tests/unit/draft-attachments-route.test.ts` covers origin, owner auth, UUID
validation, declared-size pre-checks, missing/empty fields, limit-to-status
mapping, hardening headers and metadata-only payloads for upload and delete.

`tests/unit/attachments-send.test.ts` covers Gmail and SMTP MIME attachments,
Graph JSON attachments, the Graph payload limit, decryption failure without
provider contact or draft deletion, and retained attachments when a newer draft
version wins.

`tests/app-visual/app.spec.ts` uploads a fixture with `setInputFiles`, checks
the chip, removes it, uploads again, reloads the draft and confirms the chip is
restored. It also dispatches a real `DataTransfer` drag/drop, checks the drop
overlay across a child enter/leave pair and the resulting chip, and covers the
combined attachment-confirmation warning before the safe send-error path.
