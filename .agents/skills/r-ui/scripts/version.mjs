#!/usr/bin/env bun
/**
 * r-ui version discipline.
 *
 *   bun scripts/version.mjs            check frontmatter, badge, changelog, file headers
 *   bun scripts/version.mjs --set X.Y.Z bump every mirror to a new version
 *
 * The SKILL.md frontmatter version is canonical. Everything else mirrors it.
 */

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const textExts = new Set(['.md', '.ts', '.tsx', '.css', '.json', '.html']);
const skipDirs = new Set(['node_modules', '.git', 'scripts']);

const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const write = (file, text) => fs.writeFileSync(path.join(root, file), text, 'utf8');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (textExts.has(path.extname(entry.name))) {
      out.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'));
    }
  }
  return out;
}

function currentVersion() {
  const skill = read('SKILL.md');
  const front = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const match = front?.[1].match(/^version:\s*(\d+\.\d+\.\d+)\s*$/m);
  if (!match) throw new Error('SKILL.md frontmatter has no version');
  return match[1];
}

function badgeVersion() {
  const match = read('README.md').match(/badge\/version-(\d+\.\d+\.\d+)-/);
  if (!match) throw new Error('README.md has no version badge');
  return match[1];
}

function changelogVersion() {
  const match = read('CHANGELOG.md').match(/^## \[(\d+\.\d+\.\d+)\]/m);
  if (!match) throw new Error('CHANGELOG.md has no released version heading');
  return match[1];
}

function packageVersion() {
  const match = read('package.json').match(/"version":\s*"(\d+\.\d+\.\d+)"/);
  if (!match) throw new Error('package.json has no version field');
  return match[1];
}

function headerVersions(version) {
  const problems = [];
  for (const file of walk(root)) {
    if (file === 'CHANGELOG.md') continue;
    const lines = read(file).split(/\r?\n/);
    lines.forEach((line, index) => {
      if (line.includes('http')) return;
      for (const match of line.matchAll(/\bv(\d+\.\d+\.\d+)\b/g)) {
        if (match[1] !== version) problems.push(`${file}:${index + 1} has v${match[1]}`);
      }
    });
  }
  return problems;
}

function setVersion(next) {
  if (!/^\d+\.\d+\.\d+$/.test(next)) throw new Error(`not a semantic version: ${next}`);
  const previous = currentVersion();

  write('SKILL.md', read('SKILL.md').replace(/^version:\s*\d+\.\d+\.\d+\s*$/m, `version: ${next}`));
  write('README.md', read('README.md').replace(/badge\/version-\d+\.\d+\.\d+-/, `badge/version-${next}-`));
  write('package.json', read('package.json').replace(/"version":\s*"\d+\.\d+\.\d+"/, `"version": "${next}"`));

  for (const file of walk(root)) {
    if (file === 'CHANGELOG.md') continue;
    const text = read(file);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const updated = text
      .split(/\r?\n/)
      .map((line) => (line.includes('http') ? line : line.replace(new RegExp(`\\bv${previous.replace(/\./g, '\\.')}\\b`, 'g'), `v${next}`)))
      .join(eol);
    if (updated !== text) write(file, updated);
  }

  console.log(`bumped ${previous} -> ${next}`);
  console.log('Add the CHANGELOG section for this version, then run: bun scripts/version.mjs');
}

const args = process.argv.slice(2);
if (args[0] === '--set') {
  setVersion(args[1] ?? '');
} else {
  const version = currentVersion();
  const problems = [];
  if (badgeVersion() !== version) problems.push(`README badge has ${badgeVersion()}`);
  if (changelogVersion() !== version) problems.push(`CHANGELOG latest is ${changelogVersion()}`);
  if (packageVersion() !== version) problems.push(`package.json has ${packageVersion()}`);
  problems.push(...headerVersions(version));

  if (problems.length) {
    console.error(`version mismatch for ${version}`);
    for (const problem of problems) console.error(' -', problem);
    process.exit(1);
  }
  console.log(`version ${version} consistent across frontmatter, badge, package.json, CHANGELOG, and ${walk(root).length} files`);
}
