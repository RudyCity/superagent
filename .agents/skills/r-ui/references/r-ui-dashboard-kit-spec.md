# r-ui Universal Dashboard Kit Architecture Specification (v4.7.7)

> **The Definitive Industry Blueprint for High-Agency, Production-Grade Analytical Consoles & SaaS Dashboards**  
> Built upon the **13 Anti-Slop Visual Laws**, **Dual-Layer Theming**, **Dashboard Hardening**, and **Strict Componentized Form Policy**.

---

## 🏛️ Executive Summary & Design Philosophy

A modern dashboard is not merely an arbitrary cluster of metric cards with generic purple gradients (*AI slop*). World-class dashboards (such as Stripe, Vercel, Supabase, Linear, Cloudflare, and Datadog) prioritize:
1. **High Visual Density & Information Hierarchy**: Data-dense layouts utilizing crisp micro-elevations (1–3px) and 1px hairlines rather than murky black drop-shadows.
2. **Dashboard Hardening (Anti-Card Overuse)**: Unifying related metrics into **Architectural Telemetry Ribbons** with thin vertical hairline dividers instead of boxing every single metric into isolated floating cards.
3. **Zero Raw Native Forms**: 100% of form components (especially Select, Multi-Select, Checkbox, Toggle) utilize custom accessible DOM popovers adhering to theme tokens and WCAG 2.2 AA.
4. **Actionable Workflows**: Data tables featuring instant search, faceted filters, bulk action floating bars, responsive pagination, and slide-over inspector drawers.

> **Class-name authority:** classes emitted by components (`r-ui-compound-components.tsx`) are authoritative and documented in `r-ui-component-specs.md`. Shell/pattern classes in §§1–3 and §9 below (`.r-ui-sidebar`, `.r-ui-header`, `.r-ui-page-header`, `.r-ui-filter-bar`, `.r-ui-telemetry-ribbon`, `.r-ui-uptime-strip`, `.r-ui-terminal`) are consumer-authored layout patterns, not component-emitted classes; where the showcase demonstrates the same anatomy it uses demo-scoped names (`.r-ui-cockpit-demo-sidebar`, `.r-ui-cockpit-demo-header`, `.r-ui-telemetry-strip`).

---

## 🧩 The 9 Architectural Pillars (70+ Component Taxonomy)

```mermaid
flowchart TD
    Dashboard["r-ui Universal Dashboard Kit"]
    
    Dashboard --> P1["1. Shell & Navigation"]
    Dashboard --> P2["2. Metrics & Telemetry"]
    Dashboard --> P3["3. Tables & Collections"]
    Dashboard --> P4["4. Data Visualization"]
    Dashboard --> P5["5. Form & Inputs (Zero Native)"]
    Dashboard --> P6["6. Feedback & Overlays"]
    Dashboard --> P7["7. Navigation & Wayfinding"]
    Dashboard --> P8["8. Identity & Content"]
    Dashboard --> P9["9. Real-Time & DevOps"]

    P1 --> P1_items["Sidebar Rail, Top Header, Breadcrumbs, Page Toolbar, Split Panes"]
    P2 --> P2_items["Metric Cards, Telemetry Ribbon, Delta Badges, Sparklines, Uptime Strip"]
    P3 --> P3_items["Data Grid, Sortable Headers, Bulk Action Bar, Pagination, Filter Facets"]
    P4 --> P4_items["Area Curves, Bar Grids, Donut Distribution, Histograms, Chart Tooltips"]
    P5 --> P5_items["Custom Select, Multi-Select Chips, Date Range Picker, Spring Switch, Dropzone"]
    P6 --> P6_items["Modal Dialogs, Slide-Over Drawers, Toast Stack, Destructive Alerts, Tooltips"]
    P7 --> P7_items["Command Palette Ctrl+K, Segmented Controls, Steppers, Tree Views"]
    P8 --> P8_items["Avatar Groups, Status Badges, Audit Timeline, Key-Value Grid, Code/JSON"]
    P9 --> P9_items["Live Terminal Stream, Latency Pulse, Env Var Editor, Metric Dials"]
```

