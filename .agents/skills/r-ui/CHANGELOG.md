# Changelog

All notable changes to `r-ui` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Versions before 4.0.0 come from the earlier r-ui package and are summarised instead of itemised.

## [Unreleased]

## [4.7.7] - 2026-12-11

### Added
- React runtime audit coverage now totals 104 assertions, adding: `CommandPalette` focus restore to its opener, `Modal` Tab-trap wrap (both directions exercised via footer wrap), `Drawer` Tab-trap (close → body action → wrap to close), `TreeView` ArrowLeft-to-parent / ArrowRight-enter / ArrowRight-expand-and-enter, `DropdownMenu` End/Home/Escape-with-refocus, and `DateRangePicker` two-click custom range selection.

### Fixed
- `Drawer` now traps Tab properly: it declares `aria-modal="true"` but previously let Tab escape to the page behind the backdrop. Focus cycles within the drawer (stable Escape listener retained, restore-on-close unchanged).
- `CommandPalette` restores focus to the element that opened it when it closes (previously focus was dropped to `<body>`; the opener must now regain it regardless of whether close came from Enter, Escape, or backdrop click).
- `TreeView` ArrowLeft from a child node now actually focuses the parent: the previous implementation called `querySelector('button')` on the parent button element itself, which always returned null, leaving focus stranded on the child. ArrowRight on a collapsed node now expands and moves focus into the group in one press, matching the showcase implementation.
- Showcase `DateRangePicker` day cells and `DatePicker` cells already exposed ISO labels via buttons; no change needed there (covered by the new two-click assertion).

## [4.7.6] - 2026-12-11

### Added
- Axe-core structural audit inside the React fixture (wcag2a/wcag2aa, excluding color-contrast/target-size which are gated by the token generator + Lighthouse): zero violations required across every mounted component. Bootstrap installs `axe-core` into the fixture.
- Component-spec contract-types reference (§24) listing all 27 exported `RUi*` types grouped by concern — previously 23 types were mentioned nowhere in the docs.
- React runtime audit coverage now totals 92 assertions with the final untested exports: `CopyButton`, `EmptyState`, `FieldGroup`, `Form` composition, `ProgressBar`, `Spinner`, `Textarea`, and direct `ToastItem`/`ToastStack` rendering. All 69 exported components are now mounted and exercised.

### Fixed
- Combobox-family triggers (`Select`, `SearchableSelect`, `MultiSelect`, `Combobox`, `InputWithSelect`) now carry a computed `aria-label` (field label + current value/placeholder) and an id linked to their `<label>`: axe showed name-from-content is not a valid naming source for `role="combobox"`, so these triggers previously had no accessible name at all.
- `JsonViewer` branch toggles carry `aria-label` ("Expand/Collapse <label>") instead of icon-only unnamed buttons.
- `SliderField` input is associated with its visible label via `htmlFor`/`id` (with an `aria-label` fallback when no label is given); previously the label was a sibling `<div>` and the range had no accessible name.
- `ProgressBar` exposes its name to assistive tech via `aria-labelledby` pointing at the visible label (or a computed `Progress: N%` aria-label when unlabeled); previously `role="progressbar"` was unnamed.
- Showcase tooltip CSS now also reveals on `:focus-within` (matching the spec), so keyboard focus on the trigger shows it.

## [4.7.5] - 2026-12-11

### Added
- Visual audit now covers all 12 canvas themes at mobile width (390px): horizontal-overflow checks per canvas plus computed-token contrast spot checks measured from the actual cascaded custom properties in Chrome (text-primary ≥7:1; secondary/tertiary/muted/accent ≥4.5:1 against canvas/surface/elevated/overlay). The generator gate was extended in parallel: accent-vs-overlay is now validated for the baseline accent and for every one of the 144 accent/canvas pairings.

