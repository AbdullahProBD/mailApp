# Design-system workbench and visual regression

Phase 4 asks for an isolated component gallery, axe checks and visual regression.
The route at `/gallery` still exists for quick local browsing, but it is a 404 in
a production build, so it cannot be the screenshot surface. Storybook is:
every story renders a component with explicit props, no session, no database and
no network.

## Run it

```bash
pnpm storybook          # http://localhost:6006
pnpm build-storybook    # static build in storybook-static/
pnpm test:visual        # Storybook screenshots + axe + keyboard tests
pnpm test:visual:update # rewrite Storybook baselines
pnpm test:visual:app    # production app screenshots via PGlite/HTTPS
pnpm test:visual:app:update # rewrite app-screen baselines
```

The workbench has toolbar controls for theme, accent and density. They apply the
same `data-theme` / `data-accent` / `data-density` attributes the app uses, so a
story is a real skin, not a mock.

## What is covered

| Area        | Stories                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| Foundations | semantic palette, accent ramps                                                                                    |
| Actions     | button variants/sizes/states, icon buttons, keyboard hints                                                        |
| Forms       | text fields, textarea, checkbox/radio/switch/slider, select, combobox                                             |
| Display     | badges, avatars, progress, spinner, all layout skeletons, skeleton-to-content fixture, alerts, empty/error, cards |
| Navigation  | tabs, accordion, breadcrumb, pagination, action menu, navigation state matrix                                     |
| Overlays    | dialog (default/loading/error), drawer, popover, tooltip, toast tones, command palette (including empty result)   |
| Pickers     | calendar month/day and state matrix, time, timezone, date-time, icon + colour                                     |
| Composition | notes editor, swipe actions, split panes                                                                          |
| Keyboard    | Enter/Space activation, selection controls, tabs, select, combobox, menu, dialog, tooltip, calendar               |

`tests/visual/storybook.spec.ts` screenshots every static story, dark-theme
variants, a rose/compact accent variant, opened select/combobox/menu/tooltip and
calendar month switchers, real pointer/focus states, phone viewports, and reduced
motion. It also compares a message-row skeleton with its loaded content and asserts
the reserved frame changes by no more than one CSS pixel.

`tests/visual/accessibility.spec.ts` runs axe on every static story and interactive
states, including open listboxes, menus, tooltips, filtered command results, and a
selected command. Only the three document-level rules (`region`,
`landmark-one-main`, `page-has-heading-one`) are disabled for component fragments.
`tests/visual/keyboard.spec.ts` checks actual key behavior and focus restoration for
the interactive primitives. `tests/unit/datetime.test.ts` verifies wall-time-to-UTC
conversion through both spring-forward gaps and fall-back overlaps in five DST
zones (New York, Los Angeles, London, Berlin and Sydney). The shared formatter
suite also exercises multiple locales/zones and enforces minute-only display in
UI source.

`tests/app-visual/app.spec.ts` captures production-build app screens using the
existing isolated PGlite/HTTPS E2E harness: owner setup, inbox, security and
account settings, sign-in and recovery. Per-install QR/manual TOTP material and
recovery codes are masked in explicit baselines. Automatic Playwright failure
screenshots are disabled for this flow so setup secrets are not written into CI
artifacts. The stateful setup journey has retries disabled because its database
is intentionally shared for the run.

## Phase 4 acceptance status and deferred scope

This work is a substantial design-system and regression-testing slice, not a
claim that every item in the Phase 4 component-library inventory or every
acceptance criterion is complete. The picker now owns the wall-time conversion
and emits `{ instant: Date, timeZone: string }`; the minute/hour controls are
custom listbox controls rather than the browser's native time input. Unit and
interactive browser tests cover the composed picker across five DST zones and a
DST gap. The constrained calendar also keeps its initial roving tab stop on an
enabled day, and keyboard tests cover that case. The composed picker is also
interactively tested for spring-forward gaps in five DST zones, and for
re-resolving wall time when its zone changes.

Still deferred and therefore not Phase 4 acceptance-complete:

- Missing inventory items/interactions include SplitButton, Chip/tag input,
  multiselect, nested submenus, context menus and quick date-time presets. The
  time-zone combobox does not yet display each result's current offset/local
  time in its option row.
- The current skeleton stability assertion measures a single reserved message
  row before/after content replacement. It is not a Lighthouse CLS run and does
  not establish zero layout shift across every route skeleton.
- Storybook axe coverage applies to the static and selected open component
  states that the suite enumerates; it is not exhaustive testing of every
  possible prop/state combination or every future component in the Phase 4
  inventory.

Do not describe these deferred items as passing acceptance checks. OAuth
provider E2E remains separately blocked on real Gmail/Microsoft credentials, as
noted in the project handoff.

## Determinism

- Storybook is built once; the suite serves `storybook-static/` from a loopback
  static server, so no dev server, HMR or rebuild runs during a test.
- Geist and Geist Mono are bundled locally via `@fontsource-variable/*`, matching
  the app's next/font choice without a network request.
- The preview decorator waits for `document.fonts.ready`, applies the theme and
  sets `data-story-ready` after two animation frames. Tests wait for that marker
  and for the requested theme before taking a screenshot.
- `page.clock.setFixedTime` freezes time, so "today" in the calendar and timezone
  offsets never drift.
- Screenshots disable animations and caret rendering; the diff budget is 0.1% of
  pixels, which tolerates anti-aliasing but not a layout or colour change.

Baselines are committed under `tests/visual/storybook.spec.ts-snapshots/`. They
are platform-suffixed (`-chromium-linux.png`); regenerate them in the CI visual
job's environment (Ubuntu 24.04 + the pinned Playwright Chromium) when a change
is intended. CI uploads the actual/diff images and the HTML report on failure.

## What the suite caught immediately

Adding the workbench exposed real defects rather than just recording them:

1. **Soft status tints were pink.** `color-mix(in oklch, …)` interpolates the
   hue of an achromatic white surface as 0, dragging every accent/status tint
   towards red. The derived tints now mix in `oklab`.
2. **Dialogs were pinned to the top-left.** Tailwind's preflight resets the UA's
   `margin: auto` on `<dialog>`; the modal and the command palette now set their
   own centring margins.
3. **Dark mode ignored the accent picker.** `[data-accent]` was declared after
   `[data-theme="dark"]`, so the light primitive always won. Accent bases are now
   theme-independent and dark mode re-derives a lighter fill with relative colour
   syntax.
4. **Six AA contrast failures** in the shared palette (muted text, success,
   warning, danger, accent text in both themes). Tokens were darkened/lightened
   until axe passed, and the visual baselines now guard the result.
5. **Accessible-name mismatches** in select, calendar day buttons, the popover
   panel and icon-only swipe actions.

## CI

The `visual` job installs Chromium, builds Storybook and runs
`pnpm test:visual`; it needs no application environment. The separate
`visual-app` job runs the app screenshots against a production build and isolated
PGlite/HTTPS harness, with no external database or mail service.
