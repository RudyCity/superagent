#!/usr/bin/env bun
/**
 * r-ui strict TypeScript check for the reference implementations.
 *
 *   bun scripts/check-types.mjs
 *
 * Copies references/*.tsx + contract types into a throwaway fixture under
 * the OS temp dir, installs react/@types/react/typescript there once
 * (cached between runs), and runs `tsc --strict` (via tsconfig) against
 * the copies. Exits non-zero when any error is reported. The repo itself
 * stays dependency-free; nothing is written into the skill tree.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dir, '..');
const sourceFiles = [
  'references/r-ui-contract-types.ts',
  'references/r-ui-icons.tsx',
  'references/r-ui-compound-components.tsx',
  'references/r-ui-theme-switcher.tsx',
];

const fixture = path.join(os.tmpdir(), 'r-ui-typecheck-fixture');
const srcDir = path.join(fixture, 'src');
fs.mkdirSync(srcDir, { recursive: true });

for (const file of sourceFiles) {
  const from = path.join(root, file);
  if (!fs.existsSync(from)) throw new Error(`missing source file: ${file}`);
  fs.copyFileSync(from, path.join(srcDir, path.basename(file)));
}

fs.writeFileSync(
  path.join(fixture, 'tsconfig.json'),
  JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        jsx: 'react-jsx',
        module: 'esnext',
        moduleResolution: 'bundler',
        target: 'es2022',
        skipLibCheck: true,
        noEmit: true,
        forceConsistentCasingInFileNames: true,
      },
      include: ['src'],
    },
    null,
    2,
  ),
  'utf8',
);

const tscBin = path.join(fixture, 'node_modules', 'typescript', 'bin', 'tsc');
if (!fs.existsSync(path.join(fixture, 'node_modules', 'typescript'))) {
  const manifest = path.join(fixture, 'package.json');
  if (!fs.existsSync(manifest)) {
    fs.writeFileSync(manifest, JSON.stringify({ name: 'r-ui-typecheck-fixture', private: true, type: 'module' }, null, 2), 'utf8');
  }
  console.log(`installing fixture dependencies into ${fixture} (first run only)`);
  const install = spawnSync('bun', ['add', 'react', '@types/react', 'typescript'], { cwd: fixture, stdio: 'inherit', shell: process.platform === 'win32' });
  if (install.status !== 0) throw new Error('fixture dependency install failed (bun is required for the first run)');
}

const candidates = [
  path.join(fixture, 'node_modules', '.bin', 'tsc.exe'),
  path.join(fixture, 'node_modules', '.bin', 'tsc'),
  tscBin,
];
const tscPath = candidates.find((candidate) => fs.existsSync(candidate));
if (!tscPath) throw new Error('typescript not found in fixture after install');

const isScript = tscPath === tscBin;
const run = isScript
  ? spawnSync(process.execPath, [tscPath, '-p', fixture], { stdio: 'inherit', shell: process.platform === 'win32' && !isScript })
  : spawnSync(tscPath, ['-p', fixture], { stdio: 'inherit' });

if (run.status !== 0) {
  console.error(`typecheck FAILED for ${sourceFiles.length} files (fixture: ${fixture})`);
  process.exit(run.status ?? 1);
}
console.log(`typecheck passed (strict) for ${sourceFiles.length} files: ${sourceFiles.join(', ')}`);