### Fixed
- Accent contrast on overlay surfaces: browser measurement across all 144 pairings found 16 combinations below 4.5:1 on the overlay surface (slate-obsidian × 7 accents worst at 3.46:1; warm-sepia/sand-dune light accents at ~4.0–4.4:1), a surface the generator did not gate. Overlay tokens adjusted within their hue families (slate-obsidian `#374151` → `#262d39`; warm-sepia `#dfd6c4` → `#e9e2d6`; sand-dune `#e0d3ba` → `#eae2d1`, each still ordered between elevated and pressed) and CSS regenerated; all 144 pairings now clear 4.5:1 on every surface (worst remaining: porcelain/cyan 4.51).

## [4.7.4] - 2026-12-11

### Changed
- Lighthouse gate performance check now uses the median of three performance-category runs (floor ≥80, CLS perfect in every run) instead of a single sample against the floor. Single-run scores on an unchanged page were observed ranging 84–96 under simulated throttling, so one sample could fail the gate on noise alone; the main accessibility/best-practices/SEO run still requires 100 with zero failing audits.

## [4.7.3] - 2026-12-11

### Added
- React runtime audit coverage extended from 82 to 92 assertions: `CopyButton` (Enter copies, aria-label flips to "Copied!"), `EmptyState` action, `FieldGroup` compound (label linked to input, `aria-invalid`, role=alert error), `Form` composition (`FormSection`/`FormGrid`/`FormErrorSummary` focus-jump/`FormActions` submit), `ProgressBar` (`aria-valuenow`), `Spinner` (role=status label), `Textarea` live counter, and direct `ToastStack`/`ToastItem` rendering with dismiss callbacks. All 69 exported components are now mounted and exercised by the fixture.

### Fixed
- `AvatarGroup` overflow chip (`+N`) now carries `role="img"` so its `aria-label` ("N more") is exposed instead of being ignored on a plain span.
- Component-spec drift: section 13 selectors aligned to the classes `CommandPalette` actually renders (`.r-ui-command`, `.r-ui-command__input`, `.r-ui-command__list`, `.r-ui-command__item`, inline `.r-ui-command__group`); the phantom `.r-ui-input-wrapper` selector removed (emitted class is `.r-ui-input-group`); workspace/telemetry pattern block annotated as consumer-applied classes with showcase equivalents; bounded-pane annotated with its showcase equivalent (`.r-ui-cockpit-scroll-pane`).

## [4.7.2] - 2026-12-11

### Added
- React runtime audit coverage extended from 75 to 82 assertions: presentational exports `Card` (h3 title + variant class), `Badge` (intent class + aria-hidden pulse dot), `Avatar` (role=img name/status label, hidden initials), `AvatarGroup` (group label, "+N more" chip), `Timeline` (list items), `StatCard` (delta sign semantics), and `Skeleton` (aria-hidden, no focusable descendants). All passed against the real components.

### Fixed
- `AvatarGroup` overflow chip (`+N`) now carries `role="img"` so its `aria-label` ("N more") is actually exposed to assistive tech instead of being ignored on a plain span.
- Dashboard-kit spec class drift resolved: chart sections now name the real components/classes (`AreaChart`/`BarChart`/`DonutChart` · `.r-ui-chart`, `ProgressBar` · `.r-ui-progress-track`, `Gauge` · `.r-ui-chart`), `DateTimePicker` is documented as composing DatePicker + TimePicker (it emits no `.r-ui-datetime-picker` wrapper), context menus reference `.r-ui-dropdown-menu`, and §§8.4/8.5 name `KeyValueListInput` (`.r-ui-kv-editor`) and `JsonViewer` (`.r-ui-json`). A class-authority note clarifies that shell/pattern classes (sidebar/header/page-header/filter-bar/telemetry-ribbon/uptime-strip/terminal/nav-group-title) are consumer-authored patterns, with showcase equivalents named (cockpit demo sidebar/header, telemetry strip).

## [4.7.1] - 2026-12-11

### Added
- The Lighthouse gate now also audits the performance category with a conservative floor (score ≥80 and CLS score 1 under simulated MotoG/4G throttling; observed run-to-run range 84–96). Baseline after this release's fixes: FCP/LCP 2.3s simulated, CLS 0.

