# Phase 6 — Conversation actions

Status: read, unread, star, unstar, archive, trash, spam, not-spam and move are
implemented for the mailbox list, with optimistic UI, provider sync, bounded
retry and a 30-minute undo window. Reply, forward, label editing and provider
push events remain separate follow-ups.

## Provider contract

`MailSyncProvider` gained two optional methods in `src/lib/mail/sync.ts`:

```ts
applyAction ? (target, action) : Promise<{ providerMessageId?: string }>;
actionDestination ? kind : MailActionDestination | null;
```

- `target` carries the provider message id and its provider folder.
- `action` is either a flag change (`read`, `unread`, `star`, `unstar`) or a
  folder change (`archive`, `trash`, `spam`, `not-spam`, `move`) with a provider
  destination.
- `providerMessageId` is returned when the provider assigns a new id after a
  move (Microsoft Graph and IMAP).
- `actionDestination` gives the service a standard folder before the local
  folder cache has seen it, so the first action after connecting does not wait
  for another sync.

## Provider mapping

| Action        | Gmail                                                        | Microsoft Graph              | IMAP                        |
| ------------- | ------------------------------------------------------------ | ---------------------------- | --------------------------- |
| read / unread | remove / add `UNREAD`                                        | `PATCH isRead`               | `STORE \Seen` add/remove    |
| star / unstar | add / remove `STARRED`                                       | `PATCH flagStatus`           | `STORE \Flagged` add/remove |
| archive       | remove `INBOX`, `SPAM`, `TRASH`                              | move to well-known `archive` | move to the Archive mailbox |
| trash         | add `TRASH`, remove `INBOX`/`SPAM`                           | move to `deleteditems`       | move to the Trash mailbox   |
| spam          | add `SPAM`, remove `INBOX`/`TRASH`                           | move to `junkemail`          | move to the Junk mailbox    |
| not spam      | add `INBOX`, remove `SPAM`                                   | move to `inbox`              | move to INBOX               |
| move          | add destination label, remove system inbox/spam/trash labels | move to the folder id        | `MOVE` to the mailbox       |

Gmail All Mail is now mapped to the app's `archive` kind. It is chosen only
when no Inbox, Sent, Draft, Spam, Trash or user label applies, and it is the
fallback when Gmail omits the implicit All Mail label from a message, so
archived conversations are represented instead of being dropped.

## Apply flow

1. Load the conversation, its provider ids and folder ids.
2. Resolve and, when necessary, cache the destination folder.
3. Call the provider for every message that actually changes. Network and
   timeout failures are retried once.
4. If a later message fails, reverse the provider calls already made on a
   best-effort basis. The local rows are untouched.
5. On full success, update message flags or folder ids, rewrite provider ids
   returned by a move, and recompute the thread aggregates.
6. Store the previous flag/folder state in `mail_action_undo` (migration
   `0022`) and return a fresh navigation snapshot.

An action is limited to 200 messages in one conversation. Provider errors are
mapped to friendly messages; raw provider text, addresses and credentials never
reach the client. Authentication failures mark the account `needs_reauth`.

## Undo

- `POST /api/mail/threads/[threadId]/actions` returns an opaque `undoId`.
- `POST /api/mail/actions/[undoId]/undo` reverses the action through the same
  provider path, restores folder ids, provider ids, read/star flags and thread
  aggregates, then deletes the record.
- Records expire after 30 minutes. The scheduler deletes expired rows on every
  tick; the response includes `expiredUndos` for observability.
- Undo is refused after expiry with `410 Gone`.

## Mailbox UI

- Row quick actions: star/unstar, read/unread, archive and trash. They appear on
  hover or keyboard focus; star and trash stay visible on touch layouts.
- Every row has a selection checkbox. Shift-click selects a visible range;
  the header checkbox selects or clears the loaded page.
- The bulk bar offers archive, trash, mark read, mark unread, star and
  spam/not-spam for the selected conversations, plus clear selection.
- Changes are applied to the list immediately. Archiving, trashing or moving a
  row removes it from a filtered view but keeps it in All Mail and Starred.
- Success shows a bottom toast with **Undo**. A partial failure restores the
  failed rows, keeps the successful changes, and shows the provider message.
- The navigation counts come from a refreshed server snapshot after each
  successful action, scoped to the active account filter.

## Endpoints

Both endpoints are owner-only, reject cross-origin mutations with
`assertSameOrigin`, validate UUIDs and request bodies with Zod, and return
`no-store` / `nosniff` headers.

## Tests

- Read/star actions update message and thread aggregates and undo restores them.
- Archive moves every message in a conversation, removes it from Inbox, keeps
  it in Archive, rewrites moved provider ids and undoes back to Inbox.
- A provider failure on a later message retries once, reverses earlier provider
  calls and leaves the local database unchanged with no undo row.
- Expired undo records are deleted in a bounded batch and undo returns gone.
- Gmail label mapping and Gmail `modify` bodies.
- Graph move payloads, response ids and PATCH flag/read bodies.
- Missing conversations are refused.

## Deferred

- Compose-facing actions (reply, reply all, forward, print, view source, `.eml`).
- Label/folder picker for arbitrary moves and row-level spam/not-spam controls
  (bulk spam/not-spam is available).
- Mute thread, report phishing, keyboard shortcuts for actions and a move menu.
- IMAP provider changes made outside MailApp are mirrored only when the server
  supports QRESYNC/CONDSTORE; older servers wait for a later fetch or resync.
  Gmail and Graph reconcile through their native change feeds
  (`docs/phase-6-reconciliation.md`).
- IMAP moves require a destination mailbox with a recognised special-use flag;
  servers without an Archive/Junk/Trash folder report a friendly error.
