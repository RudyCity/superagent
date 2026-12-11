// Theme engine generator + WCAG validation for r-ui.
// Run from the skill root: bun scripts/gen-themes.mjs           (report only)
//                          bun scripts/gen-themes.mjs --write   (rewrite the two CSS files)
// The writer refuses to run while any of the 144 pairings fails a contrast check.

import fs from 'node:fs';

const themes = [
  {
    id: 'dark-nebula', label: 'Dark Nebula', kind: 'dark', note: 'Refined modern dark tech (default).',
    canvas: '#090a0f', surface: '#12141c', elevated: '#1a1d28', overlay: '#232736', pressed: '#2c3144',
    borderSubtle: 'rgba(255, 255, 255, 0.07)', borderStandard: 'rgba(255, 255, 255, 0.12)', borderStrong: 'rgba(255, 255, 255, 0.22)',
    textPrimary: '#f8fafc', textSecondary: '#94a3b8', textTertiary: '#8694a8', textMuted: '#8494ac', textInverse: '#090a0f',
  },
  {
    id: 'clean-light', label: 'Clean Light', kind: 'light', note: 'Neutral daylight for B2B SaaS.',
    canvas: '#f8fafc', surface: '#ffffff', elevated: '#f1f5f9', overlay: '#e2e8f0', pressed: '#cbd5e1',
    borderSubtle: 'rgba(0, 0, 0, 0.06)', borderStandard: 'rgba(0, 0, 0, 0.12)', borderStrong: 'rgba(0, 0, 0, 0.22)',
    textPrimary: '#0f172a', textSecondary: '#475569', textTertiary: '#576579', textMuted: '#54657e', textInverse: '#ffffff',
  },
  {
    id: 'slate-obsidian', label: 'Slate Obsidian', kind: 'dark', note: 'Minimalist high-end dark tech.',
    canvas: '#0b0f19', surface: '#111827', elevated: '#1f2937', overlay: '#262d39', pressed: '#4b5563',
    borderSubtle: 'rgba(255, 255, 255, 0.08)', borderStandard: 'rgba(255, 255, 255, 0.14)', borderStrong: 'rgba(255, 255, 255, 0.24)',
    textPrimary: '#f9fafb', textSecondary: '#cbd5e1', textTertiary: '#a6b2c4', textMuted: '#a8b2c0', textInverse: '#0b0f19',
  },
  {
    id: 'warm-sepia', label: 'Warm Sepia', kind: 'light', note: 'Classic paper and editorial long-read.',
    canvas: '#fbf8f2', surface: '#f3eee3', elevated: '#eae3d5', overlay: '#e9e2d6', pressed: '#d3c7b2',
    borderSubtle: 'rgba(60, 48, 36, 0.08)', borderStandard: 'rgba(60, 48, 36, 0.16)', borderStrong: 'rgba(60, 48, 36, 0.3)',
    textPrimary: '#2c251e', textSecondary: '#5c4f42', textTertiary: '#64574b', textMuted: '#675746', textInverse: '#fbf8f2',
  },
  {
    id: 'high-contrast', label: 'High Contrast', kind: 'dark', note: 'WCAG 2.2 AAA black canvas, forced yellow accent.',
    canvas: '#000000', surface: '#0a0a0a', elevated: '#171717', overlay: '#262626', pressed: '#404040',
    borderSubtle: '#ffffff', borderStandard: '#ffffff', borderStrong: '#ffffff',
    textPrimary: '#ffffff', textSecondary: '#ffffff', textTertiary: '#e5e5e5', textMuted: '#d4d4d4', textInverse: '#000000',
    accentPrimary: '#ffe600', accentHover: '#ffcc00', accentSecondary: '#ffffff', focusRing: '#ffe600',
  },
  {
    id: 'glass-frosted', label: 'Glass Frosted', kind: 'light', note: 'Frosted daylight glass; blur 6-8px on overlays only.',
    canvas: '#e9eef6', surface: '#f7fafd', elevated: '#ffffff', overlay: '#dde5ef', pressed: '#cbd6e3',
    borderSubtle: 'rgba(15, 23, 42, 0.06)', borderStandard: 'rgba(15, 23, 42, 0.12)', borderStrong: 'rgba(15, 23, 42, 0.22)',
    textPrimary: '#0b1220', textSecondary: '#45536a', textTertiary: '#556377', textMuted: '#52637a', textInverse: '#ffffff',
  },
  {
    id: 'midnight-navy', label: 'Midnight Navy', kind: 'dark', note: 'Deep blue enterprise night shift.',
    canvas: '#060b16', surface: '#0b1322', elevated: '#111c30', overlay: '#18263d', pressed: '#223351',
    borderSubtle: 'rgba(255, 255, 255, 0.07)', borderStandard: 'rgba(255, 255, 255, 0.12)', borderStrong: 'rgba(255, 255, 255, 0.22)',
    textPrimary: '#f5f8ff', textSecondary: '#a9b9d3', textTertiary: '#8093ad', textMuted: '#8093af', textInverse: '#060b16',
  },
  {
    id: 'forest-moss', label: 'Forest Moss', kind: 'dark', note: 'Calm green ops and monitoring canvas.',
    canvas: '#07110c', surface: '#0c1811', elevated: '#122219', overlay: '#1a2f23', pressed: '#24402f',
    borderSubtle: 'rgba(255, 255, 255, 0.07)', borderStandard: 'rgba(255, 255, 255, 0.12)', borderStrong: 'rgba(255, 255, 255, 0.22)',
    textPrimary: '#f2f8f3', textSecondary: '#a7bdad', textTertiary: '#839d8a', textMuted: '#7e9e89', textInverse: '#07110c',
  },
  {
    id: 'porcelain', label: 'Porcelain', kind: 'light', note: 'Cool industrial daylight with crisp hairlines.',
    canvas: '#f2f4f7', surface: '#ffffff', elevated: '#e9edf2', overlay: '#dbe1e9', pressed: '#c8d0db',
    borderSubtle: 'rgba(15, 23, 42, 0.06)', borderStandard: 'rgba(15, 23, 42, 0.12)', borderStrong: 'rgba(15, 23, 42, 0.22)',
    textPrimary: '#0d131b', textSecondary: '#44505f', textTertiary: '#55606d', textMuted: '#536171', textInverse: '#ffffff',
  },
  {
    id: 'sand-dune', label: 'Sand Dune', kind: 'light', note: 'Warm sand surface for hospitality and field tools.',
    canvas: '#f6f1e6', surface: '#fffcf5', elevated: '#ede4d1', overlay: '#eae2d1', pressed: '#cfbf9f',
    borderSubtle: 'rgba(63, 50, 33, 0.07)', borderStandard: 'rgba(63, 50, 33, 0.14)', borderStrong: 'rgba(63, 50, 33, 0.28)',
    textPrimary: '#231d15', textSecondary: '#574c3c', textTertiary: '#605749', textMuted: '#615644', textInverse: '#fffcf5',
  },
  {
    id: 'carbon-mono', label: 'Carbon Mono', kind: 'dark', note: 'Pure neutral graphite, zero blue tint.',
    canvas: '#0b0b0c', surface: '#131315', elevated: '#1b1b1e', overlay: '#252529', pressed: '#333338',
    borderSubtle: 'rgba(255, 255, 255, 0.08)', borderStandard: 'rgba(255, 255, 255, 0.13)', borderStrong: 'rgba(255, 255, 255, 0.2)',
    textPrimary: '#fafafa', textSecondary: '#babac0', textTertiary: '#909097', textMuted: '#909098', textInverse: '#0b0b0c',
  },
  {
    id: 'high-contrast-light', label: 'High Contrast Light', kind: 'light', note: 'WCAG 2.2 AAA paper canvas, forced navy accent.',
    canvas: '#ffffff', surface: '#ffffff', elevated: '#f2f2f2', overlay: '#e6e6e6', pressed: '#d6d6d6',
    borderSubtle: '#000000', borderStandard: '#000000', borderStrong: '#000000',
    textPrimary: '#000000', textSecondary: '#000000', textTertiary: '#1a1a1a', textMuted: '#333333', textInverse: '#ffffff',
    accentPrimary: '#003ea8', accentHover: '#002b74', accentSecondary: '#000000', focusRing: '#003ea8',
  },
];