---

## PILLAR 1: SHELL & NAVIGATION ARCHITECTURE

Enterprise-grade application scaffold framework.

### 1.1 Collapsible Sidebar Navigation (`.r-ui-sidebar`)
- **Expanded State (240px–260px)**: Displays system logo, workspace switcher, menu groups (`.r-ui-nav-group-title`), navigation links with leading icons, labels, and trailing badge counters.
- **Mini Rail State (56px–64px)**: Space-saving compact rail for secondary tablet/desktop viewports; displays icons only with floating tooltips on hover.
- **Organization / Workspace Switcher**: Top popover dropdown for instant project/organization switching with active status indicator.
- **Active Navigation & Selection Item Standard (Zero Thick Left Border Slop)**:
  - ❌ **Strictly Banned**: Asymmetric thick left border strips (`border-l-4`, `border-l-2`, or `border-left: 3px/4px solid ...`) that cause corner curvature collision on rounded items.
  - ✅ **Approved Modern Standard**: Uniform 1px perimeter border with soft background tint (`rgba(var(--r-ui-color-accent-primary-rgb), 0.08)`), or a decoupled floating pill/dot indicator positioned inside the item padding.
- **User Profile Pill**: Bottom-pinned profile dock displaying user avatar, name, role badge (`Admin`), and popover status triggers.

### 1.2 App Navigation Header (`.r-ui-header`)
- **Breadcrumb Trail**: Dynamic path hierarchy (`Infrastructure / Edge Clusters / US-East-1`) with subtle slash dividers and responsive truncation.
- **Command Palette Trigger Button**: Search button / shortcut indicator (`Ctrl + K` / `⌘ + K`) with custom shortcut keycaps.
- **Environment & Branch Selector**: Active environment pill badge (e.g. `production • main` vs `staging • pr-42`).
- **Action Group**: Notification center trigger with unread alert pulse dot, Help/Docs link, and live Theme/Accent Switcher.

### 1.3 Page Header & Action Hero Bar (`.r-ui-page-header`)
- **Header Metadata**: Page title (h1, semi-bold 1.25rem), status tag (`Healthy`), and concise subtitle description.
- **Action Toolbar**: Date-Range picker popover, filter drawer trigger, export button (`CSV/JSON`), and primary action button (`+ New Deployment`).

### 1.4 Master-Detail Splitter & Right Inspector Drawer
- Splits workspace into primary entity list and quick inspection panel on the right with zero page reload (*zero context loss*).

### 1.5 Viewport-Fit Cockpit Shell & Zero-Spill Architecture
- Root container strictly locked to `100dvh` (`overflow: hidden`).
- Eliminates page-level vertical scrollbar; data grids and inspectors utilize bounded inner scroll zones (`overflow-y: auto; scrollbar-width: thin;`).
- Compact header (48px) and auto-collapsing sidebar (240px to 60px mini-rail) ensure maximum display density on laptop and desktop screens alike.

---

## PILLAR 2: METRICS & TELEMETRY DISPLAYS

Dense KPI visualization free from unnecessary card isolation.

### 2.1 Metric / Stat Card (`.r-ui-stat-card`)
- **Label**: Micro-typography (0.75rem), secondary color with helper tooltip icon.
- **Primary Value**: Bold numeric telemetry (1.5rem–1.75rem) with localized formatting (e.g. `$148,290.00`, `99.99%`, `14.2 ms`).
- **Delta Trend Badge**: Percentage delta indicator (`+14.8% ↑` in emerald green for positive growth, `-3.2% ↓` in crimson red for errors or drops).
- **Comparison Context**: Micro-text comparison subtitle ("vs previous 30 days").
- **Mini Sparkline**: Embedded SVG trend chart at the card base.

### 2.2 Architectural Telemetry Ribbon (`.r-ui-telemetry-ribbon`)
- Single-row horizontal telemetry strip uniting 4–6 metrics without individual card wrappers.
- Separated by crisp 1px vertical hairline dividers (`--r-ui-color-border-standard`).
- Dramatically conserves vertical viewport space (*high-density agency craft*).

