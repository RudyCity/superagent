---
name: r-ui
description: "Universal UI/UX Design System, Multi-Theme, Modular Color Accent, 9-Pillar Complete Dashboard Kit Architecture (70+ Production Components), Spatial Harmony & Layout Precision Doctrine, Color Science & Palette Architecture (60-30-10, Tonal Ramps, Undertones), Typographic Composition Doctrine (3-Tier Font Pairing, Modular Scale, Leading Ratios, Tracking Inversion, 3-Weight Discipline), Kinetic Physics & Micro-Interactions (Designspells Delight, Spring Curves, Tactile Press), Accessibility & Keyboard Spatial Navigation (WCAG 2.2 AAA Double-Ring Focus, Roving Tabindex, ARIA Live Regions), Actionable Toast Notifications with Tactile Copy Button, Above-Form Contextual In-Page Alert Anchoring, Component State Machine Exhaustiveness (6 Universal Visual States), Unified Canvas & Line-less Workspace Doctrine (Seamless Master-Detail, Unified Title Bar & Floating Action Dock), On-Demand Bespoke SVG Icon Crafting Doctrine (24x24 Optical Grid, 1.5px Geometry, Zero-Dependency Theme Reactivity), Viewport-Fit Single-Screen Cockpit Doctrine (100dvh Zero-Spill Architecture, Internal Pane Bounded Scrolling), Optical Hierarchy Doctrine (Besar-Kecil Text & Multi-Tier Bespoke Icon Sizing 12px-40px), Progressive Disclosure & Interactive Space-Savers (Custom Dropdown Popovers, Searchable Selects), Horizontal Icon & Tab Scroll Rails with Fade Gradient Masks, Project-Adaptive & Live Playground Architecture Skill. Enforces anti-slop aesthetic standards (13 Anti-Slop Visual Laws: zero single-page CRUD, zero bloated/oversized buttons, strict button height harmony & optical precision, zero thick asymmetric left borders, crisp 1px uniform perimeter, zero generic purple haze, zero neon, zero heavy shadows), anti-rigid project adaptation (5 project archetypes & 4 visual dials), visual-first density, dual-layer theming (12 Canvas Themes + 12 Calibrated Color Themes, 144 validated pairings), strict componentized form policy (zero raw native forms), headless/unstyled component flexibility, live interactive showcase, multi-framework integration (React, Next.js, Tailwind v3/v4, Vue, Svelte, Ink CLI), fluid cross-platform responsiveness (Web, Windows, macOS, Linux, Android, iOS, Foldables, Smart TV), and integration with curated design references (jiro.build, designspells.com, styles.refero.design, supahero.io, mobbin.com)."
whenToUse: Use whenever designing, building, auditing, refactoring, or reviewing user interfaces (UI), user experiences (UX), dashboard kits, admin consoles, SaaS platforms, responsive layouts, design systems, design tokens, micro-interactions, components, color themes, project adaptation, interactive showcases, or cross-platform web/app experiences.
version: 4.7.7
---

# r-ui: Universal UI/UX Design System & Visual-First Architecture

`r-ui` is the authoritative operational skill for engineering production-grade user interfaces (UI) and user experiences (UX) with top-tier agency aesthetics: **Visual-First**, **Dense & Concise (Anti-Wall-of-Text)**, **Free of Murky Heavy Shadows**, **Free of Neon & Cyberpunk Glows**, **Free of Thick Asymmetric Left Borders (100% Crisp 1px Uniform Perimeter)**, **Adaptive to Project DNA**, and **Context-Aware Token Architecture** (Standard clean `--r-ui-*` namespace for greenfield projects, with zero-friction adaptation to any existing project token system).

---

## 1. THE 13 ANTI-SLOP VISUAL LAWS (Non-Negotiable)

```text
+---------------------------------------------------------------------------------+
|                       THE 13 ANTI-SLOP DESIGN LAWS                              |
+---------------------------------------------------------------------------------+
|  1. BAN THE PURPLE HAZE     ---> No generic AI-purple/pink mesh gradients       |
|  2. BAN SYMMETRIC BENTO     ---> Asymmetric weights & hierarchy (2:1 spans)     |
|  3. BAN INTER MONOCULTURE   ---> Distinctive display + refined body font        |
|  4. BAN GLASS OVERDOSE      ---> Max blur 6-8px, crisp 1px borders only         |
|  5. BAN POINTLESS MOTION    ---> Purposeful haptic springs, no loop spin        |
|  6. BAN MOCK DATA VAGUENESS ---> Realistic domain data, zero "Lorem Ipsum"      |
|  7. BAN HEAVY MUDDY SHADOWS ---> Zero thick black blur; crisp micro-elevations  |
|  8. BAN NEON & CYBERPUNK    ---> Calibrated optical tones; zero glow rings      |
|  9. BAN RAW NATIVE FORMS    ---> Zero native select/date/time; 100% custom      |
| 10. BAN COLOR HIJACKING     ---> Honor existing color system; zero rogue hex    |
| 11. BAN THICK LEFT BORDERS  ---> Zero border-l-4/asymmetric strips; 1px uniform |
| 12. BAN BLOATED BUTTONS     ---> No oversized/clunky buttons; strict height sync|
| 13. BAN SINGLE-PAGE CRUD    ---> List page + form page; Back nav; no modal CRUD |
+---------------------------------------------------------------------------------+
```

### Detailed Mandate for Law 11: Absolute Ban on Thick Left Borders & Asymmetric Accent Strips
- **The Visual Defect (Corner Curvature Collision)**: Applying an asymmetric thick border (`border-l-4`, `border-l-2`, `border-left: 3px/4px solid ...`) to a container with rounded corners (`border-radius`) severely distorts corner geometry. The top-left and bottom-left curves bend awkwardly into asymmetrical ellipses, creating an amateurish and deformed visual appearance.
- **The Outdated AI-Slop Artifact**: Thick colored left border strips on active navigation items, workspace cards, alerts, or callout blocks are obsolete relics of 2016-era Bootstrap templates and low-effort Tailwind starter kits. High-end modern design systems (Linear, Apple, Vercel, Raycast, Supabase) **NEVER** use thick asymmetric border strokes on rounded cards or active list items.
- **Mandatory Modern Replacements**:
  1. **Crisp 1px Uniform Perimeter**: Maintain an uninterrupted, uniform 1px hairline border around all four edges (`border: 1px solid var(--r-ui-color-border-standard)`).
  2. **Soft Tint Active Background**: Communicate selected or active states using a soft tonal background fill (`background: rgba(var(--r-ui-color-accent-primary-rgb), 0.08)`) coupled with a subtle 1px border accent (`border-color: rgba(var(--r-ui-color-accent-primary-rgb), 0.35)`).
  3. **Decoupled Floating Indicator Pill**: If a directional vertical indicator is required to indicate active selection, **decouple it completely from the container's border stroke**. Render a separate floating vertical capsule/pill inside the item padding (e.g. `width: 3px; height: 16px; border-radius: 9999px; background: var(--r-ui-color-accent-primary); margin-right: 8px;`), preserving pristine card borders.
  4. **Subtle 1px Optical Focus / Selection Ring**: Utilize an interior or exterior 1px box-shadow ring (`box-shadow: 0 0 0 1px var(--r-ui-color-accent-primary)`), never an unbalanced single-edge border width.

### Detailed Mandate for Law 12: Absolute Ban on Bloated, Oversized & Imprecise/Misaligned Buttons
- **The Visual Defect (The "Fisher-Price / Cartoonish" AI-Slop Defect)**:
  - Generative AI models frequently generate gigantic, bloated buttons with excessive vertical padding (`py-4`, `py-5`, `height: 52px-64px`), ballooning them into clumsy, cartoonish blocks that ruin the density of SaaS applications, analytical consoles, and desktop tools.
  - Sizing discrepancies and height mismatch between sibling buttons in the same row/toolbar (e.g. Primary submit button is 44px, while Secondary/Cancel button is 32px, resulting in jagged baselines and visual incoherence).
  - Floating uneven padding where vertical and horizontal padding are poorly proportioned, or text and icons do not sit on an exact optical baseline.
- **Mandatory Modern Standards (Strict Button Precision & Scale Harmony)**:
  1. **Strict Standardized Height Tiers**:
     - `xs (Micro / Table Actions)`: `24px` height, `font-size: 11px`, `padding: 0 8px`, `icon: 12px`.
     - `sm (Compact SaaS / Toolbars)`: `28px - 30px` height, `font-size: 12px`, `padding: 0 10px`, `icon: 14px`.
     - `md (Standard Dashboard Default)`: `34px - 36px` height, `font-size: 13px`, `padding: 0 14px`, `icon: 15px`.
     - `lg (Primary Modal CTA / Hero)`: `40px` (hard ceiling `42px`), `font-size: 14px`, `padding: 0 18px`, `icon: 16px`.
     - **Hard Ceiling**: In analytical dashboards, admin tools, SaaS consoles, and desktop apps, buttons must **NEVER exceed 42px** in height.
  2. **100% Equal Height Harmony in Button Groups & Action Bars**:
     - All sibling buttons within a toolbar, table action cell, form footer, or dialog action bar **MUST share identical optical height** (e.g. both Primary and Secondary must be exactly `34px` or `36px`).
     - Never mix size tiers side-by-side. If a Primary button is `36px`, the Cancel/Secondary button beside it must also be `36px`.
  3. **Optical Baseline & Flexbox Precision**:
     - Strict `display: inline-flex; align-items: center; justify-content: center; gap: 6px-8px; line-height: 1;`.
     - Locking `line-height: 1` eliminates phantom vertical padding bugs caused by varying font line-height metrics.
  4. **Proportional Aspect Ratio & Padding Discipline**:
     - Horizontal padding must always be `1.8x` to `2.5x` the vertical space (e.g. `8px vertical / 16px horizontal`), maintaining sleek rectangular geometry rather than bloated circular or puffy pill shapes.

### Detailed Mandate for Law 13: Absolute Ban on Single-Page CRUD & Mandatory List/Form Page Split
- **The Banned Pattern (Single-Page CRUD)**: One route that renders the collection and the write form together: a table with a modal "create" dialog, a slide-over edit drawer, an expandable inline row form, or a quick-add row pinned to the table footer. The list stays a list. Creation and editing always get their own page. Overlay CRUD hides field errors behind a scroll container, truncates long forms on mobile, and stacks a second scroll context inside a viewport-fit cockpit.
- **Mandatory Page Pair per Menu Entry**:
  1. **Menu entry first**: Every entity or feature is a first-class navigation item pointing at its own route (`/users`), never a hidden sub-tab of an unrelated screen.
  2. **List page (read only)**: Table or cards, search, facets, sort, pagination, bulk actions, and the four states (empty, loading, error, populated). No editable field lives here. The primary action and every row action navigate to the form page.
  3. **Form page (write)**: Own route for create (`/users/new`) and edit (`/users/:id/edit`), rendered as a full page surface with its own page header, form body, and sticky action bar (`Save` primary, `Cancel` secondary, identical optical height).
  4. **Detail page (optional read view)**: Own route (`/users/:id`) when the entity needs inspection beyond one table row. Every write action taken from it navigates to the edit page.
- **Back Control Is Mandatory**:
  1. **Labelled, not just an arrow**: The form page header carries a back control that names its destination (`Back to user list`, or `Kembali ke daftar pengguna` in Indonesian copy), is keyboard reachable, and shows the standard 2px focus ring.
  2. **State preserving**: Returning lands on the list with query, filters, sort, pagination, and scroll position intact.
  3. **Real navigation**: The control is a link or router navigation, not a bare `history.back()` button with no fallback. A form route opens directly from a deep link and survives refresh.
  4. **No history traps**: Never push dummy history entries or swallow `popstate` to keep a form mounted.
- **Allowed Overlays**: Destructive confirmation dialogs, pickers, command palette, and short multi-field popovers. Create and edit forms are never overlays.
- **Feedback After Save**: Return to the list route, show a success toast, and keep the saved row reachable: the page that contains it, or the row highlighted after return.
- **Unsaved Work**: A dirty form asks before leaving, from both the back control and the browser back (`beforeunload` plus an in-app confirmation).

---