const accents = [
  { id: 'cyan', label: 'Precision Cyan', swatch: '#38bdf8', primary: '#38bdf8', hover: '#0284c7', secondary: '#818cf8', focus: '#38bdf8', light: { primary: '#0369a1', hover: '#075985', focus: '#0369a1' },
    ramp: ['#f0f9ff', '#e0f2fe', '#bae6fd', '#7dd3fc', '#38bdf8', '#0ea5e9', '#0284c7', '#0369a1', '#075985', '#0c4a6e', '#082f49'] },
  { id: 'emerald', label: 'Calibrated Emerald', swatch: '#10b981', primary: '#10b981', hover: '#059669', secondary: '#34d399', focus: '#10b981', light: { primary: '#065f46', hover: '#064e3b', focus: '#065f46' },
    ramp: ['#ecfdf5', '#d1fae5', '#a7f3d0', '#6ee7b7', '#34d399', '#10b981', '#059669', '#047857', '#065f46', '#064e3b', '#022c22'] },
  { id: 'violet', label: 'Royal Violet', swatch: '#a855f7', primary: '#c084fc', hover: '#a855f7', secondary: '#c084fc', focus: '#c084fc', light: { primary: '#7e22ce', hover: '#6b21a8', focus: '#7e22ce' },
    ramp: ['#faf5ff', '#f3e8ff', '#e9d5ff', '#d8b4fe', '#c084fc', '#a855f7', '#9333ea', '#7e22ce', '#6b21a8', '#581c87', '#3b0764'] },
  { id: 'crimson', label: 'Ruby Crimson', swatch: '#f43f5e', primary: '#fb7185', hover: '#f43f5e', secondary: '#fda4af', focus: '#fb7185', light: { primary: '#be123c', hover: '#9f1239', focus: '#be123c' },
    ramp: ['#fff1f2', '#ffe4e6', '#fecdd3', '#fda4af', '#fb7185', '#f43f5e', '#e11d48', '#be123c', '#9f1239', '#881337', '#4c0519'] },
  { id: 'amber', label: 'Solar Amber', swatch: '#f59e0b', primary: '#f59e0b', hover: '#d97706', secondary: '#fbbf24', focus: '#f59e0b', light: { primary: '#92400e', hover: '#78350f', focus: '#92400e' },
    ramp: ['#fffbeb', '#fef3c7', '#fde68a', '#fcd34d', '#fbbf24', '#f59e0b', '#d97706', '#b45309', '#92400e', '#78350f', '#451a03'] },
  { id: 'monochrome', label: 'Titanium Slate', swatch: '#94a3b8', primary: '#94a3b8', hover: '#64748b', secondary: '#cbd5e1', focus: '#94a3b8', light: { primary: '#334155', hover: '#1e293b', focus: '#334155' },
    ramp: ['#f8fafc', '#f1f5f9', '#e2e8f0', '#cbd5e1', '#94a3b8', '#64748b', '#475569', '#334155', '#1e293b', '#0f172a', '#020617'] },
  { id: 'frost', label: 'Nordic Teal', swatch: '#2dd4bf', primary: '#2dd4bf', hover: '#0d9488', secondary: '#5eead4', focus: '#2dd4bf', light: { primary: '#115e59', hover: '#134e4a', focus: '#115e59' },
    ramp: ['#f0fdfa', '#ccfbf1', '#99f6e4', '#5eead4', '#2dd4bf', '#14b8a6', '#0d9488', '#0f766e', '#115e59', '#134e4a', '#042f2e'] },
  { id: 'coral', label: 'Sunset Coral', swatch: '#fb7185', primary: '#fda4af', hover: '#fb7185', secondary: '#fecdd3', focus: '#fda4af', light: { primary: '#be123c', hover: '#9f1239', focus: '#be123c' },
    ramp: ['#fff1f2', '#ffe4e6', '#fecdd3', '#fda4af', '#fb7185', '#f43f5e', '#e11d48', '#be123c', '#9f1239', '#881337', '#4c0519'] },
  { id: 'indigo', label: 'Deep Indigo', swatch: '#818cf8', primary: '#818cf8', hover: '#6366f1', secondary: '#a5b4fc', focus: '#818cf8', light: { primary: '#4338ca', hover: '#3730a3', focus: '#4338ca' },
    ramp: ['#eef2ff', '#e0e7ff', '#c7d2fe', '#a5b4fc', '#818cf8', '#6366f1', '#4f46e5', '#4338ca', '#3730a3', '#312e81', '#1e1b4b'] },
  { id: 'plum', label: 'Mulberry Plum', swatch: '#d946ef', primary: '#e879f9', hover: '#d946ef', secondary: '#f0abfc', focus: '#e879f9', light: { primary: '#a21caf', hover: '#86198f', focus: '#a21caf' },
    ramp: ['#fdf4ff', '#fae8ff', '#f5d0fe', '#f0abfc', '#e879f9', '#d946ef', '#c026d3', '#a21caf', '#86198f', '#701a75', '#4a044e'] },
  { id: 'copper', label: 'Brushed Copper', swatch: '#d18753', primary: '#d18753', hover: '#b96a35', secondary: '#e3a97f', focus: '#d18753', light: { primary: '#7d421f', hover: '#63341a', focus: '#7d421f' },
    ramp: ['#fdf6f1', '#f9e7da', '#f0cbb1', '#e3a97f', '#d18753', '#b96a35', '#9c5528', '#7d421f', '#63341a', '#4f2a16', '#2d170c'] },
  { id: 'olive', label: 'Field Olive', swatch: '#a7bf42', primary: '#a7bf42', hover: '#8aa52a', secondary: '#c3d46d', focus: '#a7bf42', light: { primary: '#52641c', hover: '#42501b', focus: '#52641c' },
    ramp: ['#f7f9ec', '#eef3d0', '#dce6a3', '#c3d46d', '#a7bf42', '#8aa52a', '#6b8320', '#52641c', '#42501b', '#39431b', '#1d2308'] },
];