### 2.3 Progress & Quota Gauges (ProgressBar `.r-ui-progress-track`; Gauge component `.r-ui-chart`)
- **Segmented Bar**: Visualizes quota and capacity utilization (e.g. Storage 72/100 GB) with smooth state transitions.
- **Radial Donut Meter**: Displays CPU / RAM utilization percentage with optical status colors.

### 2.4 Uptime & Latency Pulse Strip (`.r-ui-uptime-strip`)
- Sequence of 90 micro-bars representing 90-day historical system availability.
- Emerald green for normal operations, amber for degraded performance, crimson for downtime.
- Equipped with real-time ping indicator featuring an animated pulse dot (`14ms Ping`).

---

## PILLAR 3: DATA TABLES & COLLECTIONS (CORE WORKHORSE)

The command center for data management in production applications.

### 3.1 High-Density Data Grid (`.r-ui-table`)
- **Sortable Header**: Clickable column headers for asc/desc/neutral sorting with subtle directional chevron icons.
- **Row Selection**: Custom accessible checkbox in each row and table header with indeterminate ("Select All") support.
- **Hover & Selected States**: Smooth background transitions on row hover and subtle active outline when selected.
- **Monospace Numerical Alignment**: Numeric columns (prices, latency, percentages) strictly declare right alignment and monospace font (`text-align: right; font-family: var(--r-ui-font-family-mono); font-variant-numeric: tabular-nums;`).
- **Action Menu**: Row kebab dropdown (`...`) exposing Edit, View Logs, Clone, Delete actions.
- **Expandable Rows**: Accordion drawer for nested sub-entities, stack traces, or JSON payloads.

### 3.2 Faceted Filter Bar & Active Filter Chips (`.r-ui-filter-bar`)
- **Search Input**: Real-time filtering input with clear button (`×`) and leading search icon.
- **Facet Filter Popovers**: Category-based filter triggers (Status, Role, Region) opening checkbox popover menus.
- **Active Chips Strip**: Displays applied filters as dismissible mini-chips with single or bulk removal (*Clear all*).
- **Preset Segmented Views**: Fast view tabs: *"All (1,240)"*, *"Active (890)"*, *"Suspended (42)"*, *"Requires Attention (5)"*.

### 3.3 Bulk Action Bar (`.r-ui-bulk-bar`)
- Floating action dock anchored to the bottom viewport, automatically appearing when `> 0` rows are selected.
- Displays selection counter: *"3 entities selected"*.
- Bulk actions: *Export Selected*, *Tag*, *Suspend*, *Delete Selected*, and *Deselect All*.

### 3.4 Table Pagination & Page Size Controller (`.r-ui-pagination`)
- **Counter Info**: *"Showing 1–25 of 1,420 entries"*.
- **Page Size Select**: Custom Select dropdown (`10`, `25`, `50`, `100` per page).
- **Navigation Controls**: First, Previous, Active Page Number, Next, Last, and direct page jump input.

### 3.5 Empty State & Skeleton Shimmer Loaders
- **Empty State**: Minimalist vector icon, clear title (*"No transactions found"*), actionable resolution hint (*"Adjust your active filters or record a new transaction"*), and primary CTA button.
- **Skeleton Shimmer**: Smooth light-wave animated placeholders preventing Cumulative Layout Shift (CLS) during data fetching.

---

## PILLAR 4: DATA VISUALIZATION & ANALYTICS WIDGETS

Integrated SVG charts respecting canvas and accent theme tokens.

### 4.1 Time-Series Area & Line Charts (`AreaChart` · `.r-ui-chart`)
- Smooth cubic Bezier curves with low-opacity gradient fills (maximum 15% opacity).
- Interactive vertical crosshair ruler tracking mouse position.
- Floating tooltip card following cursor, detailing timestamps and series values.

### 4.2 Grouped & Stacked Bar Charts (`BarChart` · `.r-ui-chart`)
- Vertical or horizontal bars with subtle rounded caps (2–3px radius).
- Distinct negative value rendering below the baseline axis.