### Fixed
- **Forced AAA accents actually win now.** Computed-style proof in Chrome showed `high-contrast` + `cyan` resolving to cyan `#38bdf8` instead of the forced yellow: accent blocks in `r-ui-color-themes.css` come later in cascade order than canvas blocks at equal specificity. The generator now emits a higher-specificity forced-accent rule (`:root[data-r-ui-theme="…"][data-r-ui-accent]`) so high-contrast canvases ignore the accent attribute regardless of stylesheet link order (verified: `#ffe600` / `#003ea8` win; normal canvases unchanged).
- Generated `r-ui-themes.css` no longer `@import`s `r-ui-color-themes.css` (which serialized accent CSS behind canvas CSS in the render-blocking chain). Consumers now link both sheets in parallel — README Option B already did; Tailwind/frontmatter adapters docs updated to match. Simulated FCP/LCP improved 2.5s → 2.3s.
- Showcase articles use `content-visibility: auto` with `contain-intrinsic-size: auto 600px` so offscreen demo cards skip style/layout/paint until scrolled near, cutting initial main-thread work on the 14-card page.
- Showcase backdrop blur reduced 12px → 8px on toast/modal surfaces, aligning with Anti-Slop Law 4 (max 6–8px) and the spec CSS.

## [4.7.0] - 2026-12-11

### Added
- `package.json` with an exports map for npm-style consumption: `r-ui` / `r-ui/components` (compound components), `r-ui/icons`, `r-ui/theme-switcher`, `r-ui/types` (contract types), and `r-ui/tokens.css` / `r-ui/themes.css` / `r-ui/color-themes.css` subpaths, plus a `files` allowlist (12 files, ~96 kB packed) and gate scripts (`version:check`, `themes:check/write`, `typecheck`, `dom-audit`, `visual-audit`, `react-audit`, `lighthouse`). Verified with `npm pack --dry-run` and a consumer fixture that imports by package name and bundles successfully (entry JS + CSS assets from the subpath imports).
- `scripts/version.mjs` now mirrors and checks the `package.json` `version` field alongside the SKILL frontmatter, README badge, and CHANGELOG heading, so a bump can never leave the published package version stale. SKILL §27 mirror list updated accordingly.

## [4.6.7] - 2026-12-11

### Added
- React runtime audit coverage extended from 69 to 75 assertions: chart accessible data labels for `AreaChart` (series min/max/latest summary), `BarChart` (per-bar values), `DonutChart` (segment percentages, no duplicate figure label), `Gauge` (explicit label wins), and `Sparkline` (explicit label).

### Fixed
- Chart components now expose their data to assistive tech by default: `AreaChart`, `BarChart`, and `DonutChart` compute a data-summary `aria-label` (values/percentages per series, bar, and segment) when no `label` prop is passed, instead of the generic "Area chart"/"Bar chart"/"Donut chart" names that conveyed no data. `DonutChart` and `Gauge` no longer duplicate the same accessible name on both `<figure role="group">` and the inner `role="img"` SVG.
- Showcase tooltip CSS now reveals on `:focus-within` as well as `:hover` (the spec CSS already had both; the showcase copy had drifted to hover-only).
- Component-spec cockpit section now documents the mapping to the showcase demo's scoped class names (`.r-ui-cockpit-demo`, `-demo-header`, `-demo-sidebar`, `-demo-main`, scroll pane), which implement the same anatomy.

## [4.6.6] - 2026-12-11

### Added
- React runtime audit coverage extended from 42 to 69 assertions: `Alert` dismiss, `Breadcrumb` item activation, `JsonViewer` branch toggle, `Pagination` next-page, `Tooltip` trigger focusability, and `DateTimePicker` date selection preserving time. All passed against the real components.
- Icon and micro-typography utilities shipped in `r-ui-tokens.css` (spec sections 17–18): `.r-ui-icon` base + size tiers (micro/sm/md/lg/xl) and `.r-ui-text-kpi/-section-title/-ui/-caption/-nano`, previously documented only in specs.

