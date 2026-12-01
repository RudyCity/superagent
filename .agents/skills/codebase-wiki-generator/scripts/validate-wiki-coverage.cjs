#!/usr/bin/env node

/**
 * validate-wiki-coverage.cjs
 * Wiki Coverage & Drift Gate:
 * Verifies that the wiki is reachable, that every coverable code area is
 * referenced by at least one page, that generated pages (the skills catalog) are
 * in sync with their source, and that no page still carries placeholder text.
 *
 * This complements validate-wiki-links.cjs: that gate answers "do the links
 * resolve?", this gate answers "does the wiki still describe the repository?".
 *
 * Usage:
 *   node validate-wiki-coverage.cjs [--wiki-dir <dir>] [--skills-dir <dir>]
 *                                   [--max-age-days <n>] [--strict] [--json <file>]
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_ROOTS = [
  'src',
  'apps',
  'scripts',
  'integrations',
  'chrome-extension',
  'chrome-extension-delegate',
  '.agents/skills'
];
const PLACEHOLDER_PATTERNS = [
  /\bTODO:/i,
  /\bTBD\b/,
  /\bLorem ipsum\b/i,
  /\{\{[a-z0-9 _-]+\}\}/i
];
const MIN_PAGE_BYTES = 200;

const args = process.argv.slice(2);
let wikiDir = 'docs/wiki';
let skillsDir = null;
let configFile = 'docs/wiki/wiki-config.json';
let maxAgeDays = 45;
let strict = false;
let jsonFile = null;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--wiki-dir' || args[i] === '-w') {
    wikiDir = args[++i];
  } else if (args[i] === '--skills-dir' || args[i] === '-d') {
    skillsDir = args[++i];
  } else if (args[i] === '--max-age-days' || args[i] === '-a') {
    maxAgeDays = Number.parseInt(args[++i], 10);
  } else if (args[i] === '--config' || args[i] === '-c') {
    configFile = args[++i];
  } else if (args[i] === '--strict' || args[i] === '-s') {
    strict = true;
  } else if (args[i] === '--json' || args[i] === '-j') {
    jsonFile = args[++i];
  } else if (args[i] === '--help' || args[i] === '-h') {
    console.log(`
Wiki Coverage & Drift Validator
Usage:
  node validate-wiki-coverage.cjs [options]

Options:
  --wiki-dir, -w <dir>       Directory containing wiki markdown files (default: docs/wiki)
  --skills-dir, -d <dir>     Skills library to verify against the catalog (default: config skillsDir or .agents/skills)
  --config, -c <file>        Wiki config file (default: docs/wiki/wiki-config.json)
  --max-age-days, -a <n>     Warn when the sync manifest is older than n days (default: 45)
  --strict, -s               Exit 1 when any error is found
  --json, -j <file>          Write the machine-readable audit report
  --help, -h                 Show this help message
    `);
    process.exit(0);
  }
}

const rootDir = process.cwd();
const resolvedWiki = path.resolve(rootDir, wikiDir);
const toPosix = value => value.replace(/\\/g, '/');

if (!fs.existsSync(resolvedWiki)) {
  console.error(`❌ Wiki directory not found: ${resolvedWiki}`);
  process.exit(1);
}

let config = null;
const resolvedConfig = path.resolve(rootDir, configFile);
if (fs.existsSync(resolvedConfig)) {
  try {
    config = JSON.parse(fs.readFileSync(resolvedConfig, 'utf8'));
  } catch (err) {
    console.warn(`⚠️ Could not parse config ${configFile}: ${err.message}`);
  }
}

if (!skillsDir) {
  skillsDir = (config && typeof config.skillsDir === 'string' && config.skillsDir) || '.agents/skills';
}
const resolvedSkills = path.resolve(rootDir, skillsDir);

const errors = [];
const warnings = [];
const checks = [];

function record(name, status, detail) {
  checks.push({ name, status, detail });
  if (status === 'error') errors.push({ check: name, detail });
  if (status === 'warning') warnings.push({ check: name, detail });
}

const mdFiles = fs.readdirSync(resolvedWiki).filter(file => file.endsWith('.md') && file !== '_sidebar.md');
const pageContents = new Map();
for (const file of mdFiles) {
  pageContents.set(file, fs.readFileSync(path.join(resolvedWiki, file), 'utf8'));
}

console.log(`🧭 [1/4] Auditing wiki navigation in: ${toPosix(wikiDir)}`);

// 1. Sidebar reachability
const sidebarPath = path.join(resolvedWiki, '_sidebar.md');
if (!fs.existsSync(sidebarPath)) {
  record('sidebar', 'error', 'docs/wiki/_sidebar.md is missing');
} else {
  const sidebar = fs.readFileSync(sidebarPath, 'utf8');
  const linked = new Set();
  const linkRegex = /\[[^\]]*\]\(([^)]+)\)/g;
  let match;
  while ((match = linkRegex.exec(sidebar)) !== null) {
    const target = match[1].trim().split('#')[0];
    if (!target || /^[a-z]+:\/\//i.test(target)) continue;
    linked.add(path.basename(target));
  }

  const missingTargets = [...linked].filter(name => !fs.existsSync(path.join(resolvedWiki, name)));
  if (missingTargets.length > 0) {
    record('sidebar targets', 'error', `sidebar links to missing file(s): ${missingTargets.join(', ')}`);
  } else {
    record('sidebar targets', 'pass', `${linked.size} sidebar link(s) resolve`);
  }

  const unreachable = mdFiles.filter(file => !linked.has(file));
  if (unreachable.length > 0) {
    record('sidebar coverage', 'error', `page(s) not reachable from _sidebar.md: ${unreachable.join(', ')}`);
  } else {
    record('sidebar coverage', 'pass', `all ${mdFiles.length} page(s) are reachable`);
  }
}

// 2. Code-area coverage
console.log('🧭 [2/4] Checking code-area coverage');
const coverageRoots = Array.isArray(config && config.coverageRoots) && config.coverageRoots.length > 0
  ? config.coverageRoots
  : DEFAULT_ROOTS;

const combined = [...pageContents.values()].join('\n');
const uncovered = [];
let checkedRoots = 0;
for (const root of coverageRoots) {
  if (!fs.existsSync(path.resolve(rootDir, root))) continue;
  checkedRoots += 1;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(^|[^\\w.\\/-])${escaped}(\\/|\\b)`);
  if (!pattern.test(combined)) uncovered.push(root);
}

if (uncovered.length > 0) {
  record('code-area coverage', 'warning', `no wiki page references: ${uncovered.join(', ')}`);
} else {
  record('code-area coverage', 'pass', `all ${checkedRoots} coverage root(s) present are referenced`);
}

// 3. Generated-page drift (skills catalog)
console.log('🧭 [3/4] Checking generated-page drift');
const catalogPage = path.join(resolvedWiki, '08-skills-catalog.md');
const catalogScript = path.resolve(__dirname, 'extract-skills-catalog.cjs');

if (!fs.existsSync(resolvedSkills)) {
  record('skills catalog', 'pass', `skills directory not present (${skillsDir}); skipped`);
} else if (!fs.existsSync(catalogPage)) {
  record('skills catalog', 'warning', `${toPosix(skillsDir)} is not documented yet; expected ${toPosix(path.relative(rootDir, catalogPage))}`);
} else {
  try {
    const output = execFileSync(
      process.execPath,
      [catalogScript, '--check', '--skills-dir', skillsDir, '--wiki-file', toPosix(path.relative(rootDir, catalogPage))],
      { cwd: rootDir, encoding: 'utf8' }
    );
    const summary = output.trim().split(/\r?\n/).filter(Boolean).pop() || 'catalog is in sync';
    record('skills catalog', 'pass', summary.replace(/^✅\s*/, ''));
  } catch (err) {
    const detail = `${err.stdout || ''}${err.stderr || ''}`.trim().split(/\r?\n/).filter(Boolean)[0]
      || 'skills catalog is stale';
    record('skills catalog', 'error', detail.replace(/^❌\s*/, ''));
  }
}