### 4.3 Donut & Radial Distribution Charts (`DonutChart` · `.r-ui-chart`)
- SVG donut ring with centered aggregate label (*"Total 100%"* or *"4,821 Requests"*).
- Interactive legend chips positioned beside or below chart canvas.

### 4.4 Latency Histogram & Real-Time Sparklines
- P50, P90, P99 latency bucket distribution.
- Micro-sparklines embeddable within table cells.

---

## PILLAR 5: COMPONENTIZED FORM CONTROLS (ZERO NATIVE FORMS & UNIFIED CONSISTENCY)

Per **r-ui Law 9**: 100% of form controls MUST utilize custom, isolated, accessible `r-ui` DOM components sharing unified height tokens (`--r-ui-control-h-sm: 30px`, `--r-ui-control-h-md: 34px`, `--r-ui-control-h-lg: 40px`), `FieldGroup` envelopes, and dual-layer theme reactivity. Raw native `<select>`, `<input type="date|time|datetime-local|month|week">`, and unstyled checkboxes/radios/range/file inputs are strictly banned.

### 5.1 Structured Form Envelope & Layout (`.r-ui-form`, `.r-ui-form-grid`, `.r-ui-form-actions`)
- **Form Container**: Vertical rhythm (`gap: 16px`), optional `.r-ui-alert--above-form` summary banner, logical `.r-ui-form-section` headers, responsive 1–2 column `.r-ui-form-grid`, and aligned `.r-ui-form-actions` footer where all buttons share identical height.

### 5.2 Custom Accessible Select & Searchable Select (`.r-ui-custom-select`)
- Trigger button displaying active selection, optional leading icon, clear button, and rotating SVG chevron.
- Floating popover menu matching active canvas theme, micro-elevated, optional real-time search input, scrollable, with full keyboard navigation and W3C ARIA combobox/listbox attributes.

### 5.3 Multi-Select with Removable Chips (`.r-ui-multi-select`)
- Selected items rendered as compact removable chips (`×`) inside trigger button (matching `34px` min-height).
- Popover menu with real-time search, "Select All / Clear" bar, and individual option checkboxes.

### 5.4 Custom Date, Date-Range, Time & DateTime Pickers (`.r-ui-date-picker`, `.r-ui-date-range-picker`, `.r-ui-time-picker`; DateTimePicker composes the latter two)
- **Date Picker**: Custom trigger (`34px` default) with calendar icon, formatted tabular date (`YYYY-MM-DD`), clear action, and interactive calendar popover (month/year navigation, Today/Clear footer, `minDate`/`maxDate` constraints).
- **Date-Range Picker**: Custom trigger displaying `Start → End` range, quick preset pills (*Today*, *Last 7D*, *Last 30D*, *This Month*, *Quarter*), and interactive calendar range grid with start/in-range/end visual band, hover preview, and Apply/Reset footer.
- **Time & DateTime Picker**: Custom popover with hour/minute selection columns (`.r-ui-time-picker`); DateTimePicker composes DatePicker + TimePicker inside `.r-ui-form-grid` and emits no wrapper class of its own.

### 5.5 TextField, InputWithSelect Combo, Number Stepper, TagInput & Textarea
- **TextField & PasswordField**: Integrated `FieldGroup` wrapper combining Label, required `*`, prefix/suffix addons, clear button, password visibility eye toggle, hint, and inline validation (`.is-error`, `.is-success`).
- **InputWithSelect (`.r-ui-input-select-combo`)**: Unified single-border container attaching an Input cleanly to a Custom Select trigger on either left or right (e.g., Protocol `https://` | `host` | Port, Amount + Currency `USD`/`IDR`, Phone + Country Code `+62`, Search + Scope) with exact 34px height parity.
- **NumberStepper & Textarea**: Precision `NumberStepper` (`-` / tabular numeric input / `+`) and `Textarea` with live tabular character counter (`0 / 280`).
- **TagInput (`.r-ui-tag-input`)**: Inline chip editor supporting `Enter`/comma creation and `Backspace`/click removal.

