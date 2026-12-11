#!/usr/bin/env bun
/**
 * r-ui real-browser visual audit for the interactive showcase.
 *
 *   node scripts/visual-audit.mjs
 *
 * Copies scripts/visual-audit-runner.mjs into a temp fixture, installs
 * puppeteer-core there once (cached between runs), then drives a locally
 * installed Chrome/Edge (or $CHROME_PATH) through 5 viewports and
 * 5 additional canvas/accent combinations, failing on any horizontal
 * page overflow and saving screenshots into the fixture's shots/ dir.
 * The repo itself stays dependency-free; nothing is written into the
 * skill tree except this script pair.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(os.tmpdir(), 'r-ui-visual-audit-fixture');
fs.mkdirSync(fixture, { recursive: true });

fs.copyFileSync(path.join(root, 'scripts', 'visual-audit-runner.mjs'), path.join(fixture, 'visual-audit-runner.mjs'));

if (!fs.existsSync(path.join(fixture, 'node_modules', 'puppeteer-core'))) {
  const manifest = path.join(fixture, 'package.json');
  if (!fs.existsSync(manifest)) {
    fs.writeFileSync(manifest, JSON.stringify({ name: 'r-ui-visual-audit-fixture', private: true, type: 'module' }, null, 2), 'utf8');
  }
  console.log(`installing puppeteer-core into ${fixture} (first run only)`);
  const install = spawnSync('bun', ['add', 'puppeteer-core'], { cwd: fixture, stdio: 'inherit' });
  if (install.status !== 0) throw new Error('fixture dependency install failed (bun is required for the first run)');
}

const showcasePath = path.join(root, 'references', 'examples', 'r-ui-showcase.html');
const shotsDir = path.join(fixture, 'shots');
const run = spawnSync('node', [path.join(fixture, 'visual-audit-runner.mjs'), showcasePath, shotsDir], { stdio: 'inherit' });
if (run.error) throw new Error(`could not launch node for the visual audit: ${run.error.message}`);
if (run.status !== 0) {
  console.error(`Visual audit FAILED (screenshots in ${shotsDir})`);
  process.exit(run.status ?? 1);
}
console.log(`Visual audit passed (screenshots in ${shotsDir})`);
