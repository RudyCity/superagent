#!/usr/bin/env bun
/**
 * r-ui Lighthouse gate for the interactive showcase.
 *
 *   node scripts/lighthouse-audit.mjs
 *
 * Installs the `lighthouse` package into a temp fixture once (cached
 * between runs), serves references/ over a local HTTP server from the
 * runner, and audits the showcase in a locally installed Chrome/Edge
 * for accessibility, best-practices, and SEO (must score 100 with zero
 * failing audits), plus three performance runs gated on their median
 * (floor 80, CLS perfect in every run) to absorb simulated-throttling
 * variance. Nothing is written into the skill tree; JSON reports land
 * in the fixture.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(os.tmpdir(), 'r-ui-lighthouse-fixture');
fs.mkdirSync(fixture, { recursive: true });

fs.copyFileSync(path.join(root, 'scripts', 'lighthouse-runner.mjs'), path.join(fixture, 'lighthouse-runner.mjs'));

if (!fs.existsSync(path.join(fixture, 'node_modules', 'lighthouse'))) {
  const manifest = path.join(fixture, 'package.json');
  if (!fs.existsSync(manifest)) {
    fs.writeFileSync(manifest, JSON.stringify({ name: 'r-ui-lighthouse-fixture', private: true, type: 'module' }, null, 2), 'utf8');
  }
  console.log(`installing lighthouse into ${fixture} (first run only)`);
  const install = spawnSync('bun', ['add', 'lighthouse'], { cwd: fixture, stdio: 'inherit' });
  if (install.status !== 0) throw new Error('fixture dependency install failed (bun is required for the first run)');
}

const referencesDir = path.join(root, 'references');
const run = spawnSync('node', [path.join(fixture, 'lighthouse-runner.mjs'), referencesDir, fixture], { stdio: 'inherit' });
if (run.error) throw new Error(`could not launch node for the Lighthouse audit: ${run.error.message}`);
if (run.status !== 0) {
  console.error('Lighthouse audit FAILED (see FAIL lines above)');
  process.exit(run.status ?? 1);
}
console.log('Lighthouse audit passed for references/examples/r-ui-showcase.html');