### 5.6 SwitchField, CheckboxGroup, Radio Cards, Slider, ColorSwatchPicker, OtpInput & Dropzone
- **SwitchField (`.r-ui-switch-field`)**: 1px bordered row pairing Label + helper description with a tactile spring switch (`role="switch"`).
- **CheckboxGroup & RadioCardGroup**: Accessible checkbox groups (with indeterminate support) and 1px uniform perimeter Radio Cards (zero thick left border).
- **RangeSlider & ColorSwatchPicker**: Custom track slider with tabular readout; calibrated color swatch selector + hex input replacing `<input type="color">`.
- **OtpInput (`.r-ui-otp-group`) & Dropzone (`.r-ui-dropzone`)**: Segmented verification boxes with auto-advance and paste support; drag-and-drop file zone with file list & remove actions.

---

## PILLAR 6: FEEDBACK, OVERLAYS & DRAWERS

Non-intrusive notifications, dialogs, and contextual inspection panels.

### 6.1 Modal Dialogs (`.r-ui-modal`)
- Centered overlay with hardware-accelerated backdrop blur (`backdrop-filter: blur(8px)`).
- Distinct header with title and close button (`×`), scrollable body, and right-aligned footer action bar.

### 6.2 Slide-Over Sheet / Inspector Drawer (`.r-ui-drawer`)
- Right-sliding drawer for deep entity inspection without leaving the primary view.
- Header with entity status, multi-tab details, and sticky footer action buttons.

### 6.3 Slide-in Notification Toast Stack with Tactile Copy (`.r-ui-toast`)
- Fixed container in bottom-right viewport with spring-animated toast stack (`.r-ui-toast-container`).
- Variants: Success (emerald), Error (crimson), Warning (amber), Info (theme accent).
- **Tactile Copy Button**: Every toast notification can expose a one-click copy button (`.r-ui-toast__copy-btn`) allowing users to copy notification text, trace IDs, transaction hashes, or error logs with instantaneous tactile spring feedback and checkmark confirmation.
- Equipped with concise message, status icon, optional action link (*"Undo"*), and accessible dismiss button.

### 6.4 Destructive Confirmation Dialog
- Failsafe modal for irreversible operations (e.g. database drop or terminating production instance).
- Requires explicit entity name typing before enabling the destructive confirmation button.

### 6.5 Tooltips & Context Menus (`.r-ui-tooltip`, DropdownMenu `.r-ui-dropdown-menu`)
- Micro-tooltips with directional pointer arrows, appearing instantly on hover/keyboard focus.
- Context menu popovers for right-click or kebab actions (`...`).

### 6.6 Above-Form Contextual Alerts & Callout Banners (`.r-ui-alert`, `.r-ui-alert--above-form`)
- **Above-Form Positioning**: When used in conjunction with forms, the alert anchors directly above the form container or input grid (`.r-ui-alert--above-form`, `margin-bottom: var(--r-ui-space-4)`), establishing immediate cognitive context (e.g. validation prerequisites, API warnings, or submission errors) before the user interacts with input fields.
- **Integrated Copy Button**: Equips in-page alerts with an optional tactile copy button (`.r-ui-alert__copy-btn`) so users can copy API error payloads, reference IDs, or instructions without manual text selection.
- **Strict Anti-Slop Law 11 Compliance**: Full 1px perimeter border with soft tonal background tint (Success, Warning, Error, Info). Never use thick left accent borders (`border-l-4` / `border-l-2`) on callouts or alert cards; keep borders uniform 1px.

---

## PILLAR 7: NAVIGATION & WAYFINDING

Lightning-fast contextual navigation for power users.

### 7.1 Command Palette (`Ctrl + K` / `⌘ + K`) (`.r-ui-command-palette`)
- Centered global modal with backdrop blur.
- Fuzzy search categorized into: *Navigation Pages*, *Quick Actions*, *Settings*, *Documentation*.
- Full keyboard navigation (`ArrowUp` / `ArrowDown`) and execution via `Enter`.

### 7.2 Segmented Control & Tabs (`.r-ui-segmented`, `.r-ui-tabs`)
- **Segmented Control**: Mode switcher with elevated surface backdrop and spring-physics active capsule slider.
- **Line Tabs**: Clean underline tabs with dynamically sliding active indicator.

