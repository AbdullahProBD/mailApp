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
pnpm test:storybook:cls # Lighthouse CLS on selected static skeleton stories
pnpm test:visual        # Storybook screenshots + axe + keyboard tests
pnpm test:visual:update # rewrite Storybook baselines
pnpm test:visual:app    # production app screenshots via PGlite/HTTPS
pnpm test:visual:app:update # rewrite app-screen baselines
```

The workbench has toolbar controls for theme, accent and density. They apply the
same `data-theme` / `data-accent` / `data-density` attributes the app uses, so a
story is a real skin, not a mock.

## What is covered

| Area        | Stories                                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foundations | semantic palette, accent ramps                                                                                                                                              |
| Actions     | button variants/sizes/states, icon buttons, split buttons, toggle demo + state matrix, keyboard hints                                                                       |
| Forms       | text fields, textarea, checkbox/radio/switch/slider, select (flat and grouped), combobox (flat and grouped), chip/tag input, multi-select (grouped)                         |
| Display     | badges, avatars, progress, spinner, all layout skeletons, skeleton-to-content fixture, alerts, empty/error, cards                                                           |
| Navigation  | tabs, accordion, breadcrumb, pagination, action menu, nested submenu, context menu, navigation state matrix                                                                 |
| Overlays    | dialog (default/loading/error), drawer, sheet, popover, tooltip, toast tones, command palette (including empty result)                                                      |
| Pickers     | calendar month/day and state matrix, time, timezone with current offset/local time, date-time with presets/bounds, icon + colour                                            |
| Composition | notes editor, swipe actions, split panes, keyboard-scrollable scroll area                                                                                                   |
| Keyboard    | Enter/Space activation, selection controls, tabs, select, combobox, chip input, multi-select, split/nested/context menus, menu type-ahead, dialog, sheet, tooltip, calendar |

`tests/visual/storybook.spec.ts` screenshots every static story, dark-theme
variants, a rose/compact accent variant, opened select/combobox/menu/tooltip and
calendar month switchers, real pointer/focus states, phone viewports, and reduced
motion. Storybook axe and keyboard suites additionally exercise opened nested
submenus and pointer/keyboard-invoked context menus. The suite also compares a
message-row skeleton with its loaded content and asserts the reserved frame changes
by no more than one CSS pixel.

`pnpm test:storybook:cls` runs Lighthouse three times each against the static
Storybook `Primitives/Display — Skeleton Layouts` and
`Primitives/Display — Skeleton Layout Shift` stories, at a desktop 1200×900
viewport, using a fresh browser tab for each run. It gates each measured phase's median on CLS ≤ 0.10 and prints/saves
only numeric samples and metadata in `test-results/storybook-cls.json` (not
Lighthouse reports, traces, or screenshots). On `Skeleton Layout Shift`, the
check measures both cold story navigation and the explicit `Load message`
skeleton-to-content interaction as a Lighthouse timespan. It does not establish
CLS coverage for app routes or every route skeleton; route-wide CLS remains
deferred.

`tests/visual/accessibility.spec.ts` runs axe on every static story and enumerated
interactive states, including open listboxes, nested menus, context menus, tooltips,
filtered command results, and a selected command. Only the three document-level
rules (`region`, `landmark-one-main`, `page-has-heading-one`) are disabled for
component fragments. `tests/visual/keyboard.spec.ts` checks actual key behavior and
focus restoration for the interactive primitives. `tests/unit/datetime.test.ts`
verifies wall-time-to-UTC conversion through both spring-forward gaps and
fall-back overlaps in five DST
zones (New York, Los Angeles, London, Berlin and Sydney). Browser tests also drive
the composed picker through five spring-forward gap cases, zone changes, and
preset/bounds behavior. The shared formatter suite exercises multiple locales/zones
and enforces minute-only display in UI source.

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
acceptance criterion is complete. The picker owns wall-time conversion and emits
`{ instant: Date, timeZone: string }`; its hour/minute controls are custom listbox
controls rather than the browser's native time input. Unit and interactive browser
tests cover the composed picker across five DST zones, spring-forward gaps, zone
changes, and preset/bounds behavior. The constrained calendar also keeps its
initial roving tab stop on an enabled day, and keyboard tests cover that case.

Still deferred and therefore not Phase 4 acceptance-complete:

- The presets cover later today, tomorrow morning and next Monday; the distinct
  afternoon, Monday morning and other preset variants in the product scheduling
  brief remain outside this slice.
- The themed thin scrollbar is the `.scrollbar-thin` CSS utility applied to scroll
  regions. The `ScrollArea` story proves keyboard scrolling, but the snapshots do
  not assert auto-hiding behaviour across platforms or browsers.
- The skeleton stability assertion measures one reserved message row before and
  after content replacement. Lighthouse measures cold navigation in two Storybook
  skeleton stories only; neither check establishes zero layout shift across all
  component states or app routes.

- Storybook axe coverage applies to the static and selected open component
  states that the suite enumerates; it is not exhaustive testing of every
  possible prop/state combination or every future component in the Phase 4
  inventory.

Do not describe these deferred items as passing acceptance checks. Full-gallery
axe checks and selected interaction states are verified, but not every possible
prop/state combination. OAuth provider E2E remains separately blocked on real
Gmail/Microsoft credentials, as noted in the project handoff.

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

The `visual` job installs Chromium, builds Storybook, runs
`pnpm test:storybook:cls`, then runs `pnpm test:visual`; these checks need no
application environment. The separate
`visual-app` job runs the app screenshots against a production build and isolated
PGlite/HTTPS harness, with no external database or mail service.
