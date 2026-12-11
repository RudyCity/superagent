#!/usr/bin/env bun
/**
 * r-ui DOM runtime audit for the interactive showcase.
 *
 *   node scripts/dom-audit.mjs        (bun also works; Node runs the audit)
 *
 * Copies scripts/dom-audit-runner.mjs into a throwaway fixture under the
 * OS temp dir, installs jsdom there once (cached between runs), and runs
 * the runner with Node against references/examples/r-ui-showcase.html.
 * The runner drives the real showcase interactions in a DOM — DataTable
 * sort/filter/pagination/selection, SearchableSelect + CommandPalette
 * combobox keyboard flows, TreeView arrow navigation, tabs roving,
 * drawer focus return, form validation + toast push, dropzone Space,
 * and the TV D-Pad grid — and exits non-zero on any failure.
 * Nothing is written into the skill tree.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(os.tmpdir(), 'r-ui-dom-audit-fixture');
fs.mkdirSync(fixture, { recursive: true });

const runnerSrc = path.join(root, 'scripts', 'dom-audit-runner.mjs');
const runnerDst = path.join(fixture, 'dom-audit-runner.mjs');
fs.copyFileSync(runnerSrc, runnerDst);

if (!fs.existsSync(path.join(fixture, 'node_modules', 'jsdom'))) {
  const manifest = path.join(fixture, 'package.json');
  if (!fs.existsSync(manifest)) {
    fs.writeFileSync(manifest, JSON.stringify({ name: 'r-ui-dom-audit-fixture', private: true, type: 'module' }, null, 2), 'utf8');
  }
  console.log(`installing jsdom into ${fixture} (first run only)`);
  const install = spawnSync('bun', ['add', 'jsdom'], { cwd: fixture, stdio: 'inherit' });
  if (install.status !== 0) throw new Error('fixture dependency install failed (bun is required for the first run)');
}

const showcasePath = path.join(root, 'references', 'examples', 'r-ui-showcase.html');
const run = spawnSync('node', [runnerDst, showcasePath], { stdio: 'inherit' });
if (run.error) throw new Error(`could not launch node for the DOM audit: ${run.error.message}`);
if (run.status !== 0) {
  console.error('DOM audit FAILED (see FAIL lines above)');
  process.exit(run.status ?? 1);
}
console.log('DOM audit passed for references/examples/r-ui-showcase.html');