### Fixed
- `RUiIcon` now emits the documented `r-ui-icon r-ui-icon--<tier>` classes (tier derived from the `size` prop) alongside any consumer className, so spec section 17 styles actually apply.
- Component-spec section 12 modal classes aligned with what `<Modal>` renders (`.r-ui-overlay-backdrop`, `.r-ui-modal-surface`, `.r-ui-modal__header/__title/__body/__footer`); the previous spec names (`.r-ui-modal-backdrop`, `.r-ui-modal`, `.r-ui-modal-header`, …) matched nothing the component produces.
- Showcase tooltip now also reveals on `:focus-within` (matching the spec CSS), not only on hover.
- SKILL pillar inventory now names `ProgressBar`, `FormGrid`/`FormSection`/`FormActions`, and `ToastStack` (`ToastProvider` + `useToast`), which were exported but undocumented. Drift audit also re-verified: 38 icon glyphs defined and every icon name used by components exists; component-count claims (70+) match the 69 component exports + `useToast` hook.

## [4.6.5] - 2026-12-11

### Added
- `scripts/lighthouse-audit.mjs` (+ runner): Lighthouse gate that serves `references/` over a local HTTP server and audits the showcase in Chrome/Edge for accessibility, best-practices, and SEO (100/100/100 at release). Added to the SKILL release checklist. Note: the in-app preview sandbox cannot load the showcase's parent-folder CSS, so scores must be measured over HTTP or `file://` in a full browser — preview-pane scores are invalid for this page.

### Fixed
- Theme text tokens raised to the WCAG AA small-text floor: `textTertiary` and `textMuted` now clear 4.5:1 on canvas/surface/elevated/overlay in all 12 canvas themes (20 token values adjusted in the generator, CSS regenerated, default tokens in `r-ui-tokens.css` aligned). The generator gate now enforces 4.5:1 for tertiary and muted on every surface instead of a relaxed 3:1 canvas-only check. SKILL typography doctrine updated: hierarchy below secondary is carried by size/weight/hue, never by dropping small text under 4.5:1.
- Showcase semantics: meta description added; segmented control buttons carry `role="tab"`/`aria-selected` (synced by JS); combobox panel options carry `role="option"`/`aria-selected` (synced on selection); canvas-theme trigger `aria-label` now contains the visible theme name and stays in sync on selection; dropzone `aria-label` contains the full visible text; number-stepper input has an associated accessible label.
- Showcase semantic intent colors are theme-kind aware (400-level hues on dark canvases, 700-level on light canvases) via kind-scoped token overrides, and alert titles/destructive button consume the tokens instead of fixed hex — error intent text now clears 4.5:1 on both kind surfaces. Password toggle button background made transparent so its label no longer renders on the UA grey button face.
- Showcase gained an inline SVG favicon, eliminating the favicon 404 console error that cost the best-practices category its perfect score.

## [4.6.4] - 2026-12-11

### Added
- React runtime audit coverage extended from 42 to 62 assertions: `RUiThemeSwitcher` (ArrowDown open, activedescendant commit to `<html>` + localStorage, accent swatch), `DateRangePicker` preset, `MonthPicker`, `CurrencyInput`, `TextField` clear, `PasswordField` reveal, `InputWithSelect`, `KeyValueListInput`, `ToggleGroup`, `CheckboxCardGroup`, `DestructiveConfirmDialog`, `Stepper`, `FadeRail`, and `ToastProvider`/`useToast` push+dismiss.

### Fixed
- `InputWithSelect` select side is keyboard-operable with the combobox activedescendant pattern (Arrow/Home/End move, Enter/Space select, Escape closes; options carry ids and `is-active`).
- `TextField` no longer remounts its `<input>` when the value transitions empty↔non-empty (the addons wrapper is now stable for `clearable` fields), which previously dropped focus after the first typed character.
- `RUiThemeSwitcher` carries `aria-activedescendant` on the trigger button that holds focus (previously on the listbox container, where assistive tech does not look for it).

## [4.6.3] - 2026-12-11

