# Phase 6 — Received attachments

Status: the reader lists the non-inline attachments of a received message and
downloads one through an owner-only, authenticated route. File bytes are cached
encrypted, never previewed. Inline/CID images, virus scanning and type
allow-lists remain deferred.

## Provider mapping

`MailSyncProvider` gained two optional methods (`src/lib/mail/sync.ts`):

- `fetchAttachments(target)` returns metadata only
  (`providerAttachmentId`, `filename`, `mimeType`, `sizeBytes`).
- `fetchAttachment(target, ref)` returns the file bytes as a `Buffer`.

A provider that cannot enumerate attachments omits `fetchAttachments`; the
service reports `unsupported` instead of inventing a list. Provider failures use
the existing `SyncProviderError` codes and messages written by the adapter. Raw
API text, URLs and credentials never reach a response.

| Provider        | Metadata                                                                                                                              | Bytes                                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Gmail           | `messages/{id}?format=full`; walk MIME parts; keep parts with a filename and `attachmentId` unless `Content-Disposition` is `inline`. | `messages/{id}/attachments/{attachmentId}`; reject the declared size before decoding base64url.                              |
| Microsoft Graph | `me/messages/{id}/attachments?$select=id,name,contentType,size,isInline`; drop `isInline`, follow `@odata.nextLink` up to 10 pages.   | `me/messages/{id}/attachments/{id}/$value` streamed; `content-length` is pre-checked and the stream is cancelled at the cap. |
| IMAP            | Fetch `BODYSTRUCTURE`; walk parts; keep non-inline parts with a filename and use the IMAP part id (`2`, `1.2`) as the provider id.    | `client.download(uid, part, { maxBytes })`; part ids are validated before the command.                                       |

Providers enforce the same hard 25 MiB cap as the service, so an oversized
attachment is rejected before it is fully buffered or decoded. Graph reads
`$value` with a stream reader and cancels as soon as the running total exceeds
the cap, so a missing or lying `content-length` cannot force an unbounded
buffer. IMAP reports the transfer-encoded part size, so its metadata can be
slightly larger than the decoded file; the cap is enforced again on the decoded
stream.

## Lazy metadata and encrypted cache

Migration `0027_attachment_bodies.sql` extends the existing, previously unused
`attachments` table:

| Column                                | Meaning                                                     |
| ------------------------------------- | ----------------------------------------------------------- |
| `provider_attachment_id`              | Provider part/attachment id (unique per message)            |
| `filename`, `mime_type`, `size_bytes` | Sanitized metadata shown in the reader                      |
| `content_encrypted`                   | AES-256-GCM envelope for the downloaded bytes, nullable     |
| `cached_at`                           | When the bytes were cached                                  |
| `expires_at`                          | One-hour TTL for the bytes; nullable for metadata-only rows |

A unique index on `(message_id, provider_attachment_id)` makes re-listing a
message an upsert, and `attachments_expires_idx` supports cleanup. Deleting a
message or account cascades to its rows.

`messages.attachments_scanned_at` is the scan marker. It is set inside the same
transaction as the metadata upsert, including when the provider reports zero
non-inline attachments, so an image-only newsletter (inline parts only) is not
re-enumerated on every open. It is left null when enumeration fails and is never
part of a client payload.

`src/server/repositories/attachments.repository.ts` is the only writer. Bytes
use the existing AES-256-GCM envelope with AAD
`{ table: "attachments", rowId: <attachment id> }`, so ciphertext cannot move
between rows or tables. A tampered or undecryptable envelope is treated as a
cache miss and overwritten.

The reader loads metadata lazily only when a received message opens. Each
`attachments` row is kept after its byte TTL expires, so opening a message again
does not re-enumerate the provider; only a download refetches the file. The
scheduler tick clears expired ciphertext with `deleteExpiredAttachmentBodies`
and reports it as `expiredAttachments`.

## API

Both routes are owner-only and UUID-validated, and return `no-store`, `nosniff`,
`DENY` framing and a deny-all CSP. The list response contains metadata only.

### `GET /api/mail/messages/[id]/attachments`

