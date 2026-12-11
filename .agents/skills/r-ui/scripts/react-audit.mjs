#!/usr/bin/env bun
/**
 * r-ui real-React runtime audit for the reference implementations.
 *
 *   node scripts/react-audit.mjs
 *
 * Bundles scripts/react-audit-app.tsx (which mounts the real components
 * from references/r-ui-compound-components.tsx) with Bun into a temp
 * fixture, installs react/react-dom/puppeteer-core there once (cached
 * between runs), and drives the keyboard flows in Chrome via
 * scripts/react-audit-runner.mjs: Select, SearchableSelect, DatePicker,
 * CommandPalette, and DataTable sorting. Exits non-zero on any failure.
 * Nothing is written into the skill tree.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(os.tmpdir(), 'r-ui-react-audit-fixture');
fs.mkdirSync(fixture, { recursive: true });

if (!fs.existsSync(path.join(fixture, 'node_modules', 'react'))) {
  const manifest = path.join(fixture, 'package.json');
  if (!fs.existsSync(manifest)) {
    fs.writeFileSync(manifest, JSON.stringify({ name: 'r-ui-react-audit-fixture', private: true, type: 'module' }, null, 2), 'utf8');
  }
  console.log(`installing fixture dependencies into ${fixture} (first run only)`);
  const install = spawnSync('bun', ['add', 'react', 'react-dom', 'puppeteer-core', 'axe-core'], { cwd: fixture, stdio: 'inherit' });
  if (install.status !== 0) throw new Error('fixture dependency install failed (bun is required for the first run)');
}

// Bundle the fixture app (react + real reference components) and copy CSS.
// The app and the reference implementations are copied into the fixture
// so Bun resolves react from the fixture's node_modules (the repo tree
// itself stays dependency-free, exactly like check-types.mjs).
const fixtureSrc = path.join(fixture, 'src');
fs.mkdirSync(fixtureSrc, { recursive: true });
for (const file of ['r-ui-compound-components.tsx', 'r-ui-icons.tsx', 'r-ui-contract-types.ts', 'r-ui-theme-switcher.tsx']) {
  fs.copyFileSync(path.join(root, 'references', file), path.join(fixtureSrc, file));
}
const appSrcText = fs
  .readFileSync(path.join(root, 'scripts', 'react-audit-app.tsx'), 'utf8')
  .replace(/from '\.\.\/references\//g, "from './src/");
const appSrc = path.join(fixture, 'react-audit-app.tsx');
fs.writeFileSync(appSrc, appSrcText, 'utf8');
const bundleOut = path.join(fixture, 'bundle.js');
const bundle = spawnSync('bun', ['build', appSrc, '--target=browser', `--outfile=${bundleOut}`], { cwd: fixture, stdio: 'inherit' });
if (bundle.status !== 0) throw new Error('failed to bundle the React fixture app');

for (const css of ['r-ui-tokens.css', 'r-ui-themes.css', 'r-ui-color-themes.css']) {
  fs.copyFileSync(path.join(root, 'references', css), path.join(fixture, css));
}
const appHtml = path.join(fixture, 'app.html');
fs.writeFileSync(
  appHtml,
  `<!DOCTYPE html>
<html lang="en" data-r-ui-theme="dark-nebula" data-r-ui-accent="cyan">
<head>
<meta charset="UTF-8">
<title>r-ui React fixture</title>
<link rel="stylesheet" href="./r-ui-tokens.css">
<link rel="stylesheet" href="./r-ui-themes.css">
<link rel="stylesheet" href="./r-ui-color-themes.css">
</head>
<body>
<div id="root"></div>
<script type="module" src="./bundle.js"></script>
</body>
</html>
`,
  'utf8',
);

fs.copyFileSync(path.join(root, 'scripts', 'react-audit-runner.mjs'), path.join(fixture, 'react-audit-runner.mjs'));

const run = spawnSync('node', [path.join(fixture, 'react-audit-runner.mjs'), appHtml], { stdio: 'inherit' });
if (run.error) throw new Error(`could not launch node for the React audit: ${run.error.message}`);
if (run.status !== 0) {
  console.error('React audit FAILED (see FAIL lines above)');
  process.exit(run.status ?? 1);
}
console.log('React audit passed for references/r-ui-compound-components.tsx');