## 2. PROJECT-ADAPTIVE DIALS (Anti-Rigid Design Engine)

Never force an identical template across diverse software architectures. Every interface generated or audited by `r-ui` must consciously configure 4 visual dials:

1. **Information Density Dial (1 to 10)**:
   - `1-3 (Spacious / Editorial)`: Marketing sites, luxury portfolios, reading portals (`padding: 24-32px`, `gap: 24px`).
   - `4-6 (Balanced SaaS)`: Default consumer dashboards, settings panels, workspace feeds (`padding: 16-20px`, `gap: 16px`).
   - `7-10 (High-Density Professional)`: Financial trading desks, DevOps telemetry, cloud logs, data tables (`padding: 6-10px`, `gap: 8px`).
2. **Corner Radius Scale (0px to 24px)**:
   - `Sharp (0-2px)`: Industrial, brutalist, fintech, terminal tools.
   - `Subtle / Clean (4-8px)`: Professional B2B SaaS, dev tools, cloud platforms.
   - `Soft / Friendly (10-16px)`: Consumer apps, education, lifestyle products.
   - `Exaggerated Squircle (20-28px)`: Playful tech, modern creative portfolios.
3. **Motion Energy (Subtle to Expressive)**:
   - Always utilize real-world physical spring curves: `cubic-bezier(0.16, 1, 0.3, 1)` or `cubic-bezier(0.2, 0.9, 0.2, 1)`.
   - Durations strictly between `180ms` (snappy micro-interactions) and `280ms` (dialog transitions).
4. **Visual Contrast Level**:
   - Strictly satisfies WCAG 2.2 AA / AAA (minimum 4.5:1 for body copy, 3:1 for large display titles and UI controls).

---

## 3. THE 5 DESIGN ARCHETYPES (Instant Context Switching)

1. **Fintech & Mission-Critical Banking**:
   - Zero-radius or tight 4px corners, strict tabular monospace numerics (`tabular-nums`), high contrast, emerald positive deltas, crimson warnings, zero decorative illustrations.
2. **Developer Tools & DevOps Telemetry**:
   - Deep slate/zinc canvas, compact 8px padding, terminal log consoles, status pulse badges, command palettes (`Ctrl+K`), live latency indicators.
3. **Enterprise B2B SaaS**:
   - Balanced 16px padding, subtle 8px radius, multi-layer breadcrumbs, powerful faceted data tables, slide-over drawer inspectors.
4. **Editorial Luxury & Publishing**:
   - Warm sepia/stone tones, high-contrast serif/grotesk typography pairings, wide asymmetric whitespace, film-grain texture overlays, generous line-height (`1.65`).
5. **Modern Consumer & Social Platform**:
   - Soft squircle cards (12-16px), bottom-sheets on mobile viewports, responsive micro-interactions, optimistic UI updates.

---

## 4. DUAL-LAYER THEMING ARCHITECTURE (Canvas + Accent Separation)

`r-ui` decouples **Canvas Backgrounds** from **Accent Color Themes**, unlocking **144 validated visual pairings** (12 canvases x 12 accents). Each canvas carries dark or light semantics, and every accent carries an 11-step ramp so tinted surfaces, chips, badges, and focus rings derive from the same hue.

```html
<!-- Every canvas pairs with every accent -->
<html data-r-ui-theme="dark-nebula" data-r-ui-accent="cyan">
<html data-r-ui-theme="slate-obsidian" data-r-ui-accent="crimson">
<html data-r-ui-theme="porcelain" data-r-ui-accent="indigo">
```

### 1. Canvas Themes (`data-r-ui-theme`)

**Dark canvases**
- **`dark-nebula`**: Refined modern dark tech, default (`#090a0f`).
- **`slate-obsidian`**: Minimalist high-end slate (`#0b0f19`).
- **`midnight-navy`**: Deep blue enterprise night shift (`#060b16`).
- **`forest-moss`**: Calm green ops and monitoring canvas (`#07110c`).
- **`carbon-mono`**: Pure neutral graphite, zero blue tint (`#0b0b0c`).
- **`high-contrast`**: WCAG 2.2 AAA black canvas with a forced amber accent (`#000000`).

**Light canvases**
- **`clean-light`**: Neutral daylight for B2B SaaS (`#f8fafc`).
- **`glass-frosted`**: Frosted daylight glass, `backdrop-filter: blur(8px)` on overlays only (`#e9eef6`).
- **`porcelain`**: Cool industrial daylight with crisp hairlines (`#f2f4f7`).
- **`warm-sepia`**: Classic paper for editorial long-reads (`#fbf8f2`).
- **`sand-dune`**: Warm sand surface for hospitality and field tools (`#f6f1e6`).
- **`high-contrast-light`**: WCAG 2.2 AAA paper canvas with a forced navy accent (`#ffffff`).

Every canvas sets `color-scheme` and exposes `--r-ui-theme-kind` (`dark` or `light`), so native scrollbars, autofill, and form controls follow the chosen surface. Canvas themes never declare accent tokens, which is what keeps the accent layer working on all 12 canvases; the two high-contrast canvases override the accent on purpose.