### Added
- React runtime audit coverage extended from 25 to 42 assertions: `CheckboxGroup`, `SwitchField`, `SliderField`, `DualRangeSlider`, `TagInput`, `NumberStepper`, `OtpInput`, `ColorSwatchPicker`, `Dropzone`, `Accordion`, `SegmentedControl`, `RadioCardGroup`, `Drawer`, and `DropdownMenu` keyboard flows. `SwitchField`, sliders, stepper, OTP, swatches, radio cards, accordion, and drawer focus/Escape already passed unchanged.

### Fixed
- `CheckboxGroup` options are now real checkboxes: each label wraps a visually hidden native `<input type="checkbox">` (with the double-ring focus landing on the visible box via a sibling CSS rule in the spec), so options are focusable and Space toggles natively. Previously options were click-only `<label>` elements that keyboard users could not reach at all.
- `TagInput` chip remove buttons respond to Enter/Space and carry `aria-label="Remove tag …"` (previously focusable but dead).
- `SegmentedControl` follows the tablist pattern: roving tabindex (only the selected segment is tabbable) and ArrowRight/ArrowLeft move selection and focus together, skipping disabled options.
- `DropdownMenu` supports Escape (close + refocus trigger), ArrowUp/ArrowDown/Home/End movement across menuitems, and ArrowDown on the trigger opens the menu and focuses the first item.
- `Drawer` focus restore is now captured only on the closed→open transition (with a stable Escape listener via an onClose ref), so inline `onClose` props that change identity per render can no longer corrupt which element receives focus on close.
- `Dropzone` Space activation now prevents default page scroll.

## [4.6.2] - 2026-12-11

### Added
- React runtime audit coverage extended from 13 to 25 assertions: `MultiSelect` (filter + ArrowDown + Space toggle, Escape close), `Combobox` (filter + Enter select, ArrowDown to the Create row + Enter create), `TimePicker` (trigger + Enter on hour cell), `TreeView` (`aria-selected` + ArrowDown focus), `Tabs` (ArrowRight roving selection), and `Modal` (focus-in on open, Escape close, focus restore).

### Fixed
- `MultiSelect` is now keyboard-operable: the search input is a combobox with `aria-activedescendant` over `role="option"` items (`aria-multiselectable` listbox), Arrow/Home/End move the active option, Enter/Space toggle it without closing, Escape closes and refocuses the trigger, the trigger mirrors the same keys when the search field is disabled, and chip remove buttons respond to Enter/Space (previously focusable but dead).
- `Combobox` is now keyboard-operable: search input combobox pattern with `aria-activedescendant`, Arrow/Home/End navigation across matches and the "+ Create" row, Enter selects or creates, Escape closes and refocuses the trigger, and the input autofocuses on open.
- `TreeView` nodes expose `aria-selected` on treeitems, child groups use `role="group"`, and node buttons support ArrowUp/ArrowDown focus movement across visible nodes, ArrowRight expand/enter, ArrowLeft collapse/parent, Home/End.
- `Modal` now manages focus: first focusable element (or the surface) receives focus on open, Tab is trapped inside the dialog, Escape closes, and focus returns to the previously focused element on close. `DestructiveConfirmDialog` inherits this via `Modal`.

## [4.6.1] - 2026-12-11

### Added
- `scripts/react-audit.mjs` (+ `scripts/react-audit-app.tsx`, `scripts/react-audit-runner.mjs`): real-React runtime gate. It bundles the actual reference implementations into a fixture app, mounts them in Chrome, and drives keyboard flows with 13 assertions — compound `Select` (open + activedescendant arrows + Enter select), `SearchableSelect` filtering + Enter select, `DatePicker` day selection, `CommandPalette` filter + Enter run, and `DataTable` keyboard sorting. Wired into the SKILL release checklist alongside the version/theme/typecheck/DOM/visual gates.

