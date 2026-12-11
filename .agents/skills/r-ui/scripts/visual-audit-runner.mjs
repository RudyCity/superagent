// Real-browser visual audit for references/examples/r-ui-showcase.html.
// Copied into a temp fixture by scripts/visual-audit.mjs and executed
// with Node + puppeteer-core against a locally installed Chrome/Edge.
// Usage: node visual-audit-runner.mjs <showcase.html> <shots-dir> [browser-exe]
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const showcasePath = process.argv[2];
const shotsDir = process.argv[3];
const browserExe = process.argv[4];
if (!showcasePath || !shotsDir) {
  console.error('usage: node visual-audit-runner.mjs <showcase.html> <shots-dir> [browser-exe]');
  process.exit(2);
}
fs.mkdirSync(shotsDir, { recursive: true });

const candidates = [
  browserExe,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
if (!executablePath) {
  console.error('no Chrome/Edge executable found (set CHROME_PATH)');
  process.exit(2);
}

const VIEWPORTS = [
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'laptop-1024', width: 1024, height: 768 },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'mobile-390', width: 390, height: 844 },
  { name: 'small-320', width: 320, height: 700 },
];
const THEME_COMBOS = [
  { name: 'clean-light-emerald', theme: 'clean-light', accent: 'emerald' },
  { name: 'warm-sepia-copper', theme: 'warm-sepia', accent: 'copper' },
  { name: 'slate-obsidian-violet', theme: 'slate-obsidian', accent: 'violet' },
  { name: 'high-contrast-light-cyan', theme: 'high-contrast-light', accent: 'cyan' },
  { name: 'glass-frosted-plum', theme: 'glass-frosted', accent: 'plum' },
];

const browser = await puppeteer.launch({
  executablePath,
  headless: 'new',
  defaultViewport: { width: 1440, height: 900 },
  args: ['--force-device-scale-factor=1'],
});
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (err) => pageErrors.push(err.message));
await page.goto(`file://${showcasePath.replace(/\\/g, '/')}`, { waitUntil: 'load', timeout: 30000 });
await new Promise((r) => setTimeout(r, 500));

let fails = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails += 1;
};

async function setTheme(theme, accent) {
  await page.evaluate(
    (t, a) => {
      document.documentElement.setAttribute('data-r-ui-theme', t);
      document.documentElement.setAttribute('data-r-ui-accent', a);
    },
    theme,
    accent,
  );
  await new Promise((r) => setTimeout(r, 400));
}

async function measureOverflow() {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const offenders = [];
    const isContained = (el) => {
      let node = el;
      for (let depth = 0; node && depth < 8; depth += 1) {
        const overflowX = getComputedStyle(node).overflowX;
        if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'hidden') return true;
        node = node.parentElement;
      }
      return false;
    };
    for (const el of document.querySelectorAll('body *')) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const drawer = el.closest?.('.r-ui-drawer');
      if (drawer && !drawer.classList.contains('is-open')) continue;
      if (rect.right > vw + 1 || rect.left < -1) {
        if (isContained(el)) continue;
        const cls = typeof el.className === 'string' ? el.className : 'svg-element';
        offenders.push({
          tag: el.tagName,
          cls: cls.slice(0, 70),
          text: (el.textContent || '').trim().slice(0, 40),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          width: Math.round(rect.width),
        });
        if (offenders.length >= 8) break;
      }
    }
    return {
      vw,
      docScrollW: document.documentElement.scrollWidth,
      hOverflow: document.documentElement.scrollWidth > vw + 1,
      offenders,
    };
  });
}

async function auditCombo(label, viewport, theme, accent, screenshotName) {
  await page.setViewport({ width: viewport.width, height: viewport.height });
  await setTheme(theme, accent);
  const metrics = await measureOverflow();
  const top = metrics.offenders[0];
  check(
    `${label}: no horizontal page overflow`,
    !metrics.hOverflow && metrics.offenders.length === 0,
    `vw=${metrics.vw} scrollW=${metrics.docScrollW}` +
      (top ? ` worst=${top.tag}.${top.cls} [${top.left}..${top.right}] "${top.text}"` : ''),
  );
  if (screenshotName) {
    await page.screenshot({ path: path.join(shotsDir, screenshotName) });
    console.log(`  screenshot -> ${screenshotName}`);
  }
  return metrics;
}

