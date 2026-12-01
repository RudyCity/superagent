#!/usr/bin/env node

/**
 * extract-skills-catalog.cjs
 * Skills Library Catalog Extractor:
 * Scans a skills directory, parses each SKILL.md frontmatter, and renders a
 * deterministic catalog page for the codebase wiki. Supports drift checking so
 * a wiki build can fail when skills were added, renamed, or re-described
 * without regenerating the catalog.
 *
 * Usage:
 *   node extract-skills-catalog.cjs [--skills-dir <dir>] [--output <file>]
 *                                   [--json <file>] [--update-wiki]
 *                                   [--wiki-file <file>] [--check]
 */

const fs = require('fs');
const path = require('path');

const START_MARKER = '<!-- SKILLS_CATALOG_START -->';
const END_MARKER = '<!-- SKILLS_CATALOG_END -->';
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.cache']);
const DESCRIPTION_LIMIT = 220;

const args = process.argv.slice(2);
let skillsDir = null;
let outputFile = null;
let jsonFile = null;
let updateWiki = false;
let wikiFile = 'docs/wiki/08-skills-catalog.md';
let checkOnly = false;
let configFile = 'docs/wiki/wiki-config.json';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--skills-dir' || args[i] === '-d') {
    skillsDir = args[++i];
  } else if (args[i] === '--output' || args[i] === '-o') {
    outputFile = args[++i];
  } else if (args[i] === '--json' || args[i] === '-j') {
    jsonFile = args[++i];
  } else if (args[i] === '--update-wiki' || args[i] === '-u') {
    updateWiki = true;
  } else if (args[i] === '--wiki-file' || args[i] === '-w') {
    wikiFile = args[++i];
  } else if (args[i] === '--check' || args[i] === '-c') {
    checkOnly = true;
  } else if (args[i] === '--help' || args[i] === '-h') {
    console.log(`
Skills Library Catalog Extractor
Usage:
  node extract-skills-catalog.cjs [options]

Options:
  --skills-dir, -d <dir>   Root directory containing skill folders (default: config skillsDir or .agents/skills)
  --output, -o <file>      Write the full catalog markdown document to a file
  --json, -j <file>        Export the machine-readable catalog (id, description, version, files)
  --update-wiki, -u        Patch the catalog block into the wiki page
  --wiki-file, -w <file>   Wiki page to patch (default: docs/wiki/08-skills-catalog.md)
  --check, -c              Exit 1 when the wiki catalog is missing or stale
  --help, -h               Show this help message
    `);
    process.exit(0);
  }
}

const rootDir = process.cwd();

// load wiki-config.json for optional skillsDir override
let config = null;
const resolvedConfigPath = path.resolve(rootDir, configFile);
if (fs.existsSync(resolvedConfigPath)) {
  try {
    config = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8'));
  } catch (err) {
    console.warn(`⚠️ Could not parse config ${configFile}: ${err.message}`);
  }
}

if (!skillsDir) {
  skillsDir = (config && typeof config.skillsDir === 'string' && config.skillsDir) || '.agents/skills';
}

const resolvedSkills = path.resolve(rootDir, skillsDir);
const resolvedWikiFile = path.resolve(rootDir, wikiFile);

if (!fs.existsSync(resolvedSkills)) {
  console.error(`❌ Skills directory not found: ${resolvedSkills}`);
  process.exit(1);
}

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function collapseWhitespace(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/**
 * Minimal YAML frontmatter reader: handles scalars, quoted scalars and folded or
 * literal blocks (`>` / `|`), including their chomping modifiers. Nested
 * structures are intentionally ignored — the catalog only reports header fields.
 */
function parseFrontmatter(content) {
  const lines = content.split(/\r?\n/);
  const first = (lines[0] || '').replace(/^\uFEFF/, '');
  if (!/^---\s*$/.test(first)) return {};

  let closing = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) {
      closing = i;
      break;
    }
  }
  if (closing === -1) return {};

  const data = {};
  let activeKey = null;

  for (let i = 1; i < closing; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    const keyMatch = line.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (keyMatch) {
      const key = keyMatch[1];
      const value = keyMatch[2].trim();
      if (/^[>|][+-]?$/.test(value) || value === '') {
        // Folded/literal blocks and plain multi-line scalars both continue on
        // indented lines; nested mappings are appended and ignored downstream.
        data[key] = '';
        activeKey = key;
      } else {
        data[key] = stripQuotes(value);
        activeKey = null;
      }
      continue;
    }

    if (activeKey && /^\s+/.test(line)) {
      data[activeKey] = `${data[activeKey]} ${line.trim()}`.trim();
    }
  }

  for (const key of Object.keys(data)) {
    data[key] = collapseWhitespace(data[key]);
  }
  return data;
}