### Fixed
- `Select` is now keyboard-operable end to end: the trigger keeps focus and tracks the active option with `aria-activedescendant` (options register their values with the select root), ArrowUp/ArrowDown move the active option, Home/End jump, Enter/Space select the active option, and Escape closes. Previously options were click-only `<div>`s with no keyboard path.
- `SearchableSelect` now supports full combobox keyboard flow: the search input is a combobox (`aria-controls`, `aria-autocomplete`, `aria-activedescendant`), Arrow/Home/End move the active option, Enter selects, Escape closes, options carry `role="option"` ids with `aria-selected` tracking the active descendant (plus an `is-active` class, spec CSS updated), and the search input autofocuses on open.
- `DataTable` sortable headers are now real `<button class="r-ui-table-sort">` controls inside `<th aria-sort>` cells (ascending/descending/none), so sorting is keyboard-focusable and operable with Enter/Space instead of mouse-click-only on the header cell. Spec CSS for `.r-ui-table-sort` added.
- `DatePicker` day cells expose `aria-label` (full ISO date) and `aria-pressed` for the selected day.

## [4.6.0] - 2026-12-11

### Added
- `scripts/visual-audit.mjs` (+ `scripts/visual-audit-runner.mjs`): real-browser (Chrome/Edge via puppeteer-core) visual gate for the showcase. It drives 5 viewports (320/390/768/1024/1440) across the default theme plus 5 sampled canvas/accent combinations, fails on any uncontained horizontal page overflow, saves viewport and element screenshots (charts grid, DataTable) to the temp fixture, and verifies zero page JS errors. The release checklist now requires this gate alongside version, theme, typecheck, and DOM gates.

### Fixed
- Showcase bento grid tracks are now `minmax(0, 1fr)` (base and ≥768px 3-column): the plain `1fr` min track equalled the widest card's min-content (cockpit fade rail, 956px), forcing the whole page to 1270px wide on 390px/320px viewports.
- Showcase Cards 8–14 were inserted after `</main>`/`</div>`, rendering them as full-bleed body children outside the 1200px container; they now live inside `main.r-ui-bento` like Cards 0–7.
- Showcase flex/grid shrink chain: `min-width: 0` on container children, cockpit demo, scroll pane, and fade-rail track so wide internal rails scroll inside their panes instead of widening the page.
- Showcase auto-fit grids use `minmax(min(Npx, 100%), 1fr)` so fixed minimums (250–360px) can never exceed small-viewport content boxes.
- Showcase `.r-ui-toast` `min-width` is now `min(300px, 100%)` (showcase styles and component-spec section 9) so toasts fit narrow panels and 320px viewports instead of overflowing by a fixed 300px.
- Showcase button groups wrap (`flex-wrap`) instead of spilling at 320px; the attached segmented group scrolls internally (`overflow-x: auto`) preserving its hairline-joined look; `.r-ui-form-actions` wraps; the cockpit device-mode row wraps; the TV grid uses `minmax(0, 1fr)` tracks and drops to 2 columns under 480px.
- Showcase `[hidden] { display: none !important; }`: author `display:flex` on `.r-ui-empty-state` was overriding the `hidden` attribute, so the DataTable empty state rendered permanently below the table.

## [4.5.2] - 2026-12-11

### Added
- `scripts/dom-audit.mjs` (+ `scripts/dom-audit-runner.mjs`): reproducible DOM runtime gate for the showcase. It installs jsdom into a temp fixture once, loads the real showcase page, and drives 30 runtime assertions — DataTable sort/filter/pagination/selection/empty-state, SearchableSelect and CommandPalette combobox keyboard flows, TreeView arrow navigation, tabs roving, drawer focus return, gateway-form validation with a real toast push, dropzone Space activation, and the TV D-Pad grid. The release checklist now requires this gate alongside version, theme, and typecheck gates.

### Fixed
- Showcase TV D-Pad handler no longer hijacks arrow keys globally: the document-level handler previously focused the first TV box on any Arrow key press anywhere on the page, stealing focus from tabs, tree, comboboxes, and sliders after their own handlers ran. It now only responds when focus is already inside the TV grid.
- Showcase TreeView keyboard navigation now uses structural visibility (no `[hidden]` ancestor) instead of `offsetParent`, so arrow navigation works regardless of layout/positioning context.

## [4.5.1] - 2026-12-11