// 4. Placeholder text and page weight
console.log('🧭 [4/4] Checking page hygiene');
const placeholderPages = [];
const thinPages = [];
for (const [file, content] of pageContents) {
  if (PLACEHOLDER_PATTERNS.some(pattern => pattern.test(content))) placeholderPages.push(file);
  if (Buffer.byteLength(content, 'utf8') < MIN_PAGE_BYTES) thinPages.push(file);
}

if (placeholderPages.length > 0) {
  record('page hygiene', 'warning', `placeholder text found in: ${placeholderPages.join(', ')}`);
} else {
  record('page hygiene', 'pass', 'no placeholder text detected');
}

if (thinPages.length > 0) {
  record('page weight', 'warning', `page(s) under ${MIN_PAGE_BYTES} bytes: ${thinPages.join(', ')}`);
} else {
  record('page weight', 'pass', `all ${mdFiles.length} page(s) exceed ${MIN_PAGE_BYTES} bytes`);
}

// 5. Sync manifest age
const manifestPath = path.join(resolvedWiki, 'auto-sync-manifest.json');
let lastSync = null;
if (fs.existsSync(manifestPath)) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    lastSync = manifest.lastSync || null;
  } catch (_) {
    // A corrupt manifest is a warning, not a hard failure: the wiki itself may be fine.
  }
}

if (!lastSync) {
  record('sync manifest', 'warning', 'auto-sync-manifest.json is missing or has no lastSync timestamp');
} else {
  const ageDays = Math.floor((Date.now() - new Date(lastSync).getTime()) / 86400000);
  if (Number.isFinite(maxAgeDays) && ageDays > maxAgeDays) {
    record('sync manifest', 'warning', `last sync was ${ageDays} day(s) ago (threshold ${maxAgeDays})`);
  } else {
    record('sync manifest', 'pass', `last sync ${ageDays} day(s) ago`);
  }
}

const passed = checks.filter(check => check.status === 'pass').length;
const score = checks.length > 0 ? Math.round((passed / checks.length) * 100) : 100;

console.log('\n📊 Coverage Audit Results');
for (const check of checks) {
  const icon = check.status === 'pass' ? '✅' : check.status === 'warning' ? '⚠️ ' : '❌';
  console.log(`  ${icon} ${check.name}: ${check.detail}`);
}
console.log(`\n  Score: ${score}% (${passed}/${checks.length} checks passed, ${errors.length} error(s), ${warnings.length} warning(s))`);

if (jsonFile) {
  const resolvedJson = path.resolve(rootDir, jsonFile);
  fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
  fs.writeFileSync(
    resolvedJson,
    `${JSON.stringify({ wikiDir: toPosix(wikiDir), score, errors, warnings, checks }, null, 2)}\n`,
    'utf8'
  );
  console.log(`  💾 Report written to ${toPosix(path.relative(rootDir, resolvedJson))}`);
}

if (errors.length > 0) {
  console.error('\n❌ Wiki coverage gate found blocking issues.');
  if (strict) process.exit(1);
} else {
  console.log('\n🎉 Wiki coverage gate passed.');
}

process.exit(0);