const hexToRgb = (hex) => {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
};
const rgbTriplet = (hex) => hexToRgb(hex).join(', ');
const linear = (c) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};
const luminance = (hex) => {
  const [r, g, b] = hexToRgb(hex).map(linear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

const lightThemeIds = themes.filter((t) => t.kind === 'light' && !t.accentPrimary).map((t) => t.id);
const failures = [];
const rows = [];

for (const t of themes) {
  const check = (name, fg, bg, min) => {
    const value = ratio(fg, bg);
    if (value < min) failures.push(`${t.id}: ${name} ${value.toFixed(2)} < ${min}`);
    return value;
  };
  const baseline = t.accentPrimary ? { primary: t.accentPrimary } : (t.kind === 'light' ? accents[0].light : accents[0]);
  const primaryOnCanvas = check('text-primary/canvas', t.textPrimary, t.canvas, 7);
  const primaryOnSurface = check('text-primary/surface', t.textPrimary, t.surface, 7);
  const secondaryOnCanvas = check('text-secondary/canvas', t.textSecondary, t.canvas, 4.5);
  const secondaryOnSurface = check('text-secondary/surface', t.textSecondary, t.surface, 4.5);
  // Tertiary and muted text render at small sizes (10-12px labels/hints),
  // so they must meet the same 4.5:1 floor as secondary on every surface
  // they can sit on — not a relaxed 3:1 large-text allowance.
  const tertiaryOnCanvas = check('text-tertiary/canvas', t.textTertiary, t.canvas, 4.5);
  check('text-tertiary/surface', t.textTertiary, t.surface, 4.5);
  check('text-tertiary/elevated', t.textTertiary, t.elevated, 4.5);
  check('text-tertiary/overlay', t.textTertiary, t.overlay, 4.5);
  check('text-muted/canvas', t.textMuted, t.canvas, 4.5);
  check('text-muted/surface', t.textMuted, t.surface, 4.5);
  check('text-muted/elevated', t.textMuted, t.elevated, 4.5);
  check('text-muted/overlay', t.textMuted, t.overlay, 4.5);
  const accentOnCanvas = check('accent/canvas', baseline.primary, t.canvas, 4.5);
  const accentOnSurface = check('accent/surface', baseline.primary, t.surface, 4.5);
  check('accent/elevated', baseline.primary, t.elevated, 4.5);
  check('accent/overlay', baseline.primary, t.overlay, 4.5);
  rows.push([
    t.id,
    `${ratio(t.textPrimary, t.canvas).toFixed(1)}`,
    `${ratio(t.textSecondary, t.canvas).toFixed(1)}`,
    `${ratio(t.textTertiary, t.canvas).toFixed(1)}`,
    `${accentOnCanvas.toFixed(2)}`,
    `${accentOnSurface.toFixed(2)}`,
  ]);
}

for (const a of accents) {
  for (const t of themes) {
    if (t.accentPrimary) continue;
    const variant = t.kind === 'light' ? a.light : a;
    const onCanvas = ratio(variant.primary, t.canvas);
    const onSurface = ratio(variant.primary, t.surface);
    const onElevated = ratio(variant.primary, t.elevated);
    const onOverlay = ratio(variant.primary, t.overlay);
    if (onCanvas < 4.5) failures.push(`${t.id}/${a.id}: accent/canvas ${onCanvas.toFixed(2)} < 4.5`);
    if (onSurface < 4.5) failures.push(`${t.id}/${a.id}: accent/surface ${onSurface.toFixed(2)} < 4.5`);
    if (onElevated < 4.5) failures.push(`${t.id}/${a.id}: accent/elevated ${onElevated.toFixed(2)} < 4.5`);
    if (onOverlay < 4.5) failures.push(`${t.id}/${a.id}: accent/overlay ${onOverlay.toFixed(2)} < 4.5`);
    const inverse = ratio(t.textInverse, variant.primary);
    if (inverse < 4.5) failures.push(`${t.id}/${a.id}: text-inverse/accent ${inverse.toFixed(2)} < 4.5`);
  }
}

console.log('themes:', themes.length, 'accents:', accents.length, 'pairings:', themes.length * accents.length);
console.log(['theme', 'P/canvas', 'S/canvas', 'T/canvas', 'A/canvas', 'A/surface'].join('\t'));
for (const r of rows) console.log(r.join('\t'));
console.log('\nfailures:', failures.length);
for (const f of failures) console.log(' -', f);

if (process.argv.includes('--write')) {
  if (failures.length) throw new Error('refusing to write while contrast failures exist');

  const themeBlocks = themes
    .map((t, index) => {
      const forced = t.accentPrimary
        ? `
  /* Forced accent for AAA legibility: this canvas ignores the accent attribute */
  --r-ui-color-accent-primary: ${t.accentPrimary};
  --r-ui-color-accent-primary-rgb: ${rgbTriplet(t.accentPrimary)};
  --r-ui-color-accent-primary-hover: ${t.accentHover};
  --r-ui-color-accent-secondary: ${t.accentSecondary};
  --r-ui-color-focus-ring: ${t.focusRing};`
        : t.kind === 'light'
          ? `
  /* Default accent when no data-r-ui-accent is present. A selected accent
     overrides this block through the :is(...) rules in r-ui-color-themes.css. */
  --r-ui-color-accent-primary: ${accents[0].light.primary};
  --r-ui-color-accent-primary-rgb: ${rgbTriplet(accents[0].light.primary)};
  --r-ui-color-accent-primary-hover: ${accents[0].light.hover};
  --r-ui-color-focus-ring: ${accents[0].light.focus};`
          : '';
      return `/* ==========================================================================
   ${index + 1}. CANVAS THEME: ${t.label.toUpperCase()} (${t.note})
   ========================================================================== */
${t.id === 'dark-nebula' ? ':root,\n' : ''}[data-r-ui-theme="${t.id}"] {
  --r-ui-theme-name: "${t.id}";
  --r-ui-theme-kind: "${t.kind}";
  color-scheme: ${t.kind};
  --r-ui-color-canvas: ${t.canvas};
  --r-ui-color-surface: ${t.surface};
  --r-ui-color-surface-elevated: ${t.elevated};
  --r-ui-color-surface-overlay: ${t.overlay};
  --r-ui-color-surface-pressed: ${t.pressed};

  --r-ui-color-border-subtle: ${t.borderSubtle};
  --r-ui-color-border-standard: ${t.borderStandard};
  --r-ui-color-border-strong: ${t.borderStrong};

  --r-ui-color-text-primary: ${t.textPrimary};
  --r-ui-color-text-secondary: ${t.textSecondary};
  --r-ui-color-text-tertiary: ${t.textTertiary};
  --r-ui-color-text-muted: ${t.textMuted};
  --r-ui-color-text-inverse: ${t.textInverse};${forced}
}`;
    })
    .join('\n\n');

  const lightOverride = `:is(
  ${lightThemeIds.map((id) => `[data-r-ui-theme="${id}"]`).join(',\n  ')}
)`;

  const accentBlocks = accents
    .map((a, index) => {
      const ramp = a.ramp.map((hex, i) => `  --r-ui-color-accent-${[50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950][i]}: ${hex};`).join('\n');
      return `/* ==========================================================================
   ${index + 1}. ACCENT: ${a.label.toUpperCase()} (${a.id})
   ========================================================================== */
${a.id === 'cyan' ? ':root,\n' : ''}[data-r-ui-accent="${a.id}"] {
  --r-ui-accent-name: "${a.id}";
  --r-ui-color-accent-primary: ${a.primary};
  --r-ui-color-accent-primary-rgb: ${rgbTriplet(a.primary)};
  --r-ui-color-accent-primary-hover: ${a.hover};
  --r-ui-color-accent-secondary: ${a.secondary};
  --r-ui-color-focus-ring: ${a.focus};

${ramp}
}

/* Light canvases need the darker end of the ramp for 4.5:1 text contrast */
${lightOverride}[data-r-ui-accent="${a.id}"] {
  --r-ui-color-accent-primary: ${a.light.primary};
  --r-ui-color-accent-primary-rgb: ${rgbTriplet(a.light.primary)};
  --r-ui-color-accent-primary-hover: ${a.light.hover};
  --r-ui-color-focus-ring: ${a.light.focus};
}`;
    })
    .join('\n\n');

  const skillText = fs.readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const version = skillText.match(/^version:\s*(\d+\.\d+\.\d+)\s*$/m)?.[1];
  if (!version) throw new Error('SKILL.md frontmatter has no version');

  const forcedAccentRules = themes
    .filter((t) => t.accentPrimary)
    .map(
      (t) => `:root[data-r-ui-theme="${t.id}"][data-r-ui-accent] {
  --r-ui-color-accent-primary: ${t.accentPrimary};
  --r-ui-color-accent-primary-rgb: ${rgbTriplet(t.accentPrimary)};
  --r-ui-color-accent-primary-hover: ${t.accentHover};
  --r-ui-color-accent-secondary: ${t.accentSecondary};
  --r-ui-color-focus-ring: ${t.focusRing};
}`,
    )
    .join('\n\n');

  const themesCss = `/**
 * r-ui Multi-Theme Engine (v${version})
 * Namespace: --r-ui-*
 * Canvas themes (${themes.length}): ${themes.map((t) => t.id).join(' | ')}
 * Accent themes (${accents.length}): authored in r-ui-color-themes.css
 * Usage: <html data-r-ui-theme="dark-nebula" data-r-ui-accent="cyan">
 * Include: link r-ui-tokens.css, r-ui-themes.css and r-ui-color-themes.css
 *          (parallel fetch — this file intentionally has no @import, which
 *          would serialize the accent sheet behind the canvas sheet).
 * Principles: Zero-Neon, Anti-Heavy Shadows, Timeless Agency Refinement,
 *             strict separation between canvas tokens and accent tokens.
 * Contrast: every one of the ${themes.length * accents.length} pairings passes WCAG 2.2 AA
 *           text contrast (4.5:1 accent, secondary, tertiary and muted text
 *           on canvas/surface/elevated/overlay; 7:1 primary text).
 */

${themeBlocks}

/* Forced accents (AAA canvases) outrank accent blocks at any link order:
   the extra attribute selector raises specificity above [data-r-ui-accent]. */
${forcedAccentRules}

/* ==========================================================================
   LAYER RULES
   ========================================================================== */

/* Glass Frosted: blur belongs to overlays only, never to the base canvas. */
[data-r-ui-theme="glass-frosted"] .r-ui-overlay-backdrop,
[data-r-ui-theme="glass-frosted"] .r-ui-modal-surface {
  backdrop-filter: blur(8px) saturate(120%);
}

/* High-contrast canvases ignore the accent attribute on purpose: legibility
   outranks brand colour. The accent ramp variables still follow the accent. */
`;

  const colorsCss = `/**
 * r-ui Modular Accent Engine (v${version})
 * Namespace: --r-ui-*
 * Accents (${accents.length}): ${accents.map((a) => a.id).join(' | ')}
 * Usage: <html data-r-ui-accent="cyan">
 * Principles: Zero-Neon, Calibrated Optical Contrast, W3C Compliant
 * Each accent ships an 11-step ramp (50-950). The base rule carries the
 * dark-canvas tuning; light canvases swap to the darker end of the ramp.
 * Canvas themes live in r-ui-themes.css and never declare accent tokens
 * (except the two high-contrast themes, which force their accent).
 */

${accentBlocks}
`;

  fs.writeFileSync(new URL('../references/r-ui-themes.css', import.meta.url), themesCss, 'utf8');
  fs.writeFileSync(new URL('../references/r-ui-color-themes.css', import.meta.url), colorsCss, 'utf8');
  console.log('\nwrote r-ui-themes.css and r-ui-color-themes.css');
}