### Fixed
- Showcase DataTable sortable headers are now real `<button>` controls (keyboard-focusable, Enter/Space operable) with `aria-sort` on the header cells and a visible ↑/↓ direction arrow; previously sorting was mouse-click only on `<th>` elements.
- Showcase filter chips expose toggle state with `aria-pressed`, kept in sync by both the chip handler and the empty-state reset.
- Showcase TreeView now has complete tree semantics and keyboard support: `role="treeitem"`/`aria-selected` on nodes, `role="group"` on child groups, click-to-select, ↑/↓ focus movement across visible nodes, → expand-and-enter, ← collapse-or-jump-to-parent.
- Showcase SearchableSelect now follows the combobox/listbox pattern: `role="option"` + `aria-selected` options, `aria-activedescendant` tracking, ↑/↓ navigation in the search input, Enter to select, Escape to close and refocus the trigger.
- Showcase CommandPalette input is a real combobox (`aria-controls`, `aria-autocomplete`, `aria-activedescendant`) with `role="option"` items, Enter-to-run on the active item, and activedescendant reset while filtering.
- Drawer close now returns focus to its trigger (button, overlay, or Escape); Tabs and SegmentedControl support ↑/↓/←/→ roving activation; the Dropzone responds to Space as well as Enter.

## [4.5.0] - 2026-12-11

### Added
- Showcase Card 13: `SearchableSelect` demo with in-popover search filtering (distinct from the plain Card 2 select), a structured form-page demo grouping `FormSection` + `FormGrid` + `TextField` fields with a `FormErrorSummary` validation state and equal-height `FormActions` (valid submit pushes a real `ToastItem` through the Card 6 `ToastStack`), a pausable `Spinner` loading demo, and honest cross-references to the already-live `DropdownMenu`, `FadeRail`, `InputWithSelect`, `ColorSwatchPicker`, and `CopyButton` demos in earlier cards. Showcase coverage is now 70/70 exported components by name.
- Showcase Card 14: framework-adapter examples with accurate props — React (`StatCard`/`AreaChart` with a working `CopyButton` snippet copier), Vue 3 SFC, Svelte 5 runes, Ink terminal row, and Tailwind CSS v4 `@theme` token mapping — pointing at the full guide in `references/r-ui-framework-adapters.md`.

## [4.4.0] - 2026-12-11

### Added
- Showcase Card 11 (Pillar 3): fully interactive `DataTable` demo over a realistic edge-fleet dataset — sortable headers, faceted status filter chips, text search, row checkboxes with header indeterminate state, floating bulk-action bar, working pagination (4 rows/page), quota `ProgressBar` cells, status `Badge` cells, and a functional `EmptyState` with filter reset.
- Showcase Card 12 (suite completion): `Breadcrumb`, `SegmentedControl`, filterable `Combobox`, `CurrencyInput` with thousand grouping, `PasswordField` visibility toggle, `TimePicker`/`DateTimePicker` popovers, `CheckboxGroup`, `SliderField`, add/remove `KeyValueListInput` rows, expandable `TreeView`, click/drag `Dropzone` with file entries, standalone `ProgressBar`, and a `DestructiveConfirmDialog` danger-zone flow.

## [4.3.0] - 2026-12-11

### Added
- Showcase Card 8 (Pillar 4): live `AreaChart`, `BarChart`, `DonutChart`, and `Gauge` demos plus `StatCard`/`Sparkline` telemetry row with realistic edge-gateway data — the v4.2.0 charts previously had no showcase presence.
- Showcase Card 9 (Extended Suite): `Badge` intents, `AvatarGroup` with presence dots, interactive `Tabs` and `Accordion`, `Timeline`, `Stepper`, and `JsonViewer`.
- Showcase Card 10 (Command Surface): filterable `CommandPalette` demo with `Ctrl+K` focus and arrow-key active item, plus a slide-over `Drawer` node inspector.
- `scripts/check-types.mjs`: reproducible strict TypeScript check for all reference implementations. Copies the `.tsx`/contract files into a temp fixture, installs `react`/`@types/react`/`typescript` there once, and runs `tsc` with `strict: true`; the repo itself stays dependency-free.