function listSkillDirs(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const child = path.join(dir, entry.name);
    if (fs.existsSync(path.join(child, 'SKILL.md'))) {
      found.push({ skillPath: child, category: null });
      continue;
    }
    // One optional category level: category/<skill>/SKILL.md
    for (const nested of fs.readdirSync(child, { withFileTypes: true })) {
      if (!nested.isDirectory() || SKIP_DIRS.has(nested.name)) continue;
      const nestedPath = path.join(child, nested.name);
      if (fs.existsSync(path.join(nestedPath, 'SKILL.md'))) {
        found.push({ skillPath: nestedPath, category: entry.name });
      }
    }
  }
  return found;
}

function countFiles(dir, filter) {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (filter && !filter(full)) continue;
      files += 1;
      try {
        bytes += fs.statSync(full).size;
      } catch (_) {
        // A concurrently rewritten file must not abort the catalog.
      }
    }
  }
  return { files, bytes };
}

function toPosix(value) {
  return value.replace(/\\/g, '/');
}

console.log(`📚 [1/3] Scanning skills library: ${toPosix(path.relative(rootDir, resolvedSkills)) || '.'}`);

const discovered = listSkillDirs(resolvedSkills);
const skills = [];

for (const entry of discovered) {
  const skillFile = path.join(entry.skillPath, 'SKILL.md');
  const content = fs.readFileSync(skillFile, 'utf8');
  const frontmatter = parseFrontmatter(content);
  const dirName = path.basename(entry.skillPath);
  const counts = countFiles(entry.skillPath);
  const scriptCounts = fs.existsSync(path.join(entry.skillPath, 'scripts'))
    ? countFiles(path.join(entry.skillPath, 'scripts'))
    : { files: 0, bytes: 0 };

  skills.push({
    id: dirName,
    path: toPosix(path.relative(rootDir, entry.skillPath)),
    name: frontmatter.name || dirName,
    description: frontmatter.description || '',
    whenToUse: frontmatter.when_to_use || '',
    version: frontmatter.version || '',
    category: entry.category || frontmatter.category || 'General',
    files: counts.files,
    scripts: scriptCounts.files,
    bytes: counts.bytes
  });
}

skills.sort((a, b) => {
  const catCompare = a.category.toLowerCase().localeCompare(b.category.toLowerCase());
  if (catCompare !== 0) return catCompare;
  return a.id.toLowerCase().localeCompare(b.id.toLowerCase());
});

function escapeCell(value) {
  return collapseWhitespace(value).replace(/\|/g, '\\|') || '—';
}

function truncate(value, limit) {
  const clean = collapseWhitespace(value);
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1).trimEnd()}…`;
}

const totalFiles = skills.reduce((sum, skill) => sum + skill.files, 0);
const totalScripts = skills.reduce((sum, skill) => sum + skill.scripts, 0);
const totalBytes = skills.reduce((sum, skill) => sum + skill.bytes, 0);
const missingDescription = skills.filter(skill => !skill.description).length;
const missingWhenToUse = skills.filter(skill => !skill.whenToUse).length;

const categories = new Map();
for (const skill of skills) {
  if (!categories.has(skill.category)) categories.set(skill.category, []);
  categories.get(skill.category).push(skill);
}

const generatedAt = 'deterministic'; // no timestamps: repeated runs must be byte-identical
void generatedAt;

const lines = [];
lines.push(START_MARKER);
lines.push('# Skills & Capability Catalog');
lines.push('');
lines.push(
  `Auto-generated from \`${toPosix(path.relative(rootDir, resolvedSkills))}\` — **do not edit by hand**. ` +
  `Regenerate with \`node .agents/skills/codebase-wiki-generator/scripts/extract-skills-catalog.cjs --update-wiki\`.`
);
lines.push('');
lines.push('## Summary');
lines.push('');
lines.push('| Metric | Value |');
lines.push('|:---|:---|');
lines.push(`| Skills | ${skills.length} |`);
lines.push(`| Categories | ${categories.size} |`);
lines.push(`| Files inside skill folders | ${totalFiles} |`);
lines.push(`| Automation scripts | ${totalScripts} |`);
lines.push(`| Skill content size | ${(totalBytes / 1024 / 1024).toFixed(2)} MB |`);
lines.push(`| Missing frontmatter \`description\` | ${missingDescription} |`);
lines.push(`| Missing frontmatter \`when_to_use\` | ${missingWhenToUse} |`);
lines.push('');