### 2. Accent Color Themes (`data-r-ui-accent`)
- `cyan` (#38bdf8), `emerald` (#10b981), `violet` (#c084fc), `crimson` (#fb7185), `amber` (#f59e0b), `monochrome` (#94a3b8), `frost` (#2dd4bf), `coral` (#fda4af), `indigo` (#818cf8), `plum` (#e879f9), `copper` (#d18753), `olive` (#a7bf42).

Each accent publishes `--r-ui-color-accent-primary`, `--r-ui-color-accent-primary-rgb`, `--r-ui-color-accent-primary-hover`, `--r-ui-color-accent-secondary`, `--r-ui-color-focus-ring`, plus an 11-step ramp (`--r-ui-color-accent-50` to `--r-ui-color-accent-950`). On light canvases the accent automatically drops to the 700 to 800 step of its ramp, so accent text still clears 4.5:1 instead of washing out.

All 144 pairings are validated at build time: primary text at 7:1 or better, secondary and accent text at 4.5:1, tertiary metadata at 3:1. Adding a theme or accent without that check is banned.

*Design tokens, theme definitions, and the generator:* [r-ui-color-themes.css](references/r-ui-color-themes.css), [r-ui-themes.css](references/r-ui-themes.css), and [scripts/gen-themes.mjs](scripts/gen-themes.mjs). Run `bun scripts/gen-themes.mjs` to re-check every pairing, or `--write` to regenerate both files; the writer refuses to run while a pairing fails.

*Design tokens & theme definitions:* [r-ui-color-themes.css](references/r-ui-color-themes.css) and [r-ui-themes.css](references/r-ui-themes.css).

---

## 5. CURATED DESIGN REFERENCES INTEGRATION

When designing, reviewing, or refactoring UI/UX, verify patterns against the 5 essential references:
1. **[jiro.build](https://jiro.build)**: 1,400+ production component layouts, bento blocks, and pricing cards via MCP `jiro`.
2. **[designspells.com](https://designspells.com)**: Micro-interactions, delight moments, fluid spring physics, and tactile feedback.
3. **[styles.refero.design](https://styles.refero.design)**: Real audited typography pairings, color tokens, and tonal ramps.
4. **[supahero.io](https://supahero.io)**: High-impact hero section architectures, value-prop visual framing, and header layouts.
5. **[mobbin.com](https://mobbin.com)**: Real app user flows, multi-step onboarding, and mobile transitions via MCP `mobbin`.

*Complete guide:* [curated-design-references](../../skills/curated-design-references/SKILL.md).

---

## 6. MODULAR CODE DELIVERABLES

- 🏛️ **Master Blueprint Dashboard Kit (9 Pillars & 70+ Components)**: [r-ui-dashboard-kit-spec.md](references/r-ui-dashboard-kit-spec.md)
- 🎯 **On-Demand Bespoke SVG Icon Crafting Specification**: [r-ui-on-demand-icon-crafting.md](references/r-ui-on-demand-icon-crafting.md)
- 🧩 **Core Icon Set (38 glyphs, 24px grid, currentColor)**: [r-ui-icons.tsx](references/r-ui-icons.tsx)
- ⚡ **Kinetic Interaction, Accessibility & State Spec**: [r-ui-interaction-and-accessibility-spec.md](references/r-ui-interaction-and-accessibility-spec.md)
- 🎨 **Color Science & Typographic Composition Doctrine**: [r-ui-color-and-typography-doctrine.md](references/r-ui-color-and-typography-doctrine.md)
- 📜 **TypeScript Contract Types Boilerplate**: [r-ui-contract-types.ts](references/r-ui-contract-types.ts)
- 📦 **Compound Components (`unstyled?: boolean`)**: [r-ui-compound-components.tsx](references/r-ui-compound-components.tsx)
- 🎛️ **Interactive Theme & Accent Switcher Widget**: [r-ui-theme-switcher.tsx](references/r-ui-theme-switcher.tsx)
- ⚙️ **Multi-Framework Adapters (React, Tailwind, Vue, Svelte, Ink)**: [r-ui-framework-adapters.md](references/r-ui-framework-adapters.md)
- 🏛️ **Atomic Modular Architecture Guide**: [r-ui-modular-architecture.md](references/r-ui-modular-architecture.md)
- 📓 **Changelog & Release Policy**: [CHANGELOG.md](CHANGELOG.md)
- 🎮 **Interactive Live Showcase**: [r-ui-showcase.html](references/examples/r-ui-showcase.html)

---

## 7. COMPLETE TECHNICAL REFERENCES

- 🏛️ **Complete Dashboard Kit Specification**: [r-ui-dashboard-kit-spec.md](references/r-ui-dashboard-kit-spec.md)
- 🎯 **On-Demand SVG Icon Crafting Protocol**: [r-ui-on-demand-icon-crafting.md](references/r-ui-on-demand-icon-crafting.md)
- 🧩 **Core Icon Set (38 glyphs)**: [r-ui-icons.tsx](references/r-ui-icons.tsx)
- ⚡ **Interaction Physics & Accessibility Specification**: [r-ui-interaction-and-accessibility-spec.md](references/r-ui-interaction-and-accessibility-spec.md)
- 🎨 **Color Science & Typographic Composition Specification**: [r-ui-color-and-typography-doctrine.md](references/r-ui-color-and-typography-doctrine.md)
- 🎨 **Standard Design Tokens**: [r-ui-tokens.css](references/r-ui-tokens.css)
- 📐 **Visual Component Specifications**: [r-ui-component-specs.md](references/r-ui-component-specs.md)
- 📱 **Multi-Device Responsive Matrix Guide**: [r-ui-responsive-matrix.md](references/r-ui-responsive-matrix.md)
- 🔌 **Live MCP Workflow (Jiro & Mobbin)**: [r-ui-mcp-workflow.md](references/r-ui-mcp-workflow.md)
- 🕹️ **Playground Documentation**: [README.md](references/examples/README.md)

---

## 8. PRE-FLIGHT UI/UX AUDIT CHECKLIST (35-Point Master Gate)

```text
[ ] 1.  Anti-Slop Check: Free of AI-purple mesh gradients, monotonous uniform bentos, & "Lorem Ipsum" dummy text.
[ ] 2.  Anti-Neon Check: Free of blinding fluorescent colors and radioactive glowing box-shadows.
[ ] 3.  Anti-Heavy Shadow Check: Free of murky thick black drop-shadows; use crisp 1-3px micro-elevations.
[ ] 4.  Visual Density: Concise, high-density copy, strong visual hierarchy, strict 4pt/8pt harmonic spacing.
[ ] 5.  Project DNA Match: Dials (Density, Radius, Motion, Contrast) calibrated to project archetype.
[ ] 6.  Token & Namespace Adaptation: For existing projects, strictly adopt and reuse existing project tokens/classes (do NOT force --r-ui-*). For greenfield projects, use standard --r-ui-* tokens.
[ ] 7.  Mobile Ergonomics: Min 44x44px touch targets, bottom-sheets on mobile viewports, safe-area-inset.
[ ] 8.  Desktop Multi-Window: Crisp fractional DPI scaling, explicit navigation shortcuts.
[ ] 9.  10-Foot UI (TV): D-Pad spatial navigation (Arrow keys), 1.08x focus magnification, high-contrast outlines.
[ ] 10. Contrast Ratio: Passes WCAG 2.2 AA (min 4.5:1 for body copy, 3:1 for large text).
[ ] 11. Dual-Layer Theming: Components respond dynamically to data-r-ui-theme and data-r-ui-accent.
[ ] 12. Fluid Typography: Proportionate clamp() scaling with zero layout breakages upon zoom.
[ ] 13. Spring Motion: Spring physics cubic-bezier(0.16, 1, 0.3, 1), 180-260ms duration.
[ ] 14. Modality Awareness: Components distinguish touch input from precision mouse pointers.
[ ] 15. Unstyled Flexibility: Supports unstyled?: boolean mode for headless consumer customization.
[ ] 16. Zero-Dependency: No mandatory external third-party UI libraries forced on consumers.
[ ] 17. Componentized Form Check: 100% free of raw native <select>, <input type="date|time|datetime-local|month|week">, or unstyled checkbox/radio/range/file; 100% uses r-ui Form Components with unified height scale (30/34/40px), FieldGroup labels/hints/errors, and dual-layer theme reactivity.
[ ] 18. Dashboard Completeness Gate: Covers all 9 pillars of dashboard kit architecture (Shell, Telemetry, Data Tables, Visualization, Custom Forms, Overlays, Navigation, Identity, and DevOps Console).
[ ] 19. Existing Color & Theme Conformance: Pre-flight audit performed; 100% of new/modified elements strictly conform to existing CSS variables, tokens, and active themes (zero rogue hardcoded hex/rgb).
[ ] 20. Spatial Rhythm & Layout Harmony: Negative space (macro/micro whitespace) balanced via 4pt/8pt scale; container padding proportionate to content; zero trapped dead-space, zero layout breakages, and precision optical alignment.
[ ] 21. Color Palette & Undertone Coherence: Follows 60-30-10 distribution; coherent neutral undertones (cool/slate, neutral/zinc, or warm/stone); calibrated accent (<=10%); free of blinding fluorescent neon.
[ ] 22. Typographic Composition & Tracking Discipline: 3-tier font pairing (Display, UI/Body, Tabular Mono); proportional leading (tight 1.1-1.2 on large titles, compact 1.35 on UI, 1.6 on prose); tracking inversion law (-0.02em on headings, +0.06em on micro-caps); strict max 3 font weights.
[ ] 23. Kinetic Micro-Interactions & Spring Dynamics: All transitions use calibrated cubic-bezier springs; interactive buttons feature tactile scale depression (scale 0.975); staggered cascade delays on lists.
[ ] 24. Accessibility & Keyboard Spatial Navigation: Passes WCAG 2.2 AAA focus-visible criteria (2px ring + 2px offset + 4px canvas shadow); roving tabindex on toolbars/tabs; overlays trap focus and restore it on Escape.
[ ] 25. State Machine Exhaustiveness: 100% of interactive components explicitly define all 6 universal states (Idle, Hover, Active, Focus-Visible, Disabled, Loading/Skeleton) with zero visual ambiguity.
[ ] 26. Anti-Thick Left Border & Asymmetric Strip Check: 100% free of asymmetric border-l-4 / border-l-2 or thick accent bars on rounded cards, callouts, and active items; strictly utilizes crisp 1px uniform perimeter borders and soft background tint or decoupled floating indicators.
[ ] 27. Unified Canvas & Line-less Workspace Check: For modern productivity/developer tools and AI workspaces, validates seamless canvas integration without boxy hard dividers between sidebar and workspace, unified compact header/titlebar, floating action dock, and Gestalt negative-space separation.
[ ] 28. On-Demand Bespoke SVG Icon Check: When icons are needed, validates that icons are crafted on a 24x24 optical grid (2px margin) with crisp 1.5px stroke, stroke="currentColor", round linecap/linejoin, zero neon filter slop, and proper WCAG accessibility (aria-hidden="true" on decorative icons, aria-label on interactive controls).
[ ] 29. Single-Screen Viewport Containment Gate: Enforces strict 100dvh zero-spill architecture. Outer page scrollbar is eliminated; layout panes use internal bounded scroll zones with sleek thin scrollbars (scrollbar-width: thin).
[ ] 30. Optical Typographic Scale Hierarchy Gate: Clear typographic hierarchy separating Display KPI metrics, Page Headers, Section Titles, Body Text, and Micro/Caption Tags (10-11px with +0.05em tracking) without visual crowding.
[ ] 31. Multi-Tier Icon Scale & Optical Mass Gate: Icons are sized in calibrated tiers (Micro 12-14px, Compact 16-18px, Standard 20-22px, Prominent 24-28px, Hero 32-40px) with adjusted stroke weights (2.0px for micro, 1.5px standard, 1.25px hero) and optical weight balancing.
[ ] 32. Progressive Disclosure & Space-Saver Gate: Complex secondary actions and filters are tucked cleanly into accessible custom select/dropdown popovers or slide-over inspector sheets, preventing primary screen clutter.
[ ] 33. Horizontal Fade-Masked Scroll Rail Gate: Toolbars, filter chips, and icon carousels exceeding viewport width utilize smooth horizontal scrolling with CSS gradient edge masks (mask-image: linear-gradient(...)) and optional scroll arrows.
[ ] 34. Instant Multi-Device Responsiveness Gate: Single-screen layout adapts seamlessly across Desktop (3-pane cockpit), Laptop (auto-collapsed mini-rail), Tablet (touch-optimized drawer), and Mobile (bottom navigation dock + bottom sheets) without layout breakage.
[ ] 35. Page Split & Back Navigation Gate: Every entity has its own menu entry, a read-only list page, and separate create/edit form routes with a labelled back control that preserves list state. Zero single-page CRUD, zero create/edit form inside a modal, drawer, or inline row, and zero history traps.
```

---

## 9. STRICT COMPONENTIZED FORM POLICY (Zero Raw Native Forms & Unified Consistency)

Agents are **STRICTLY PROHIBITED** from using unstyled raw native browser/OS form widgets anywhere in an interface. Every single form field MUST use a dedicated `r-ui` Form Component so height, border radius, focus rings, validation states, keyboard navigation, and 12-canvas/12-accent theming stay 100% consistent.

### Banned Raw Native Controls & Mandatory `r-ui` Component Replacements
1. **Dropdown & Selection**: `<select>` / `<option>` are **STRICTLY BANNED** (OS Win32/Cocoa popups break dark themes and lack search/chips).
   - **Mandatory**: `Select` / `SearchableSelect` / `Combobox` (creatable, `.r-ui-custom-select`) or `MultiSelect` with removable chips (`.r-ui-multi-select`), all supporting integrated `label`/`hint`/`error`.
2. **Input + Label & Input + Select Combos**: Writing ad-hoc bare `<label>` + `<input>` without a `FieldGroup`/`TextField` wrapper, or placing misaligned `<input>` next to `<select>`, is **STRICTLY BANNED**.
   - **Mandatory**: `TextField`, `PasswordField`, `CurrencyInput`, `KeyValueListInput`, `FormErrorSummary`, and `InputWithSelect` (`.r-ui-input-select-combo` — unified 1px-bordered Input + Custom Select on left or right) with exact height parity.
3. **Date, Date-Range, Month, Time & Schedule**: `<input type="date">`, `<input type="datetime-local">`, `<input type="time">`, `<input type="month">`, `<input type="week">` are **STRICTLY BANNED** (browser-native calendar/clock pickers cannot be themed consistently and differ wildly across Chrome/Safari/Firefox/iOS).
   - **Mandatory**: `DatePicker` (`.r-ui-date-picker`), `DateRangePicker` (`.r-ui-date-range-picker` with quick presets + interactive calendar range grid), `MonthPicker` (`.r-ui-month-picker`), `TimePicker` (`.r-ui-time-picker`), and `DateTimePicker` (`.r-ui-datetime-picker`).
4. **Boolean, Choice, Range, Tags, Color & Verification**: Raw unstyled `<input type="checkbox">`, `<input type="radio">`, `<input type="color">`, `<input type="range">`, and `<input type="file">` are **STRICTLY BANNED**.
   - **Mandatory**: `Checkbox` / `CheckboxGroup` / `CheckboxCardGroup`, `RadioCardGroup`, `ToggleGroup`, `SwitchField`, `NumberStepper`, `Textarea` with live counter, `TagInput`, `SliderField` & `DualRangeSlider`, `ColorSwatchPicker`, `OtpInput`, and `Dropzone`.

### Unified Form Consistency Rules (Non-Negotiable)
1. **Identical Control Height Scale**: `Input`, `Select.Trigger`, `MultiSelect` (min-height), `DatePicker.Trigger`, `DateRangePicker.Trigger`, `TimePicker.Trigger`, `NumberStepper`, and `Button` MUST share the exact same height tokens:
   - `sm`: `30px` (`--r-ui-control-h-sm`)
   - `md` (default): `34px` (`--r-ui-control-h-md`)
   - `lg`: `40px` (`--r-ui-control-h-lg`)
2. **Mandatory `FieldGroup` Envelope**: Every control must sit inside `.r-ui-field-group` with Label above (`font-size: 0.75rem`, optional required `*`), consistent `6px` label-to-control gap, optional `.r-ui-field-hint`, and inline `.r-ui-field-error` / `.r-ui-field-success` tied via `aria-invalid` and `aria-describedby`.
3. **Structured Form Layout & Action Bar**: Forms use `.r-ui-form` (`display: flex; flex-direction: column; gap: 16px;`), `.r-ui-form-grid` (responsive 12-col / 2-col grid with `gap: 12px-16px`), optional `.r-ui-alert--above-form` summary banner, and `.r-ui-form-actions` where Cancel/Secondary and Primary Submit buttons share identical optical height.
4. **W3C ARIA & Keyboard Compliance**: Popovers (`Select`, `MultiSelect`, `DatePicker`, `DateRangePicker`, `TimePicker`) must support `aria-expanded`, `aria-haspopup`, `Escape` to close, click-outside dismissal, and keyboard navigation (`ArrowUp`/`ArrowDown`/`Enter`).

*Complete form specifications:* [r-ui-component-specs.md](references/r-ui-component-specs.md).

---

## 10. MANDATORY 9-PILLAR (70+ COMPONENT) ARCHITECTURE FOR DASHBOARD KITS

Whenever tasked with building a Dashboard Kit or UI Kit with `r-ui`, agents **MUST DELIVER THE COMPLETE 9-PILLAR SUITE (70+ PRODUCTION COMPONENTS)**. Partial or truncated cockpit monitors are strictly banned:

1. **Pillar 1 — Shell & Navigation**: Collapsible Sidebar (Expanded 240px & Mini-Rail 60px), Workspace/Org Switcher, Top Header, Breadcrumb Trail, Page Action Toolbar, Master-Detail Inspector Drawer.
2. **Pillar 2 — Metrics & Telemetry**: High-Density Stat Cards (Value, Delta %, Context Subtitle), Architectural Telemetry Ribbon (Anti-Card Overuse), Segmented Quota Gauges, ProgressBar, 90-Day Uptime Strip & Live Latency Pulse Dot.
3. **Pillar 3 — Data Tables & Collections**: High-Density Data Grid, Sortable Headers, Custom Row Checkbox (Indeterminate Support), Floating Bulk Action Bar, Pagination & Page Size Selector, Faceted Filter Popovers & Active Filter Chips, Empty States, Skeleton Shimmer.
4. **Pillar 4 — Data Visualization**: Time-Series Area Curves with interactive crosshair, Grouped/Stacked Bar Charts, Donut Distribution with center aggregate & legend, Latency Histogram, Interactive Chart Tooltips.
5. **Pillar 5 — Form & Inputs (Zero Native Forms)**: Custom Accessible Select (Searchable, Popover), Multi-Select with Removable Chips, Date & Date-Range Picker, Prefix/Suffix Inputs, Number Steppers, Textarea with Counter, Tactile Spring Switch, Custom Checkbox & Radio Cards, Dual-Thumb Range Slider, Drag-and-Drop Dropzone. Structured layout via the FormGrid / FormSection / FormActions components with FormErrorSummary anchoring.
6. **Pillar 6 — Feedback, Overlays & Drawers**: Modal Dialogs with backdrop blur, Slide-Over Sheet / Inspector Drawer, Slide-in ToastStack (ToastProvider + useToast) with tactile copy buttons (Success/Error/Warning/Info/Undo), Above-Form Contextual Alert Banners with inline copy actions, Destructive Confirmation Dialog, Micro Tooltips, Context Menu Popover.
7. **Pillar 7 — Navigation & Wayfinding**: Command Palette (`Ctrl+K` / `⌘+K`) with fuzzy search, Segmented Controls, Line/Pill Tabs, Stepper / Multi-Step Wizard, Tree Views.
8. **Pillar 8 — Identity, Display & Content**: Avatars & Stacked Avatar Groups with online presence dot, Status Badges with animated pulse dot, Activity Timeline / Audit Feed, Key-Value Metadata Grid, Code Snippet & JSON Inspector.
9. **Pillar 9 — Real-Time & DevOps Consoles**: Live Streaming Monospace Terminal Console (INFO/WARN/ERR/DEBUG, auto-scroll lock, log search), Secret Masking Env Var Editor, Latency Ping Meter.
10. **Interactive Component Showcase**: Must provide a live interactive catalog tab/page where all components across all 9 pillars can be tested for functionality and theme reactivity.
11. **Collection Surface Split**: Pillar 3 (Data Tables) and Pillar 5 (Forms) ship as separate pages per entity, joined by a menu entry, a primary action, and a labelled back control (Law 13). Never merge them into one route.
12. **Extended Suite**: Badge, Avatar, AvatarGroup, Tabs, Accordion, StatCard, Sparkline, Timeline, Stepper, Drawer, and JsonViewer cover identity, navigation, telemetry, and read-only inspection. Specs in section 22 of the component catalogue; exports in `r-ui-compound-components.tsx`.
13. **Visualization & Command Surface**: AreaChart, BarChart, DonutChart, and Gauge cover Pillar 4 with dependency-free SVG; CommandPalette covers Pillar 7. Specs in section 23.

*Technical specifications & master blueprint:* [r-ui-dashboard-kit-spec.md](references/r-ui-dashboard-kit-spec.md).

---

## 11. MANDATORY EXISTING COLOR & THEME CONFORMANCE PROTOCOL

Whenever creating new components, refactoring code, or modifying user interfaces in an existing codebase, agents **MUST OBEY THIS 4-STEP PROTOCOL BEFORE WRITING ANY CODE**:

```text
+---------------------------------------------------------------------------------+
|             EXISTING COLOR & THEME CONFORMANCE WORKFLOW                         |
+---------------------------------------------------------------------------------+
| 1. DISCOVERY & MAPPING ---> Audit :root, tokens, CSS vars, & active themes      |
| 2. ZERO FORCED NAMESPACE -> Never force --r-ui-* if project has its own tokens  |
| 3. ZERO ROGUE COLORS   ---> Ban hardcoded hex/rgb; 100% map to existing vars    |
| 4. THEME REACTIVITY    ---> Ensure dynamic adaptation to dark/light/accents     |
+---------------------------------------------------------------------------------+
```

### Context-Aware Token & Namespace Rule: Never Force `--r-ui-*` on Existing Codebases
- **Existing Projects**: If the project already has its own design tokens, CSS variables, or class utility conventions (such as `--background`, `--foreground`, `--primary`, `--border` in Shadcn/Radix, or `--color-*`, `--theme-*`, or Tailwind `@theme` utilities), the agent **MUST NOT** force `--r-ui-*` variables onto the project. Instead, adapt component styles directly to the project's native variables and conventions!
- **Greenfield / Standalone**: If the project is greenfield or has no established design tokens, default to the standard `--r-ui-*` namespace as the pristine foundation.

### Step 1: Pre-Flight Color & Theme Discovery Audit
Before writing a single line of CSS or component styling:
1. **Inspect Token & Style Files**: Search for `:root`, `tokens.css`, `themes.css`, `globals.css`, `tailwind.config`, or HTML attributes like `data-theme`, `data-r-ui-theme`, `data-r-ui-accent`.
2. **Map Semantic Roles to Project Variables**:
   - **Canvas & Surface**: Identify background base tokens (e.g. project's `--background`, `--color-canvas`, or `--r-ui-color-canvas`).
   - **Borders & Hairlines**: Identify border tokens (e.g. project's `--border`, `--color-border-standard`, or `--r-ui-color-border-standard`).
   - **Typography Hierarchy**: Identify text tokens (e.g. project's `--foreground`, `--color-text-primary`, or `--r-ui-color-text-primary`).
   - **Accents & Interactive States**: Identify brand/accent tokens (e.g. project's `--primary`, `--ring`, `--color-accent-primary`, or `--r-ui-color-accent-primary`).

### Step 2: Strict Ban on Rogue Hardcoded Colors (Zero Rogue Hex/RGB)
- **Absolute Rule**: Agents are **STRICTLY FORBIDDEN** from writing arbitrary hardcoded colors like `background: #1e293b; color: #64748b;` when the project already provides CSS variables such as `var(--background)`, `var(--color-surface)`, or `var(--r-ui-color-surface-elevated)`.
- All new and modified elements **100% MUST CONSUME EXISTING CSS VARIABLES / DESIGN TOKENS**.
- Violating an existing color system is classified as **UNACCEPTABLE SLOP & DESIGN INCONSISTENCY**.

### Step 3: Multi-Theme Reactivity Verification
- Every added or modified component must be validated across active canvas themes (e.g. switching from dark to light mode or between custom palettes).
- No static hardcoded text or background color may be used that results in broken contrast when the user changes themes.

### Step 4: Controlled Color Extension Protocol
- If a component requires a transparency or shade not yet exposed, **NEVER invent arbitrary colors**.
- Derive strictly using `rgba()` with registered accent tokens (e.g. `rgba(var(--primary-rgb), 0.15)` or `rgba(var(--r-ui-color-accent-primary-rgb), 0.15)`) or standard ramps (`50` through `950`).
- If a new permanent design token is genuinely required, declare it formally in the project's primary design token registry first.

---

## 12. SPATIAL HARMONY & PRECISION LAYOUT DOCTRINE (Macro/Micro Whitespace, Container Balance & Visual Cleanliness)

World-class interfaces are defined by **cleanliness, visual neatness, mathematical precision, consistency, and an exquisite balance between negative space (whitespace) and container content**. Negative space is not "wasted room", but an active architectural element that guides optical focus, provides cognitive breathing room, and establishes effortless hierarchy.

```text
+---------------------------------------------------------------------------------+
|                     THE 5 PILLARS OF SPATIAL HARMONY                            |
+-----------------+-----------------+-----------------+-------------+-------------+
| 1. 4pt/8pt Grid | 2. Gestalt Space| 3. Nested Radius| 4. Density  | 5. Optical  |
| Strict Harmonic | Macro vs Micro  | R_outer =       | Zero Dead   | Tabular &   |
| Multiples Only  | Proximity Ratios| R_inner + P     | Space Bounds| Axis Lock   |
+-----------------+-----------------+-----------------+-------------+-------------+
```

### 12.1. Strict 4pt / 8pt Harmonic Grid System
Every structural `padding`, `margin`, `gap`, `width`, and `height` **MUST BE A MULTIPLE OF 4px OR 8px**.
- **Strict Ban on Arbitrary Odd Values**: Never write arbitrary padding/margin like `margin-top: 13px;`, `gap: 17px;`, `padding: 22px;`, or `width: 317px;`.
- **Standard r-ui Spacing Scale**:
  - `4px` (`--r-ui-space-1`): Micro-gap (icon to label text, status dot to text, badge vertical padding).
  - `8px` (`--r-ui-space-2`): Compact-gap (spacing between input groups, list item padding, compact button).
  - `12px` (`--r-ui-space-3`): Standard-inner (form field gaps, compact card padding, subtitle margins).
  - `16px` (`--r-ui-space-4`): Standard container (card padding, standard flexbox gap, grid gap).
  - `24px` (`--r-ui-space-6`): Macro-gap (spacing between major cards, modal dialog padding, page toolbar padding).
  - `32px` (`--r-ui-space-8`): Section separation (spacing between major sections, outer container padding).
  - `48px` / `64px` (`--r-ui-space-12` / `16`): Hero section padding, empty state padding, or major dashboard splits.

### 12.2. Gestalt Proximity & Macro vs Micro Whitespace Ratios
Functionally related elements must sit closer to one another (*micro space*) than to distinct container boundaries (*macro space*).
- **The 1.5x - 2x Whitespace Hierarchy**:
  $$\text{Section Gap (24-32px)} > \text{Card Padding (16-24px)} > \text{Item Gap (8-12px)} > \text{Label-to-Input (4-6px)}$$
- **Example Slop Mistake**: A card title sits 20px away from its body, but the gap between two independent cards is only 12px. This destroys cognitive visual grouping.
- **Correct Spacing Pattern**:
  ```css
  /* CORRECT: Multi-tier spacing hierarchy */
  .r-ui-stat-card {
    padding: 16px;          /* Container padding */
    display: flex;
    flex-direction: column;
    gap: 12px;              /* Macro internal gap */
  }
  .r-ui-stat-card-header {
    display: flex;
    align-items: center;
    gap: 8px;               /* Micro icon-to-title gap */
  }
  .r-ui-stat-card-value {
    font-size: 24px;
    line-height: 1.2;
    margin-bottom: 2px;     /* Ultra-tight title to delta */
  }
  ```

### 12.3. Mathematical Nested Radius Formula
When an element sits inside a container with rounded corners (`border-radius`), the inner element's radius **MUST NOT EQUAL OR EXCEED** the outer radius.
- **Pure Concentric Radius Formula**:
  $$R_{\text{inner}} = \max(0, R_{\text{outer}} - \text{Padding})$$
- If the outer container has $R_{\text{outer}} = 16\text{px}$ and internal padding $\text{Padding} = 12\text{px}$, the inner child radius must be:
  $$R_{\text{inner}} = 16\text{px} - 12\text{px} = 4\text{px}$$
- **Why is this critical?** If the inner child uses the same radius as the outer container (e.g. both `16px`), the curves collide into an unsightly pinch (*corner pinch collision*), signaling amateur craftsmanship.

### 12.4. Container-to-Content Ratio & Zero Trapped Dead-Space
- **Anti Trapped Dead-Space**: Never place small content (e.g. a single line of text or one lone button) inside a giant `width: 100%` container spanning 1400px without upper bounds. Always enforce proportional `max-width`:
  - *Forms & Settings*: `max-width: 640px` or `720px`.
  - *Reading Text & Paragraphs*: `max-width: 65ch` to `72ch` (optimal human reading measure).
  - *Stat Cards / Metrics*: `grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));`.
- **Anti Claustrophobia**: Text must never touch container borders. Enforce at least `16px` padding on desktop cards and `12px` on mobile cards.
- **Vertical Asymmetric Harmony (Optical Header Ratio)**:
  - Card headers must be more compact than the card body ($P_{\text{header-v}} \approx 0.75 \times P_{\text{card-v}}$).

### 12.5. Precision Optical Alignment & Tabular Metrics
- **Mandatory Tabular Numbers on Dashboards**: All numeric figures in tables, metrics, balances, latency meters, and prices **MUST** declare:
  ```css
  font-variant-numeric: tabular-nums;
  text-align: right; /* for comparable table data */
  ```
  This eliminates horizontal shifting and jittering when numbers update or are visually scanned in column rows.
- **Optical Axis Vertical Centering**: Any inline pairing of `icon + text` or `badge + title` must declare `display: inline-flex; align-items: center; gap: 6px;` to lock a precise horizontal axis.
- **Baseline Alignment**: For adjacent controls (e.g. an input text field next to a submit button), guarantee identical heights (e.g. both `36px` or `40px`) with `box-sizing: border-box;` active to prevent 1px visual offsets.

### 12.6. Mandatory Layout Hygiene Checklist
Before marking any layout or component complete:
1. `[ ]` Do all padding, margin, and gap values strictly adhere to multiples of 4px/8px?
2. `[ ]` Does negative space feel breathable without feeling vacant (zero trapped dead-space)?
3. `[ ]` Do nested rounded elements strictly follow $R_{\text{inner}} = R_{\text{outer}} - P$?
4. `[ ]` Do all numeric metrics use `tabular-nums` and align cleanly?
5. `[ ]` Does the container adapt fluidly across viewports without unintended horizontal scrollbars?
6. `[ ]` Are all borders crisp, uniform 1px around the full perimeter (100% free of thick asymmetric left borders or `border-l-4` on rounded containers)?

### 12.7. Crisp Uniform 1px Perimeter & Ban on Asymmetric Left Borders (Anti-Slop Callout & Card Doctrine)

```text
+---------------------------------------------------------------------------------+
|              UNIFORM 1PX PERIMETER VS THICK ASYMMETRIC BORDER SLOP             |
+---------------------------------------------------------------------------------+
| ❌ SLOP:  border-left: 4px solid var(--accent); border-radius: 8px; (Distorted) |
| ✅ R-UI:  border: 1px solid var(--border); bg: rgba(accent, 0.08); + Pill Dot   |
+---------------------------------------------------------------------------------+
```

#### Why Are Thick Left Borders Banned on Rounded Containers?
1. **Geometric Corner Distortion**: When `border-left-width` (e.g. 3px or 4px) differs from top/bottom/right (1px or 0px) on an element with `border-radius`, browser layout engines distort the ellipse of the rounded corner. The curve stretches unevenly, producing a visible bulge or pinch at the top-left and bottom-left seams.
2. **Outdated Low-Effort Visual Language**: The single thick colored left border was an expedient pattern in early UI frameworks to indicate "active workspace" or "warning callout". In modern high-craft interfaces, this visual shortcut feels heavy, distracting, and dated.

#### The 3 Canonical Modern Alternatives:
```css
/* 1. RECOMMENDED: Uniform 1px border with subtle tonal background */
.r-ui-nav-item.is-active,
.r-ui-card--selected {
  border: 1px solid rgba(var(--r-ui-color-accent-primary-rgb), 0.35);
  background-color: rgba(var(--r-ui-color-accent-primary-rgb), 0.08);
  color: var(--r-ui-color-text-primary);
}

/* 2. DECOUPLED FLOATING PILL: When a directional vertical indicator is required */
.r-ui-nav-item-active-indicator {
  position: absolute;
  left: 6px;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 16px;
  border-radius: var(--r-ui-radius-full);
  background-color: var(--r-ui-color-accent-primary);
}

/* 3. OPTICAL 1PX INNER RING: When highlighting without expanding layout box */
.r-ui-card--highlighted {
  border: 1px solid var(--r-ui-color-border-standard);
  box-shadow: 0 0 0 1px var(--r-ui-color-accent-primary), var(--r-ui-shadow-xs);
}
```

---

## 13. COLOR SCIENCE & PALETTE ARCHITECTURE (The 60-30-10 Rule, Undertone Families, 9-Step Tonal Ramps & Semantic Feedback Harmony)

Color usage in world-class interfaces is not decorative seasoning, but **a precise optical hierarchy communication system**. Agents using `r-ui` must understand and apply color science:

```text
+-----------------------------------------------------------------------------------------+
|                         THE 60-30-10 SPATIAL COLOR FORMULA                              |
+------------------------------------+--------------------------------+-------------------+
| 60% DOMINANT FOUNDATION             | 30% STRUCTURAL SECONDARY       | 10% FOCAL ACCENT  |
| Canvas, Surfaces, Cards, Dialogs   | Hairlines, Borders, Subtitles  | Primary CTA, Ring |
| Unified Neutral Undertone Family   | Table Headers, Neutral Badges  | Active Tab, Dot   |
+------------------------------------+--------------------------------+-------------------+
```

### 13.1. The 60-30-10 Spatial Color Formula
1. **60% Dominant Neutral Foundation**: Covers canvas backdrops (`--r-ui-color-canvas`), surface panels (`--r-ui-color-surface`), and elevated cards (`--r-ui-color-surface-elevated`). This foundation provides a calm stage for content without visual noise.
2. **30% Structural Secondary & Boundaries**: 1px subtle hairlines (`--r-ui-color-border-subtle`), standard dividers (`--r-ui-color-border-standard`), secondary body text (`--r-ui-color-text-secondary`), hover backdrops, and neutral badges.
3. **10% Calibrated Focal Accent**: Primary action buttons (*primary CTA*), keyboard focus rings (*focus ring*), active tab indicators, and critical status pulses. **When everything is colorful, nothing stands out.**

### 13.2. The 4 Coherent Neutral Undertone Families
Never use raw gray `#808080` or dead black `#000000` without temperature. Select one consistent neutral undertone family:
- **Cool Slate (Hue 215°–225°)**: Tech, Cloud, DevOps, Network Security. Character: cool, analytical, precise (`#07090e` / `#0f1422`).
- **Neutral Zinc (Hue 240°, saturation 4–8%)**: Linear/Apple style, modern SaaS, minimalist workspaces. Character: balanced, clean, versatile (`#09090b` / `#141418`).
- **Warm Stone / Oat (Hue 35°–45°)**: Editorial, Luxury, Media Publishing, Lifestyle. Character: organic, warm, comfortable (`#0f0e0c` / `#faf8f5`).
- **OLED Obsidian (Hue 260°, saturation 2–4%)**: Creative Studios, AI Labs, Media Players. Character: deep, cinematic contrast (`#040405` / `#0d0e12`).
> **Anti-Dissonance Law**: Never mix different neutral undertones in the same layout (e.g. placing a warm stone card inside a cool slate canvas).

### 13.3. The 9-Step Tonal Ramp Architecture (50–950)
Every accent and neutral ramp adheres to a uniform lightness ladder:
- `50` & `100`: Ultra-subtle tints for hover backdrops and soft badges.
- `200` & `300`: Hairline borders and light mode interactive controls.
- `400` & `500`: Light mode primary accent and dark mode disabled text.
- `600` & `700`: Dark mode primary accent and hover/pressed states.
- `800` & `900`: Dark mode card surfaces and elevated containers.
- `950`: Deepest dark mode canvas foundation.

### 13.4. The Non-Neon Semantic Feedback Quartet
Feedback status must be crisp and instantly legible while remaining visually calm:
- **Success (Emerald Green)**: `--r-ui-color-success: #10b981;` with soft tint `rgba(16, 185, 129, 0.12)`.
- **Warning (Amber Honey)**: `--r-ui-color-warning: #f59e0b;` with soft tint `rgba(245, 158, 11, 0.12)`.
- **Error (Rose/Crimson Red)**: `--r-ui-color-error: #ef4444;` with soft tint `rgba(239, 68, 68, 0.12)`.
- **Info (Sky/Cyan Blue)**: `--r-ui-color-info: #0ea5e9;` with soft tint `rgba(14, 165, 233, 0.12)`.
> **Multi-Channel Principle**: Never rely solely on color to communicate status; always accompany with an icon or descriptive badge.

---

## 14. TYPOGRAPHIC COMPOSITION DOCTRINE (3-Tier Font Hierarchy, Modular Scaling, Leading Ratios, The Tracking Inversion Law & 3-Weight Discipline)

Typography accounts for 90% of user interface design. High-end typography is achieved through **mathematical modular scales, proportional leading ratios, and micro-tracking discipline**.

```text
+-----------------------------------------------------------------------------------------+
|                        THE 3-TIER TYPOGRAPHIC ARCHITECTURE                              |
+-----------------------------+-----------------------------+-----------------------------+
| TIER 1: DISPLAY & BRAND     | TIER 2: INTERFACE & BODY    | TIER 3: MONOSPACE TABULAR   |
| Character, Geometry, Scale  | Legibility, x-Height, Crisp | Fixed Pitch, Tabular Nums   |
| Plus Jakarta Sans / Geist   | Geist Sans / Inter Display  | JetBrains Mono / Geist Mono |
| Leading: 1.05 - 1.20 (Tight)| Leading: 1.50 - 1.65 (Prose)| Leading: 1.30 (Monospace)   |
| Tracking: -0.025em (Tight)  | Tracking: -0.005em (Neutral)| Tracking: 0.00em (Tabular)  |
+-----------------------------+-----------------------------+-----------------------------+
```

### 14.1. The 3-Tier Font Family Pairing Engine
1. **Tier 1 — Display & Brand Typography**: Establishes identity and geometric visual character (`Plus Jakarta Sans`, `Geist`, `Clash Display`, `Space Grotesk`). Used for H1, H2, and Hero headlines.
2. **Tier 2 — Interface & Body Typography**: Features high x-height, open apertures, and superior legibility at small sizes (`Geist Sans`, `Plus Jakarta Sans`, `Inter Display`, `Satoshi`). Used for forms, buttons, tables, and descriptive paragraphs.
3. **Tier 3 — Tabular & Monospace Typography (Data & Telemetry)**: Uniform glyph widths (*fixed pitch*) for statistics, comparative tables, audit logs, timestamps, and code (`JetBrains Mono`, `Geist Mono`, `SF Mono`).

### 14.2. Fluid Modular Scales (Clamp-Based Scaling)
Avoid arbitrary font sizes; use responsive `clamp()` formulas that adapt smoothly across viewports without jarring breakpoint jumps:
- **Hero Title**: `clamp(2.25rem, 1.5rem + 3.75vw, 4.25rem)` (36px–68px).
- **H1**: `clamp(1.85rem, 1.25rem + 2.5vw, 3rem)` (30px–48px).
- **H2**: `clamp(1.5rem, 1.15rem + 1.6vw, 2.25rem)` (24px–36px).
- **H3**: `clamp(1.25rem, 1.05rem + 1vw, 1.75rem)` (20px–28px).
- **Body Base**: `clamp(0.875rem, 0.85rem + 0.15vw, 1rem)` (14px–16px).
- **Caption / UI Label**: `0.8125rem` (13px).
- **Micro Badge / Eyebrow**: `0.6875rem`–`0.75rem` (11px–12px).

### 14.3. Leading Discipline (Line-Height Vertical Rhythm)
Line height must adapt inversely to font size:
1. **Large Headlines (Display & H1/H2)**: Leading **Tight (1.05–1.20)**. When large text uses loose leading, words fracture and appear visually disconnected.
2. **UI Controls, Form Inputs & Buttons**: Leading **Snug (1.25–1.35)**. Ensures text is optically centered vertically inside 36px–40px buttons and inputs without clipping accents or descenders.
3. **Paragraphs & Long-Form Reading**: Leading **Relaxed (1.50–1.65)** with line lengths bounded to `max-width: 65ch–72ch` to maintain smooth eye tracking across lines.

### 14.4. The Tracking Inversion Law (Letter-Spacing)
> **The Golden Law of Letter Spacing**:  
> *The larger the font size, the tighter the tracking. The smaller the font size, the wider the tracking.*
- **Large Headlines (>= 24px)**: Negative Tracking (`letter-spacing: -0.025em` to `-0.020em`). Binds large characters into solid, punchy words.
- **Normal Body Text (14px–18px)**: Neutral Tracking (`letter-spacing: 0` or `-0.005em`).
- **Micro-Labels & Eyebrow All-Caps (<= 12px)**: Positive Expanded Tracking (`letter-spacing: 0.05em` to `0.08em; text-transform: uppercase;`). Prevents small uppercase letters from fusing together into illegible ink-blobs.

### 14.5. Strict 3-Weight Discipline (Anti-Weight Explosion)
Never use more than 3 font weights on a single screen:
- `Regular (400)`: Body text, table data cells, long descriptions.
- `Medium (500)`: Form labels, table headers, navigation links, secondary buttons.
- `Semi-Bold / Bold (600 / 700)`: Primary titles, stat card metric values, primary action buttons.
> **Ban**: Mixing font weights 300, 400, 500, 600, 700, 800, 900 across the same interface.

### 14.6. The 3-Tier Text Luminance Contrast Hierarchy
- **Primary Text (100% legibility)**: Headlines, primary numerical values, active selected items (`--r-ui-color-text-primary`).
- **Secondary Text (65–70% contrast)**: Subtitles, input field labels, metadata keys (`--r-ui-color-text-secondary`).
- **Tertiary / Muted Text (≥4.5:1 floor at small sizes)**: Timestamps, placeholder hints, breadcrumb dividers, shortcuts (`--r-ui-color-text-tertiary`, `--r-ui-color-text-muted`). Hierarchy below secondary is carried by size, weight, and hue — never by dropping small text under the 4.5:1 AA floor (enforced by `scripts/gen-themes.mjs` on canvas/surface/elevated/overlay).

---

## 15. KINETIC PHYSICS & HAPTIC MICRO-INTERACTIONS (Designspells Delight & Kinetic Feedback)

Micro-interactions transform interfaces from static layouts into responsive physical instruments:

```text
+---------------------------------------------------------------------------------+
|                         KINETIC INTERACTION PROTOCOL                            |
+---------------------------------------------------------------------------------+
| 1. SPRING PHYSICS     ---> cubic-bezier(0.16, 1, 0.3, 1) timing curves          |
| 2. TACTILE CLICK      ---> scale(0.975) depression on mousedown / touch         |
| 3. STAGGERED CASCADE  ---> calc(index * 35ms) entrance delays on collections    |
| 4. MORPHING FEEDBACK  ---> Fluid icon transformation (Copy to Checkmark)        |
+---------------------------------------------------------------------------------+
```

### 15.1. Standard Haptic Click Depression
All buttons and interactive cards must implement active physical depression:
```css
.r-ui-btn:active,
.r-ui-card-interactive:active {
  transform: scale(0.975);
  transition: transform var(--r-ui-duration-instant) var(--r-ui-ease-spring-snappy);
}
```

### 15.2. Staggered Cascade Entrance
Collections, grids, and tables animate smoothly using index-based staggering:
```css
.r-ui-stagger-item {
  animation: rUiFadeSlideUp var(--r-ui-duration-normal) var(--r-ui-ease-spring-snappy) backwards;
  animation-delay: calc(var(--item-index, 0) * 35ms);
}
```

*Complete interaction specifications:* [r-ui-interaction-and-accessibility-spec.md](references/r-ui-interaction-and-accessibility-spec.md).

---

## 16. ACCESSIBILITY, FOCUS MANAGEMENT & KEYBOARD SPATIAL NAVIGATION (WCAG 2.2 AAA)

High-craft software guarantees complete keyboard autonomy and screen reader accessibility:

```text
+---------------------------------------------------------------------------------+
|                         KEYBOARD & ACCESSIBILITY TRIAD                          |
+---------------------------------------------------------------------------------+
| 1. DOUBLE-RING FOCUS   ---> 2px outline + 2px offset + 4px canvas shadow        |
| 2. ROVING TABINDEX     ---> Arrow-key navigation inside toolbars and tablists   |
| 3. ARIA LIVE REGIONS   ---> aria-live="polite" for dynamic telemetry and toasts |
+---------------------------------------------------------------------------------+
```

### 16.1. The Double-Ring Focus State (WCAG 2.2 AAA)
Never write `outline: none` without providing the calibrated double-ring focus replacement:
```css
:focus-visible {
  outline: 2px solid var(--r-ui-color-focus-ring) !important;
  outline-offset: 2px !important;
  box-shadow: 0 0 0 4px var(--r-ui-color-canvas) !important;
}
```

### 16.2. Roving Tabindex for Toolbars & Menus
Toolbars, segmented buttons, and tabs maintain a single `tabindex="0"` stop in the DOM flow. Inner items are navigated using `ArrowLeft` / `ArrowRight` or `ArrowUp` / `ArrowDown`.

---

## 17. COMPONENT STATE EXHAUSTIVENESS (The 6 Universal States & Edge Cases)

No component is declared complete until all **6 universal states** are formally defined:

```text
+---------------------------------------------------------------------------------+
|                        THE 6 UNIVERSAL COMPONENT STATES                         |
+-----------------+-----------------+-----------------+-------------+-------------+
| 1. IDLE         | 2. HOVER        | 3. ACTIVE/PRESS | 4. FOCUS    | 5. DISABLED |
| Base Rest State | Optical Lift    | Scale Depress   | Double-Ring | 40% Opacity |
+-----------------+-----------------+-----------------+-------------+-------------+
| 6. LOADING / SKELETON SHIMMER     ---> aria-busy="true" animated gradient pulse |
+---------------------------------------------------------------------------------+
```

- **Empty State Requirement**: Any data collection, table, or search result must include a designated empty state with an icon, explanatory title, resolution guidance, and clear primary CTA.
- **Form Error State**: Invalid inputs declare `.is-error` with semantic border color, error tint, and an accompanying message with icon (`role="alert"`).

*Complete interaction, accessibility & state specifications:* [r-ui-interaction-and-accessibility-spec.md](references/r-ui-interaction-and-accessibility-spec.md).

---

## 18. UNIFIED CANVAS & LINE-LESS WORKSPACE DOCTRINE (Seamless Master-Detail, Unified Title Bar & Border-Free Layout)

Modern pro-tier developer environments, creative suites, and AI workspaces (Linear, Raycast, Cursor, Antigravity, T-Line Desktop) have evolved beyond traditional boxy, heavily segmented desktop layouts. Instead of confining navigation, menus, and content into isolated, high-contrast bordered panels, they adopt a **Unified Canvas Architecture**:

```text
+---------------------------------------------------------------------------------------------------+
|                                 UNIFIED CANVAS & LINE-LESS WORKSPACE                              |
+---------------------------------------------------------------------------------------------------+
|  [Menu] [Breadcrumb / Workspace Location]                          [_] [□] [X]  <-- UNIFIED TITLE |
+---------------------------------------------------------------------------------------------------+
|  SIDEBAR / SESSION RAIL          |  PRIMARY WORKSPACE & CANVAS                                    |
|  - Muted secondary typography    |  - High-contrast active stage                                  |
|  - Zero hard border-right divider|  - Proportional 4pt/8pt negative space                         |
|  - Soft-tint interactive hover   |  - Full-bleed monolithic canvas surface                        |
|  - Flush with main canvas        |                                                                |
|                                  |        +---------------------------------------------+         |
|                                  |        |  (•) Floating Island / Action Prompt Dock   |         |
|                                  |        +---------------------------------------------+         |
+----------------------------------+----------------------------------------------------------------+
```

### 18.1. Monolithic Canvas & Line-less Split View (Anti-Boxy Architecture)
- **The Visual Defect of Legacy Boxy Layouts**: Placing high-contrast vertical line dividers (`border-right: 1px solid #333` or 2px beveled splitters) between the sidebar and the main content creates visual claustrophobia. It partitions the screen into rigid visual cages and distracts the eye.
- **The Monolithic Canvas Principle**: The sidebar (navigation/session history) and the primary workspace share the **exact same root canvas surface background** (`--r-ui-color-canvas` / `--background`) or an ultra-subtle tonal delta (less than 2% luminance shift).
- **Zero Hard Vertical Divider**: Remove rigid full-height `border-right` dividers between master (sidebar) and detail (workspace). Visual division is achieved entirely through **Gestalt Proximity**, **Negative Space**, and **Luminance Contrast Hierarchy**.

### 18.2. Unified Title Bar & Client-Side Decoration (CSD / Extended Title Bar)
Traditional desktop interfaces waste valuable vertical real estate by stacking an OS title bar, an application menu bar, and a navigation bar into 3 separate vertical tiers (consuming 90px–120px).
- **The Unified Header Standard**: Merge the Menu Bar (`Window`, `File`, `View`), Breadcrumb Trail / Current Context (`workspace / task / file`), and Window Controls (`Minimize`, `Maximize`, `Close`) into a **single 36px–42px unified header row**.
- **Cross-Platform Implementation**:
  - *Electron / Tauri / Desktop*: Utilize `titleBarStyle: 'hidden'` with inset traffic lights/controls or custom client-side window buttons.
  - *Web & SaaS Workspaces*: Position breadcrumbs, workspace selectors, and top-level menu triggers inline within the master header strip.
  - *Vertical Space Conservation*: Returns 30px–60px of vertical working room directly to the user's primary focus area.

### 18.3. Floating Action & Input Dock (Capsule Island Architecture)
Rather than pinning input bars and primary action strips rigidly against the bottom edge of the viewport with a full-width border-top divider:
- **Detached Floating Dock**: Elevate primary command inputs, chat prompts, or batch actions into a floating pill/capsule dock centered horizontally over the canvas.
- **Craft Constraints**:
  - Bound width proportionally (`max-width: 640px` to `768px`).
  - Use a subtle backdrop blur (`backdrop-filter: blur(8px)`), a crisp 1px hairline border (`border: 1px solid var(--r-ui-color-border-standard)`), and micro-elevation (`box-shadow: 0 4px 20px rgba(0, 0, 0, 0.15)`).
  - Provide comfortable bottom clearance (`margin-bottom: 24px` to `32px`) so content can breathe beneath it.

### 18.4. How to Separate Navigation and Workspace Without Lines
When border dividers are eliminated, layout clarity is maintained through 3 strict optical rules:
1. **Typographic Luminance Contrast**:
   - Sidebar item labels and metadata use secondary/muted luminance (`--r-ui-color-text-secondary` or `--r-ui-color-text-tertiary`, 50%–65% contrast).
   - Main workspace headings and active editor text use primary luminance (`--r-ui-color-text-primary`, 100% legibility).
2. **Negative Space Gutters (Gestalt Continuity)**:
   - Enforce an uninterrupted vertical column gap (`padding: 16px` to `24px`) between the rightmost edge of sidebar text and the leftmost edge of workspace content.
3. **Soft-Tint Interactive Surfaces**:
   - Hover and selected states in the sidebar use gentle translucent tint fills (`rgba(var(--r-ui-color-accent-primary-rgb), 0.08)` or subtle surface highlights) with uniform 1px border or decoupled pill indicators, preserving seamless boundary integration.

---

## 19. ON-DEMAND BESPOKE SVG ICON CRAFTING DOCTRINE (Zero-Dependency Just-In-Time Iconography)

Rather than installing bloated third-party icon packages (Lucide, FontAwesome, Heroicons) that introduce hundreds of unused glyphs and lack project-specific domain iconography, agents and developers using `r-ui` **MUST CRAFT BESPOKE SVG ICONS ON-DEMAND** according to the exact functional needs of the interface being built.

```text
+---------------------------------------------------------------------------------------------------+
|                        ON-DEMAND BESPOKE SVG ICON CRAFTING PROTOCOL                               |
+---------------------------------------------------------------------------------------------------+
| 1. THE 24×24 OPTICAL GRID  ──► 2px exterior margin; 20×20px live drawing bounds                   |
| 2. UNIFORM 1.5PX STROKE    ──► stroke-width: 1.5; stroke-linecap: round; integer coordinate snap  |
| 3. 100% CURRENTCOLOR       ──► Zero rogue hex; inherits text color & responds to active theme     |
| 4. ZERO NEON BLUR SLOP     ──► Ban <filter>, drop-shadow blur inside SVG; clean vectors only      |
| 5. MULTI-CHANNEL SEMANTICS ──► Never convey status by color alone; pair with semantic icon glyph  |
| 6. WCAG 2.2 AAA ACCESSIBLE ──► aria-hidden="true" on decorative; aria-label on interactive button |
+---------------------------------------------------------------------------------------------------+
```

### 19.1. Anti-Third-Party Icon Bloat Mandate
1. **Zero External Icon Libraries**: Never install external NPM icon packages for a few simple buttons or navigation items.
2. **Context-Driven Just-In-Time Crafting**: Craft only the exact SVG glyphs needed by the component. If a component needs a search trigger, write an inline `<svg>` with a clean lens and stem. If an AI status bar needs a token gauge, craft an authentic 24×24 gauge path directly.
3. **No Decorative Clutter**: Do not sprinkle random icons purely as visual noise. Every icon must serve a distinct navigational, semantic, or action purpose.

### 19.2. The 24×24 Optical Grid & Geometry Standard
- **Primary Canvas**: `viewBox="0 0 24 24"`.
- **Live Drawing Area**: $20 \times 20\text{px}$ bounded between $x \in [2, 22]$ and $y \in [2, 22]$ (2px outer margin).
- **Micro / Tabular Variant**: `viewBox="0 0 16 16"` with 1px outer margin and `stroke-width="1.75"` or `2.0`.
- **Stroke Uniformity**: `stroke-width="1.5"`, `stroke-linecap="round"`, `stroke-linejoin="round"`, `fill="none"`.
- **Pixel Snapping**: Coordinate points must be integers or exact half-pixels (`0.5`) to eliminate anti-aliasing fuzziness.

### 19.3. 100% Theme Reactivity Contract (`currentColor`)
- **No Rogue Hex in Vectors**: Never write `stroke="#38bdf8"` or `fill="#000000"` inside an SVG path.
- **Inherited Chromatic Harmony**: Always set `stroke="currentColor"` (and `fill="currentColor"` for duotone or solid elements). When a user switches between `dark-nebula`, `clean-light`, or any accent theme (`cyan`, `emerald`, `crimson`), the icon automatically inherits the container's typography or accent tokens without manual CSS overrides.

### 19.4. Zero-Dependency Inline Component Wrapper
When writing components, use this lightweight inline wrapper pattern:
```tsx
const RUiIcon = ({ size = 20, label, children, ...props }) => (
  <svg
    viewBox="0 0 24 24"
    width={size}
    height={size}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden={!label}
    role={label ? "img" : "presentation"}
    focusable="false"
    style={{ display: "inline-block", verticalAlign: "middle", flexShrink: 0 }}
    {...props}
  >
    {label && <title>{label}</title>}
    {children}
  </svg>
);
```

### 19.5. On-Demand Geometric Primitives Reference
- *Chevron Down*: `<path d="m6 9 6 6 6-6" />`
- *Arrow Right*: `<path d="M5 12h14M12 5l7 7-7 7" />`
- *Search*: `<circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />`
- *Close*: `<path d="M18 6 6 18M6 6l12 12" />`
- *Checkmark*: `<path d="M5 13l4 4L19 7" />`
- *Terminal*: `<path d="m4 17 6-6-6-6M12 19h8" />`
- *Pulse Activity*: `<path d="M22 12h-4l-3 9L9 3l-3 9H2" />`
- *Warning Triangle*: `<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3ZM12 9v4M12 17h.01" />`

### 19.6. Kinetic Micro-Interactions & State Morphing (Designspells Delight)
- **Haptic Pop & Draw**: Pair success states (like copying tokens) with a tactile scale pop `scale(1.15)` and self-drawing stroke animation (`stroke-dashoffset`).
- **Center-Axis Spring Rotation**: Animate disclosure chevrons using `transform-origin: 12px 12px; transform: rotate(180deg)` with spring physics `cubic-bezier(0.16, 1, 0.3, 1)` (180ms–240ms duration) to eliminate layout jitter.
- **Dynamic Masking & Radar Pulses**: Support live status telemetry with expanding radar ripple rings and animated secret reveal lines.

*Complete on-demand recipes, kinetic morphing kit & optical balance guide:* [r-ui-on-demand-icon-crafting.md](references/r-ui-on-demand-icon-crafting.md).

---

## 20. VIEWPORT-FIT SINGLE-SCREEN COCKPIT DOCTRINE (100dvh Zero-Spill Architecture)

```text
+---------------------------------------------------------------------------------------------------+
|                        VIEWPORT-FIT SINGLE-SCREEN COCKPIT ARCHITECTURE                            |
+---------------------------------------------------------------------------------------------------+
|  [ TOP COMPACT HEADER ] ── 48px Fixed Height (Org Switcher, Breadcrumb, Status, Quick Actions)    |
+-----------------------------------+---------------------------------------------------------------+
|  COLLAPSIBLE SIDEBAR RAIL         |  MAIN WORKSPACE VIEWPORT-FIT (Height: calc(100dvh - 48px))    |
|  240px (Expanded) / 60px (Mini)   |  +---------------------------------------------------------+  |
|  Zero-Scroll Primary Navigation   |  | TELEMETRY RIBBON: Compact 1-line Stat Gauges (Zero Gap) |  |
|                                   |  +---------------------------------------------------------+  |
|  - Workspace Pill                 |  | SPLIT-PANE WORKSPACE:                                   |  |
|  - Main Nav Groups                |  | - Entity List / Data Table (Bounded Scroll: thin bar)   |  |
|  - Bottom Profile Dock            |  | - Detail Inspector Pane (Zero Page Reload)              |  |
|                                   |  +---------------------------------------------------------+  |
|                                   |  | [ FLOATING / STICKY ACTION DOCK ] (36-44px Bottom Dock) |  |
+-----------------------------------+---------------------------------------------------------------+
```

### 20.1. The Zero-Outer-Scroll Invariant
1. **No Window-Level Page Scrolling**: Analytical dashboards, DevOps telemetry consoles, and SaaS cockpits must fit entirely within the browser viewport (`height: 100dvh; overflow: hidden;`).
2. **Inner Bounded Scroll Panes**: When content (such as data tables, terminal feeds, or inspector forms) exceeds its allocated container, scrolling occurs **strictly within that specific pane** (`overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin;`). The header, sidebar, telemetry ribbons, and action docks remain perfectly anchored.
3. **No Trapped Dead-Space**: Panes expand to fill available height using Flexbox (`flex: 1 1 0; min-height: 0;`) or CSS Grid (`grid-template-rows: auto 1fr auto;`), guaranteeing that no empty void or awkward gap appears between sections.

### 20.2. Core Viewport-Fit CSS Architecture
```css
/* Root Cockpit Scaffold */
.r-ui-cockpit-viewport {
  width: 100vw;
  height: 100dvh;
  max-height: 100dvh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--r-ui-color-canvas);
  color: var(--r-ui-color-text-primary);
}

/* 48px Compact Header */
.r-ui-cockpit-header {
  height: var(--r-ui-header-compact-h, 48px);
  min-height: var(--r-ui-header-compact-h, 48px);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 var(--r-ui-space-4);
  border-bottom: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface);
  z-index: var(--r-ui-z-sticky);
}

/* Main Split Workspace */
.r-ui-cockpit-workspace {
  flex: 1 1 0;
  min-height: 0; /* Crucial for nested flex scrolling */
  display: flex;
  overflow: hidden;
}

/* Bounded Scroll Inner Pane */
.r-ui-bounded-pane {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--r-ui-color-border-standard) transparent;
  padding: var(--r-ui-space-4);
}
```

---

## 21. OPTICAL HIERARCHY DOCTRINE: BESAR-KECIL TEKS & MULTI-TIER ICON SCALING

To pack rich information into a single screen without creating cognitive noise, `r-ui` enforces strict optical contrast between typography and iconography:

```text
+---------------------------------------------------------------------------------------------------+
|                      BESAR-KECIL TYPOGRAPHY & ICON OPTICAL MATCHING TABLE                         |
+---------------------+-------------------+---------------------+------------------+----------------+
| TIER / ROLE         | FONT SIZE & TRACK | LINE-HEIGHT / WT    | ICON SIZE & STRK | PRIMARY USAGE  |
+---------------------+-------------------+---------------------+------------------+----------------+
| Hero / KPI Value    | 28px - 36px (-3%) | 1.10 / Extrabold 800| 32px (1.25px str)| Big metrics    |
| Page / Drawer Title | 18px - 20px (-2%) | 1.25 / Bold 700     | 24px (1.50px str)| Screen titles  |
| Section Header      | 14px - 15px (-1%) | 1.35 / Semibold 600 | 20px (1.50px str)| Card headers   |
| Standard UI / Body  | 13px - 14px ( 0%) | 1.45 / Regular 400  | 16px (1.50px str)| Inputs, rows   |
| Compact / Meta      | 12px ( 0%)        | 1.30 / Medium 500   | 14px (1.75px str)| Secondary info |
| Micro / Caption Tag | 10px - 11px (+6%) | 1.15 / Bold 700     | 12px (2.00px str)| Status badges  |
+---------------------+-------------------+---------------------+------------------+----------------+
```

### 21.1. Typographic Contrast Rules (Besar-Kecil Text)
1. **KPI Numerics (Big Text)**: Large figures (`$284,920`, `99.98%`) use `28px–36px` font with `font-variant-numeric: tabular-nums; letter-spacing: -0.03em; font-weight: 800`.
2. **Context Labels (Small Micro-Text)**: Underneath large KPIs, use `10px–11px` uppercase metadata (`MONTHLY RECURRING REVENUE`) with `letter-spacing: 0.06em; font-weight: 700; color: var(--r-ui-color-text-tertiary);`.
3. **Leading Ratios**: Never let body leading (`1.6`) contaminate display titles (`1.10`) or compact UI rows (`1.35`). Proportional line-height prevents vertical ballooning on single-screen views.

### 21.2. Multi-Tier Bespoke Icon Sizing (Besar-Kecil Icon)
1. **Micro Icons (`12px–14px`)**: Used inside status pills, inline table tags, and breadcrumb chevrons. Declare `stroke-width="2.0"` so thin strokes do not wash out at small scales.
2. **Compact Icons (`16px–18px`)**: Used for table row action buttons, input prefixes, and dropdown chevrons. Declare `stroke-width="1.5"`.
3. **Standard Icons (`20px–22px`)**: Used for primary sidebar navigation links and header utility icons. Declare `stroke-width="1.5"`.
4. **Prominent Icons (`24px–28px`)**: Used for modal titles and feature card headers. Declare `stroke-width="1.5"`.
5. **Hero Icons (`32px–40px`)**: Used for empty states, success celebrations, and onboarding. Declare `stroke-width="1.25"` to prevent heavy visual clunkiness.

---

## 22. PROGRESSIVE DISCLOSURE & INTERACTIVE SPACE-SAVERS (Custom Dropdowns & Popovers)

To maintain a clean, uncluttered single-screen interface without sacrificing deep capability, secondary filters, complex options, and row actions must be deferred to **Custom Accessible Dropdowns & Popovers**:

```text
+---------------------------------------------------------------------------------------------------+
|                        PROGRESSIVE DISCLOSURE DENSITY ARCHITECTURE                                |
+---------------------------------------------------------------------------------------------------+
|  [ PRIMARY SCREEN: High-Priority Signals Only ]                                                   |
|  - Quick search field + 3-4 top filter pills                                                      |
|  - Compact Trigger: [ ▾ More Filters (3) ] ──► Opens Floating Popover Menu                        |
|  - Row Action Trigger: [ ··· ]             ──► Opens Context Menu (Edit, Clone, Archive, Delete)  |
|  - Entity Row Click:                       ──► Slides out Right Inspector Drawer (Zero Navigation)|
+---------------------------------------------------------------------------------------------------+
```

### 22.1. Custom Accessible Dropdown Anatomy
- **Trigger Element**: Sleek compact button (`height: 32px; padding: 4px 10px; font-size: 13px; border-radius: 6px;`). Displays current active label, leading icon, and an animated chevron that rotates smoothly on open (`transform: rotate(180deg)`).
- **Floating Popover**:
  - `position: absolute; z-index: var(--r-ui-z-dropdown);`
  - Subtle micro-elevation (`box-shadow: var(--r-ui-shadow-md); border: 1px solid var(--r-ui-color-border-standard);`)
  - Frosted glass backdrop (`backdrop-filter: blur(12px); background-color: var(--r-ui-color-surface-overlay);`)
  - Search filter input for menus containing more than 6 items.
  - Keyboard navigation (`ArrowDown`, `ArrowUp`, `Enter`, `Escape`).

---

## 23. HORIZONTAL ICON & TAB SCROLL RAILS (Zero-Break Overflow Architecture)

When toolbars, category filters, navigation tags, or icon feeds exceed the available screen width, **NEVER wrap them onto multiple lines** (which ruins single-screen vertical containment). Instead, deploy a **Horizontal Scroll Rail with Fade-Masks**:

```text
+---------------------------------------------------------------------------------------------------+
|                        HORIZONTAL FADE-MASKED SCROLL RAIL                                         |
+---------------------------------------------------------------------------------------------------+
|  [<]  ░░░ [⚡ All] [📊 Metrics] [🔒 Security] [🚀 Deploys] [👥 Users] [⚙️ Config] ░░░  [>]        |
|  Left Fade-Mask                                                      Right Fade-Mask              |
|  (Transparent -> Solid)                                              (Solid -> Transparent)       |
+---------------------------------------------------------------------------------------------------+
```

### 23.1. Fade-Masked Scroll Rail CSS Implementation
```css
.r-ui-scroll-rail-container {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  overflow: hidden;
}

.r-ui-scroll-rail {
  display: flex;
  align-items: center;
  gap: var(--r-ui-space-2);
  overflow-x: auto;
  scroll-behavior: smooth;
  scroll-snap-type: x mandatory;
  scrollbar-width: none; /* Hide default scrollbar */
  -ms-overflow-style: none;
  padding: 4px 2px;
  /* CSS Mask creates smooth gradient fade at left and right edges */
  mask-image: linear-gradient(
    to right,
    transparent 0px,
    black 24px,
    black calc(100% - 24px),
    transparent 100%
  );
  -webkit-mask-image: linear-gradient(
    to right,
    transparent 0px,
    black 24px,
    black calc(100% - 24px),
    transparent 100%
  );
}

.r-ui-scroll-rail::-webkit-scrollbar {
  display: none;
}

.r-ui-scroll-rail-item {
  flex-shrink: 0;
  scroll-snap-align: start;
}

/* Navigational Arrow Controls for Precision Pointers */
.r-ui-scroll-rail-btn {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 24px;
  height: 24px;
  border-radius: var(--r-ui-radius-full);
  background: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  color: var(--r-ui-color-text-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 2;
  box-shadow: var(--r-ui-shadow-xs);
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-scroll-rail-btn--prev { left: 0; }
.r-ui-scroll-rail-btn--next { right: 0; }
```

---

## 24. UNIVERSAL MULTI-DEVICE INSTANT RESPONSIVENESS MATRIX

Every single-screen interface crafted with `r-ui` responds instantly across all device viewports:

| Device Viewport | Dimensions | Layout Structure & Adaptations |
| :--- | :--- | :--- |
| **Desktop Ultra-Wide & 4K** | $\ge 1440\text{px}$ | **3-Pane Cockpit**: Expanded Sidebar (240px), Main Workspace (Bento 3-col Grid / Data Table), and Persistent Right Inspector Drawer (320px). Zero vertical page scroll. |
| **Laptop / Compact PC** | $1024\text{px} - 1439\text{px}$ | **2-Pane Adaptive**: Sidebar automatically collapses into Mini-Rail (60px) with hover tooltips; Right Inspector slides over as an overlay drawer when requested; Density Dial set to 7-8. |
| **Tablet / iPad** | $768\text{px} - 1023\text{px}$ | **Drawer Navigation**: Sidebar hidden behind hamburger trigger; 2-column bento grid; touch targets scaled to min 44×44px; horizontal icon rails enabled for filters. |
| **Mobile Smartphone** | $360\text{px} - 767\text{px}$ | **Bottom-Dock Cockpit**: Top compact bar (title + avatar); 1-column vertically bounded cards; bottom navigation dock (56px) with micro icons; slide-up bottom sheets for filters/actions; `safe-area-inset-bottom` applied. |
| **Foldables** | Unfolded ($8:7$ / $4:3$) | **Dual-Pane Book Mode**: Navigation + master list on left screen half, detail inspector on right screen half. |

---

## 25. ACTIONABLE NOTIFICATION ARCHITECTURE: TACTILE TOASTS & ABOVE-FORM ALERTS

The toast and alert surfaces share one actionable notification standard:

### 1. Actionable Toast Notifications with Tactile Copy Button
Every toast notification (`.r-ui-toast`) is actionable by design:
- **One-Click Copy (`.r-ui-toast__copy-btn`)**: Embedded tactile micro-button allowing users to instantly copy notification messages, error traces, or transaction IDs to clipboard without manually highlighting text.
- **Physical Spring Feedback**: Smooth state transition from copy icon to checkmark icon using `--r-ui-ease-spring-snappy: cubic-bezier(0.16, 1, 0.3, 1)`, tactile scale press (`transform: scale(0.94)`), and temporary 2000ms `.is-copied` tint.
- **Accessible ARIA Regions**: Rendered in a fixed container (`.r-ui-toast-container`) with `role="status"` (or `role="alert"` for errors) and `aria-live="polite"`.

### 2. Above-Form Contextual Alert Anchoring (`.r-ui-alert--above-form`)
When an in-page notification relates to form submission, input validation, or prerequisite settings:
- **Direct Form-Top Anchor**: Positioned immediately above the form container or input grid (`margin-bottom: var(--r-ui-space-4); width: 100%;`). This anchors cognitive attention before the user begins filling in form fields, preventing overlooked instructions or submission failures.
- **Integrated Tactile Copy**: Equips in-page alerts with an optional inline copy button (`.r-ui-alert__copy-btn`) so users can copy API error payloads, stack traces, or reference IDs with one click.
- **Strict Anti-Slop Law 11 Compliance**: 100% crisp 1px perimeter border (`border: 1px solid var(--r-ui-color-border-standard)`), soft tinted intent surface (`background: rgba(var(--intent-rgb), 0.08)`), and zero thick asymmetric left borders (`border-l-4`).

---

## 26. PAGE SPLIT, MENU ENTRY & BACK NAVIGATION DOCTRINE (List Page vs Form Page)

`r-ui` treats every data lifecycle as three separate surfaces, never one: a navigation entry, a list page, and a form page joined by explicit navigation. Law 13 makes the split non-negotiable; this section fixes the shape so any agent builds the same flow.

```text
Menu entry (/users)
    |
    v
List page (/users)  --- "New user" / row "Edit" --->      Form page
    ^                                                     (/users/new, /users/:id/edit)
    |                                                     |
    +-------- Back control, list state preserved ---------+
```

### Route Contract

| Surface | Route | Owns | Never Owns |
| :--- | :--- | :--- | :--- |
| Menu entry | `/users` | Menu label, icon, active state, permission gate | Form fields |
| List page | `/users` | Search, facets, sort, pagination, bulk actions, row actions | Create or edit form |
| Create page | `/users/new` | Blank form, validation, save bar | Collection table |
| Edit page | `/users/:id/edit` | Prefilled form, validation, save bar, delete action | Collection table |
| Detail page | `/users/:id` | Read-only metadata, related records | Editable fields |

### List Page Anatomy
1. **Page header**: Title, record count, and one primary action (`New user`) that navigates to the create route.
2. **Control row**: Search field, facet popovers, active filter chips, column or density options.
3. **Collection**: Data grid or card list with sortable headers, per-row actions (Edit, Delete), and selection for bulk actions.
4. **Footer**: Pagination, page size selector, selected count with the floating bulk action bar.
5. **Four states**: Empty (state the cause and offer the create action), loading skeleton, error with retry, populated.
6. **No form field renders inside the grid**, at any breakpoint.

### Form Page Anatomy
1. **Header**: Labelled back control, surface title (`New user` / `Edit user`), optional status badge.
2. **Body**: `FieldGroup` envelope for every control, `form-grid` layout, and the above-form alert when the last submit failed.
3. **Action bar**: Sticky, `Save` primary and `Cancel` secondary at identical optical height. Cancel performs exactly the same navigation as the back control.
4. **On success**: Navigate to the list route, show a success toast, and surface the affected row.
5. **On validation failure**: Keep the page mounted, focus the first invalid control, and preserve every entered value.

### Back Control Rules
1. **Named destination**: `Back to user list` (or `Kembali ke daftar pengguna`), not a bare chevron.
2. **Real navigation**: An anchor or a router navigation. A button that only calls `history.back()` is banned as the sole path.
3. **State preserved**: Return restores query, filters, sort, pagination, and scroll position.
4. **Deep links open directly**: The create and edit routes survive a refresh and a direct paste, with the permission checked on load.
5. **No history traps**: Never push dummy entries or intercept `popstate` to keep a form open.
6. **Dirty form guard**: Both the back control and the browser back ask before discarding unsaved changes.

### Read-Only Exceptions
- **Master-detail inspectors**: A read-only inspector pane beside the list is allowed for quick inspection. Any write action taken from the pane navigates to the edit page.
- **Inline scalar toggles**: A status switch that saves immediately is allowed only for a single boolean or enum field, with an undo toast. It never opens a multi-field editor.
- **Overlays**: Destructive confirmation dialogs, pickers, command palette, and short multi-field popovers. A create or edit form is never an overlay.

### Mobile & Keyboard
- The form page is a full page at every breakpoint. On mobile it owns the viewport: back control in the top bar, action bar above `safe-area-inset-bottom`, never a bottom-sheet form.
- `Esc` closes an open popover first and never discards the form on its own.
- Focus moves to the surface heading after navigation so assistive technology announces the new page.

---

## 27. VERSIONING & RELEASE DISCIPLINE

The skill ships as one versioned package. `SKILL.md` frontmatter `version` is canonical; the README badge, the newest CHANGELOG heading, and every file header mirror it.

### Semantic Versioning Rules
- **MAJOR**: a breaking change. Removing or renaming a design token, CSS class, component prop, theme or accent attribute value, or frontmatter key. Existing consumers must edit code.
- **MINOR**: additive only. A new component, canvas theme, accent, spec section, doctrine rule, or generator feature. Existing markup keeps working.
- **PATCH**: a fix that changes no contract. Contrast adjustment, copy correction, broken example, generator bug, dependency-free behaviour fix.

### Release Checklist
1. Land every change under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) while working. Group under Added, Changed, Deprecated, Removed, Fixed, Security.
2. Move that block to `## [x.y.z] - YYYY-MM-DD` when cutting the release.
3. Bump the mirrors: `bun scripts/version.mjs --set x.y.z`, then `bun scripts/version.mjs` must print a consistent version across frontmatter, badge, CHANGELOG, and every file header.
4. Run the gates: `bun scripts/gen-themes.mjs` must report `failures: 0` over all 144 pairings, `bun scripts/check-types.mjs` must pass strict TypeScript for every reference implementation, `node scripts/dom-audit.mjs` must pass the showcase DOM runtime audit (DataTable, comboboxes, TreeView, tabs, drawer, form/toast, dropzone, TV grid), `node scripts/visual-audit.mjs` must pass the real-browser visual audit (no horizontal overflow at 320/390/768/1024/1440 across sampled canvas/accent combinations, no overflow at mobile width for all 12 canvas themes, and computed token contrast ≥4.5/≥7 per canvas), `node scripts/react-audit.mjs` must pass the real-React runtime audit (Select/SearchableSelect/DatePicker/CommandPalette/DataTable/MultiSelect/Combobox/TimePicker/TreeView/Tabs/Modal/CheckboxGroup/SwitchField/SliderField/DualRangeSlider/TagInput/NumberStepper/OtpInput/ColorSwatchPicker/Dropzone/Accordion/SegmentedControl/RadioCardGroup/Drawer/DropdownMenu/RUiThemeSwitcher/DateRangePicker/MonthPicker/CurrencyInput/TextField/PasswordField/InputWithSelect/KeyValueListInput/ToggleGroup/CheckboxCardGroup/DestructiveConfirmDialog/Stepper/FadeRail/ToastProvider/Alert/Breadcrumb/JsonViewer/Pagination/Tooltip/DateTimePicker flows, AreaChart/BarChart/DonutChart/Gauge/Sparkline accessible data labels, and Card/Badge/Avatar/AvatarGroup/Timeline/StatCard/Skeleton semantics, plus axe wcag2a/aa structural rules with zero violations (contrast/target-size are gated by tokens + Lighthouse instead) against the actual reference components), and `node scripts/lighthouse-audit.mjs` must score 100/100/100 (accessibility/best-practices/SEO) plus a performance median-of-3 ≥80 with zero CLS on the showcase served over local HTTP.
5. Never publish a version bump without its changelog entry, and never leave a stale version in a file header. A mismatch is a defect, not a cosmetic issue.

### What Mirrors the Version
- `SKILL.md` frontmatter `version`.
- `README.md` version badge and repository tree comments.
- `package.json` `version` field (npm-style consumption via the exports map: `r-ui`, `r-ui/icons`, `r-ui/theme-switcher`, `r-ui/types`, `r-ui/*.css`).
- File headers across `references/`: components, icons, tokens, themes, specs, doctrines, showcase.
- `CHANGELOG.md` newest released heading.

The checker ignores URLs and the CHANGELOG history, so external spec links and past entries never trip it.

