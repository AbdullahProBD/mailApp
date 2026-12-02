# Phase 7 — Recipient suggestions

Status: recipient autocomplete in the composer is implemented from the owner's
synced correspondence. A manual address book, contact groups and provider
address books remain deferred.

## Endpoint

`GET /api/mail/contacts?q=<term>`

- Owner authentication is required; an anonymous request gets `401`.
- `q` is optional and capped at `MAX_CONTACT_QUERY_CHARS` (120). A longer query
  is rejected with `400` before any database work.
- At most `MAX_CONTACT_SUGGESTIONS` (8) results are returned.
- Responses are `cache-control: no-store`, `nosniff` and
  `referrer-policy: no-referrer`.

```json
{
  "ok": true,
  "contacts": [{ "address": "ada@example.com", "name": "Ada Lovelace" }]
}
```

Only the address and display name that already appear in the owner's own mail
are returned. The payload never includes message bodies, counts, account ids or
provider data.

## Derivation

`src/server/repositories/contacts.repository.ts` reads the 2,000 most recent
synced messages and aggregates the people in `From`, `To` and `Cc`:

- addresses are matched and deduplicated case-insensitively;
- the display name comes from the newest message that had one;
- results rank by appearance count, then newest message, then address;
- `q` matches both address and display name case-insensitively;
- malformed recipient JSON is ignored rather than failing the request;
- an empty query returns the overall top contacts, which the composer does not
  request until the owner types.

The service excludes every address the owner can send from: all connected
account addresses, all aliases and the owner profile email. This runs before
ranking so the owner never autocompletes themselves.

The bound keeps autocomplete cheap without a maintained contacts table. The
trade-off is documented under deferred work below.

## Composer behaviour

`src/features/compose/compose-recipient-field.tsx` implements an ARIA combobox:

- typing debounces 180 ms, then fetches suggestions; the previous request is
  aborted;
- suggestions already chosen here or in another recipient field are hidden;
- `ArrowDown`/`ArrowUp` move the active option, `Enter` chooses it and `Escape`
  closes the list before clearing the input;
- clicking an option adds the recipient without blurring the input first;
- pasting a list still adds every valid address at once;
- a failed suggestion lookup stays silent; manual entry is unchanged.

## Tests

`tests/unit/contacts.test.ts` covers ranking across From/To/Cc, owner and alias
exclusion, address/name matching, newest display names, limits and malformed
recipient JSON. `tests/unit/contacts-route.test.ts` covers owner auth, query
bounds, the minimal payload and hardening headers. The app screenshot flow types
into the forward composer, selects the seeded sender from the list and verifies
the resulting token.

## Deferred

- **Manual address book.** No create/edit/delete contacts, groups or favourites.
- **Provider address books.** Google People and Microsoft contacts are not read.
- **Fuzzy matching.** No transliteration, nickname or typo tolerance.
- **Scan window.** Only the latest 2,000 messages contribute; very old
  correspondents may not appear until a persisted contact index exists.
- **Rate limiting.** The endpoint is owner-only and read-only, but it has no
  dedicated per-session quota yet.