await setTheme('dark-nebula', 'cyan');
for (const vp of VIEWPORTS) {
  await auditCombo(`default theme @ ${vp.name}`, vp, 'dark-nebula', 'cyan', `default-${vp.name}.png`);
}
for (const combo of THEME_COMBOS) {
  await auditCombo(`${combo.name} @ desktop-1440`, VIEWPORTS[0], combo.theme, combo.accent, `${combo.name}-desktop.png`);
  await auditCombo(`${combo.name} @ mobile-390`, VIEWPORTS[3], combo.theme, combo.accent, `${combo.name}-mobile.png`);
}

// All 12 canvas themes at mobile width: overflow + computed-token contrast.
// Contrast is measured from the actual cascaded custom properties in
// Chrome (not the generator's source data), across the four surfaces
// text can sit on; the generator gate covers all 144 accent pairings.
const ALL_THEMES = [
  'dark-nebula', 'clean-light', 'slate-obsidian', 'warm-sepia', 'high-contrast', 'glass-frosted',
  'midnight-navy', 'forest-moss', 'porcelain', 'sand-dune', 'carbon-mono', 'high-contrast-light',
];
async function measureTokenContrast() {
  return page.evaluate(() => {
    const parse = (value) => {
      const m = value.trim().match(/rgba?\(([^)]+)\)/);
      if (m) return m[1].split(',').slice(0, 3).map((n) => Number(n));
      const hex = value.trim().match(/^#([0-9a-f]{6})$/i);
      return hex ? [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) : null;
    };
    const lum = (rgb) => {
      const [r, g, b] = rgb.map((v) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    const root = document.documentElement;
    const varRgb = (name) => parse(getComputedStyle(root).getPropertyValue(name));
    const surfaces = ['--r-ui-color-canvas', '--r-ui-color-surface', '--r-ui-color-surface-elevated', '--r-ui-color-surface-overlay'];
    const texts = {
      'text-primary': '--r-ui-color-text-primary',
      'text-secondary': '--r-ui-color-text-secondary',
      'text-tertiary': '--r-ui-color-text-tertiary',
      'text-muted': '--r-ui-color-text-muted',
      'accent-primary': '--r-ui-color-accent-primary',
    };
    const mins = {};
    for (const [label, name] of Object.entries(texts)) {
      const fg = varRgb(name);
      mins[label] = fg ? Math.min(...surfaces.map((s) => ratio(fg, varRgb(s)))) : 0;
    }
    return mins;
  });
}
for (const theme of ALL_THEMES) {
  await auditCombo(`${theme} @ mobile-390`, VIEWPORTS[3], theme, 'cyan', null);
  const mins = await measureTokenContrast();
  const contrastOk =
    mins['text-primary'] >= 7 &&
    mins['text-secondary'] >= 4.5 &&
    mins['text-tertiary'] >= 4.5 &&
    mins['text-muted'] >= 4.5 &&
    mins['accent-primary'] >= 4.5;
  check(
    `${theme}: computed token contrast (primary>=7, secondary/tertiary/muted/accent>=4.5)`,
    contrastOk,
    Object.entries(mins).map(([k, v]) => `${k}=${v.toFixed(2)}`).join('  '),
  );
}

// Element screenshots: charts grid (desktop) and DataTable (mobile)
await page.setViewport({ width: 1440, height: 900 });
await setTheme('dark-nebula', 'cyan');
const chartGrid = await page.$('.r-ui-chart-grid');
if (chartGrid) {
  await chartGrid.screenshot({ path: path.join(shotsDir, 'charts-desktop.png') });
  console.log('  screenshot -> charts-desktop.png');
}
await page.setViewport({ width: 390, height: 844 });
await setTheme('clean-light', 'emerald');
const tableWrap = await page.$('.r-ui-table-container');
if (tableWrap) {
  await tableWrap.screenshot({ path: path.join(shotsDir, 'datatable-mobile-light.png') });
  console.log('  screenshot -> datatable-mobile-light.png');
}

check('no page JS errors during visual audit', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
console.log(`\nVisual audit failures: ${fails}`);
await browser.close();
process.exit(fails ? 1 : 0);