### Fixed
- `scripts/gen-themes.mjs` now reads the canonical version from `SKILL.md` frontmatter instead of a hardcoded `v4.0.0`, so regenerating the theme CSS no longer regresses the generated file headers.
- Removed a duplicated `FieldEnvelope` helper introduced by merging the parallel v3.6.0 line, and corrected a stale `5-canvas/8-accent` reference in the Section 9 form policy to the current 12-canvas/12-accent engine.
- Showcase mojibake: 29 replacement-character artifacts (arrows/dashes from earlier edits) replaced with correct UTF-8 symbols and inline SVG chevrons.

## [4.2.0] - 2026-12-05

### Added
- `AreaChart`, `BarChart`, `DonutChart`, and `Gauge`: dependency-free SVG visualization with one shared tone map and real captions.
- `CommandPalette`: the Pillar 7 command surface with fuzzy filter, keyboard navigation, and `aria-activedescendant`.
- Component specification section 23 covering chart shell, donut, gauge, and command palette CSS.

### Changed
- Component count raised from 60+ to 70+, closing the Pillar 4 and Pillar 7 gaps without a third-party charting or command library.

## [4.1.0] - 2026-12-05

### Added
- Core icon set `references/r-ui-icons.tsx`: 38 glyphs on the 24x24 grid, 1.5px stroke, `currentColor`, decorative `aria-hidden` by default, optional `label` for icon-only controls.
- Extended component suite: `Badge`, `Avatar`, `AvatarGroup`, `Tabs`, `Accordion`, `StatCard`, `Sparkline`, `Timeline`, `Stepper`, `Drawer`, `JsonViewer` (65 exported components in total).
- Component specification section 22 with CSS, anatomy, and accessibility notes for every extended component.
- Icon set appendix in the icon crafting doctrine, with usage rules and the full name list.
- `scripts/version.mjs`: one-command version alignment and consistency check.

### Changed
- Every text glyph used as UI chrome (`▾`, `✓`, `✕`, `‹`, `›`, `↑`, `↓`, `•`) is now an SVG icon in the component library, theme switcher, and showcase.
- Showcase status dots, rail pills, and calendar navigation use SVG instead of glyphs or emoji.
- Component count raised from 45+ to 60+, README audit gate raised from 25 to 35 points.
- Version strings unified to 4.1.0 across frontmatter, badge, file headers, and documentation.

### Fixed
- `CopyButtonProps` and `RUiAlertProps` no longer conflict with the DOM `onCopy` handler, so `tsc --strict` passes.
- Range labels use an en dash instead of a text arrow.

## [4.0.0] - 2026-12-05

### Added
- 12 canvas themes: `dark-nebula`, `slate-obsidian`, `midnight-navy`, `forest-moss`, `carbon-mono`, `high-contrast`, `clean-light`, `glass-frosted`, `porcelain`, `warm-sepia`, `sand-dune`, `high-contrast-light`.
- 12 accents: `cyan`, `emerald`, `violet`, `crimson`, `amber`, `monochrome`, `frost`, `coral`, `indigo`, `plum`, `copper`, `olive`, each with an 11-step ramp.
- `scripts/gen-themes.mjs`: generator plus WCAG validation for all 144 pairings, refusing to write while a pairing fails.
- Law 13 (no single-page CRUD), section 26 page split doctrine, and a 35-point checklist gate.
- `--r-ui-color-accent-primary-rgb`, `--r-ui-theme-kind`, and `color-scheme` per canvas.

### Changed
- Canvas themes no longer declare accent tokens, so accent selection now works on every canvas instead of being silently overridden on dark canvases.
- Light canvases automatically use the 700 to 800 step of each accent ramp and carry a default accent when the accent attribute is absent.
- `glass-frosted` is now implemented; it was documented but missing from the CSS.

### Fixed
- The skill frontmatter description is quoted, so the YAML parses and the skill appears in the catalog.

## [3.6.0 and earlier]

Baseline package imported from the previous r-ui release: compound components, componentised forms, the 9-pillar dashboard kit, dual-layer theming (5 canvases and 8 accents), the 12 anti-slop laws, and the WCAG focus system.