```json
{
  "ok": true,
  "attachments": [
    { "id": "…", "filename": "report.pdf", "mimeType": "application/pdf", "sizeBytes": 48213 }
  ]
}
```

If `attachments_scanned_at` is set, the cached rows are returned directly
(possibly an empty list). Otherwise the provider is asked once, the rows and the
scan marker are written in one transaction, and the result is returned in
deterministic filename order. A message with no non-inline attachments is a
valid empty list and is cached too.

### `GET /api/mail/messages/[id]/attachments/[attachmentId]`

The download is scoped by both ids, so an attachment id from another message is
`not-found`. A valid cache hit is decrypted and served; a miss fetches from the
provider, enforces the hard 25 MiB limit, encrypts with the row-bound AAD and
upserts a one-hour cache before responding.

| Code          | HTTP | Meaning                                            |
| ------------- | ---- | -------------------------------------------------- |
| `not-found`   | 404  | Message or attachment missing/malformed/mismatched |
| `auth`        | 409  | Provider rejected the connection                   |
| `unavailable` | 502  | Provider or network failure                        |
| `too-large`   | 413  | Declared or actual attachment bytes over 25 MiB    |
| `unsupported` | 422  | The account cannot list/download attachments       |

Download headers:

- normalized stored `content-type`;
- `content-disposition: attachment` with a sanitized ASCII fallback plus
  `filename*=UTF-8''…`;
- `x-content-type-options: nosniff`;
- `content-security-policy: sandbox; default-src 'none'`;
- `cache-control: private, no-store`;
- `content-length` of the served bytes;
- `x-frame-options: DENY` and `referrer-policy: no-referrer`.

A stored HTML, SVG or script file is therefore always a download and cannot
execute on the app origin.

## Filenames and limits

`src/lib/mail/attachments.ts` owns the received-attachment rules:

- the last path segment is used; control characters, `.`/`..`, embedded `..`,
  empty names and names over 180 characters fall back to `attachment`;
- MIME types are normalized with the same conservative `type/subtype` grammar
  used by drafts, otherwise `application/octet-stream`;
- 25 MiB per file (`MAX_RECEIVED_ATTACHMENT_BYTES`), enforced by the service and
  every provider;
- an attachment declared or measured over the cap shows an oversized state and
  is not downloaded.

## Reader UI

`reader-attachments.tsx` mounts inside an open message card, so a collapsed
message and the initial page render never call the attachment endpoint. It
shows loading, empty, error-with-retry and oversized states, then a compact
list of filename, human-readable size and a **Download** link labelled with the
filename. No content is rendered or previewed. Links are ordinary anchors, so
the list is keyboard operable and does not block the body or the page.

## Verified by tests

- `tests/unit/reader-attachments.test.ts`: metadata mapping, deterministic
  order, cache hit/miss (including a zero-attachment scan that is not repeated),
  encrypted round-trip (ciphertext differs from plaintext), TTL expiry and
  cleanup, declared/actual size limits, owner message scoping, tampered-cache
  recovery, provider error mapping and filename/header sanitization.
- `tests/unit/reader-attachments-route.test.ts`: owner auth, UUID checks,
  stable status codes, metadata-only list payloads and download headers
  (including RFC 5987 names and a normalized unsafe MIME type).
- `tests/unit/mail-sync-attachments.test.ts`: Gmail part walking and base64url
  decoding, Graph inline filtering, binary and chunked streaming downloads, IMAP
  part ids and size caps, plus provider size/auth failures.
- `tests/app-visual/app.spec.ts` seeds attachment metadata and the scan marker
  for the existing reply-target message and asserts the filename, size and
  Download control appear without clicking download.

## Deferred

- **Inline preview and CID images.** Non-inline attachments only; no thumbnail,
  PDF viewer or `cid:` resolution.
- **Virus scanning and type policy.** Files are validated by name, size and MIME
  type only.
- **Rate limiting the download route.** The global request limits apply; a
  dedicated per-owner download budget is later work.
- **Metadata refresh.** Cached metadata is kept until the message is deleted; a
  provider-side attachment change is picked up only after those rows are gone.
- **Large-file streaming.** Files are buffered up to 25 MiB; range requests and
  provider streaming to the response are not implemented.
