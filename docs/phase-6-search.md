# Phase 6 — Search

Status: full-text search over synced headers with operators, keyset pagination
and browser-local history is implemented. The query builder, saved searches,
body search and provider-side fallback remain deferred.

## What is searched

Postgres generates `messages.search_vector` from the subject, snippet, sender
address and sender name using the `simple` dictionary; a GIN index already
exists from the base schema. Search is thread-based: a conversation matches when
any of its messages matches, and results keep the mailbox keyset order
(`threads.last_message_at`, `threads.id`).

The search route scopes to the active account filter and searches all mail, not
only the folder that was open when the query was submitted. Body text is not
searched because bodies are fetched lazily and stored encrypted; provider-side
search for unsynced mail is a later follow-up.

## Grammar

Free words are combined with AND. Quoted phrases stay together:

```
quarterly review
subject:"design review"
```

| Operator                    | Meaning                                            | Example                     |
| --------------------------- | -------------------------------------------------- | --------------------------- |
| `from:`                     | sender address or display name contains the value  | `from:mina`                 |
| `to:`                       | a To recipient address or name contains the value  | `to:owner@example.com`      |
| `subject:`                  | subject contains the value                         | `subject:"design review"`   |
| `has:attachment`            | message has attachments                            | `has:attachment`            |
| `is:read` / `is:unread`     | message read state                                 | `is:unread`                 |
| `is:starred` / `is:flagged` | message starred state                              | `is:starred`                |
| `before:`                   | received before the date (exclusive)               | `before:2026-03-01`         |
| `after:`                    | received on or after the date                      | `after:2026-02-01`          |
| `label:`                    | a label name contains the value                    | `label:work`                |
| `account:`                  | account address or display name contains the value | `account:owner@example.com` |

- Unknown `key:value` tokens remain plain text, so a search never silently
  narrows because of a typo.
- Invalid values produce a warning and are ignored.
- Queries are capped at 300 characters, free terms at 20 and each filter at
  eight values. All values are parameterised and use substring matching without
  SQL wildcards.
- Dates are parsed as UTC instants; a plain `YYYY-MM-DD` means
  `00:00:00.000Z`.

## API

`GET /api/mail/search?q=…&accountId=…&cursor=…&limit=…`

- Owner-only, `no-store`, `nosniff`, Zod-validated query.
- Returns the same `MailboxThreadView` rows as the mailbox list plus `warnings`.
- Empty or unsupported-only queries return `400` with a friendly message.
- Malformed cursors return `400` instead of restarting the result set.

## UI

- Search form above the message list with a magnifier, clear button and
  search-specific loading, empty and error states.
- **Search tips** disclosure lists every supported operator with an example.
- Recent searches are stored in `localStorage` (`mailapp.search-history.v1`),
  capped at eight, de-duplicated, and can be cleared. History is optional and
  never leaves the browser.
- Escape or **Clear** exits search and restores the selected mailbox view.
- Account chips re-run the active query in the new account scope; choosing a
  folder or standard view exits search.
- Result rows use the same quick actions, selection, bulk bar and undo toast as
  the inbox. Archiving or trashing a search result removes it from the result
  set and undo restores the captured page.
- The result header shows `1 result` or `N results`/`N+ results`.

## Security

- Search never returns bodies, attachments or credentials.
- Query values are bound parameters; `%` and `_` cannot act as wildcards.
- The route is owner-only and read-only, so it does not need a CSRF token.
- Errors never include SQL, provider text or account secrets.

## Tests

- Grammar: free text, quoted phrases, every operator, unknown operators,
  invalid values, empty queries and display descriptions.
- Repository: subject/snippet/sender matches; from/to/subject; flags,
  attachments, date bounds, labels, account scope, combined operators and
  empty results.
- Cursor pagination over search results.
- A temporary seeded Playwright audit reported no axe violations on the search
  results screen, no overflow at 390px, and exercised free text, `has:`,
  `is:`, `from:`, empty results, search errors, history and Escape. The fixture
  was removed afterwards.

## Deferred

- Query builder with the custom date picker and per-field chips.
- Server-backed saved searches and smart folders.
- Search inside decrypted message bodies or attachments.
- Provider-side search for mail that has not synced yet.
- Prefix/stem matching; the `simple` dictionary matches whole lexemes.