lines.push('## Category Index');
lines.push('');
lines.push('| Category | Skills |');
lines.push('|:---|:---|');
for (const [category, entries] of [...categories.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  lines.push(`| ${escapeCell(category)} | ${entries.length} |`);
}
lines.push('');

for (const [category, entries] of [...categories.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  lines.push(`## ${category}`);
  lines.push('');
  lines.push('| Skill | Description | When to Use | Version | Files |');
  lines.push('|:---|:---|:---|:---|:---|');
  for (const skill of entries) {
    const version = skill.version ? escapeCell(skill.version) : '—';
    lines.push(
      `| \`${skill.id}\` | ${escapeCell(truncate(skill.description, DESCRIPTION_LIMIT))} | ` +
      `${escapeCell(truncate(skill.whenToUse, 160))} | ${version} | ${skill.files} |`
    );
  }
  lines.push('');
}

lines.push('## Maintenance Contract');
lines.push('');
lines.push('1. Run the extractor after adding, renaming, or re-describing any skill.');
lines.push('2. Treat this page as generated output: hand edits are overwritten on the next sync.');
lines.push('3. `validate-wiki-coverage.cjs` fails when this catalog drifts from the live skills directory.');
lines.push(END_MARKER);

const block = lines.join('\n');

if (checkOnly) {
  if (!fs.existsSync(resolvedWikiFile)) {
    console.error(`❌ Skills catalog page missing: ${toPosix(path.relative(rootDir, resolvedWikiFile))}`);
    process.exit(1);
  }
  const existing = fs.readFileSync(resolvedWikiFile, 'utf8');
  const startIndex = existing.indexOf(START_MARKER);
  const endIndex = existing.indexOf(END_MARKER);
  if (startIndex === -1 || endIndex === -1) {
    console.error(`❌ Skills catalog markers not found in ${toPosix(path.relative(rootDir, resolvedWikiFile))}`);
    process.exit(1);
  }
  const current = existing.slice(startIndex, endIndex + END_MARKER.length).trim();
  if (current !== block.trim()) {
    console.error(`❌ Skills catalog is stale: ${skills.length} skills in "${skillsDir}".`);
    console.error('💡 Regenerate with: node .agents/skills/codebase-wiki-generator/scripts/extract-skills-catalog.cjs --update-wiki');
    process.exit(1);
  }
  console.log(`✅ [3/3] Skills catalog is in sync (${skills.length} skills, ${categories.size} categories).`);
  process.exit(0);
}

if (jsonFile) {
  const resolvedJson = path.resolve(rootDir, jsonFile);
  fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
  fs.writeFileSync(
    resolvedJson,
    `${JSON.stringify({ skillsDir: toPosix(skillsDir), total: skills.length, skills }, null, 2)}\n`,
    'utf8'
  );
  console.log(`   💾 Exported machine-readable catalog: ${toPosix(path.relative(rootDir, resolvedJson))}`);
}

if (updateWiki) {
  fs.mkdirSync(path.dirname(resolvedWikiFile), { recursive: true });
  const header = '# Skills & Capability Catalog\n\n';
  let content = fs.existsSync(resolvedWikiFile) ? fs.readFileSync(resolvedWikiFile, 'utf8') : header;
  const startIndex = content.indexOf(START_MARKER);
  const endIndex = content.indexOf(END_MARKER);

  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    content = `${content.slice(0, startIndex)}${block}${content.slice(endIndex + END_MARKER.length)}`;
  } else if (content.trim()) {
    content = `${content.trimEnd()}\n\n${block}\n`;
  } else {
    content = `${header}${block}\n`;
  }

  fs.writeFileSync(resolvedWikiFile, content, 'utf8');
  console.log(`   ✅ Patched catalog into ${toPosix(path.relative(rootDir, resolvedWikiFile))}`);
}

if (outputFile) {
  const resolvedOutput = path.resolve(rootDir, outputFile);
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  fs.writeFileSync(resolvedOutput, `${block}\n`, 'utf8');
  console.log(`   💾 Wrote catalog document: ${toPosix(path.relative(rootDir, resolvedOutput))}`);
}

console.log(`\n📊 [2/3] Catalog summary:`);
console.log(`   - Skills       : ${skills.length}`);
console.log(`   - Categories   : ${categories.size}`);
console.log(`   - Files        : ${totalFiles} (${totalScripts} automation scripts)`);
console.log(`   - Frontmatter  : ${missingDescription} missing description, ${missingWhenToUse} missing when_to_use`);

if (!updateWiki && !outputFile && !jsonFile) {
  console.log('\nℹ️ Dry run only. Add --update-wiki, --output, or --json to write output.');
}

console.log('\n🎉 [3/3] Skills catalog extraction complete.');