### 7.3 Multi-Step Wizard / Stepper (`.r-ui-stepper`)
- Sequential progress bar (*Step 1 of 4*) with completed checkmarks, active step ring, and connecting progress track.

### 7.4 Horizontal Icon & Tab Scroll Rail (`.r-ui-fade-rail`)
- Eliminates multiline tag wrap in dense toolbars and category filters.
- Uses smooth horizontal overflow with CSS gradient edge masks (`mask-image: linear-gradient(...)`) and compact chevron buttons for precision mouse navigation.
- Preserves single-screen vertical containment across desktop and mobile.

---

## PILLAR 8: IDENTITY, CONTENT & DISPLAY

Technical metadata, user identity, and structured display formatting.

### 8.1 Avatars & Stacked Avatar Groups (`.r-ui-avatar-group`)
- Avatars with user photos or accent fallback initials.
- Online/offline presence dot pinned to avatar corner.
- Stacked avatar groups with negative margin offsets and remainder badge (*"+4"*).

### 8.2 Status Badges with Pulse Animation (`.r-ui-badge`)
- Monospaced semantic badges with hairline borders and soft background tints.
- Equipped with an animated pulsing dot for live status indication.

### 8.3 Activity Timeline & Audit Feed (`.r-ui-timeline`)
- Vertical timeline track with status icon nodes at each event.
- Displays actor avatar, action summary (*"Deploy build #8942 to production"*), commit hash badge, and relative timestamp (*"4 minutes ago"*).

### 8.4 Key-Value / Description List (`KeyValueListInput` · `.r-ui-kv-editor`)
- Clean two-column grid pairing metadata keys with values.
- One-click copy button for IDs, API keys, or public endpoints.

### 8.5 Code Snippet & JSON Inspector (`JsonViewer` · `.r-ui-json`)
- Terminal-styled monospace code block with syntax highlighting, line numbers, and copy-to-clipboard button.

---

## PILLAR 9: REAL-TIME & DEVOPS / HIGH-AGENCY CONSOLES

Mission-critical tooling for engineers, infrastructure operators, and system administrators.

### 9.1 Live Streaming Terminal Console (`.r-ui-terminal`)
- Dark-tech console screen with streaming real-time monospaced logs.
- Log level color coding: `INFO` (cyan/emerald), `WARN` (amber), `ERROR` (crimson), `DEBUG` (muted gray).
- Auto-scroll lock toggle, search filter bar, and clear/download log actions.

### 9.2 Key-Value Environment Variable Editor
- Dynamic editor for adding, editing, and deleting configuration variables (`KEY=VALUE`) with secret masking eye toggles.

---

## 📋 Comprehensive Dashboard Kit Implementation Checklist

When asked to construct a Dashboard Kit or admin console, agents must verify inclusion of all 9 pillars:

```text
[ ] PILLAR 1: Sidebar (Collapsible), Header, Breadcrumbs, Page Action Toolbar.
[ ] PILLAR 2: Stat KPI Cards with Delta %, Telemetry Ribbon, Sparklines, Uptime Strip.
[ ] PILLAR 3: High-Density Table, Sortable Header, Row Checkbox, Bulk Action Bar, Pagination, Facet Filters.
[ ] PILLAR 4: Area Chart, Bar Chart, Donut Distribution, Real-time Histogram.
[ ] PILLAR 5: Custom Select, Multi-Select Chips, Date-Range Picker, Spring Switch, Checkbox, Dropzone (Zero Native Forms!).
[ ] PILLAR 6: Modal Dialog, Slide-Over Sheet / Drawer, Toast Stack, Destructive Confirm Dialog, Tooltips.
[ ] PILLAR 7: Command Palette (Ctrl+K), Segmented Control, Line Tabs, Stepper.
[ ] PILLAR 8: Avatar Group, Status Badges with Pulse Dot, Activity Audit Timeline, Key-Value List, Code Box.
[ ] PILLAR 9: Live Terminal Console, Uptime / Latency Ping, Secret Masking Editor.
```
