#!/usr/bin/env node

/**
 * extract-module-graph.cjs
 * Repository Module Topology Extractor:
 * Discovers modules from real build manifests (package.json, Cargo.toml,
 * pyproject.toml, go.mod, browser-extension manifest.json), maps
 * repository-internal dependencies, and renders a Mermaid topology plus a
 * module inventory. Works with single repositories and multi-stack monorepos;
 * no dependency graph is invented from directory names.
 *
 * Usage:
 *   node extract-module-graph.cjs [--root <dir>] [--max-depth <n>]
 *                                 [--output <file>] [--json <file>]
 *                                 [--update-wiki] [--wiki-file <file>]
 */

const fs = require('fs');
const path = require('path');

const START_MARKER = '<!-- MODULE_GRAPH_START -->';
const END_MARKER = '<!-- MODULE_GRAPH_END -->';
const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs', '.py', '.sh', '.bash',
  '.rs', '.go', '.java', '.kt', '.cs', '.php', '.rb', '.vue', '.svelte'
]);
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.turbo', '.cache', 'target', 'tmp', 'temp',
  'test-temp-ws', 'artifacts', 'demo-studio-output', 'vendor', 'Pods', 'bin'
]);

// Priority order: the first manifest found in a directory describes that module.
const MANIFEST_ORDER = ['package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod', 'manifest.json'];

const args = process.argv.slice(2);
let rootArg = '.';
let maxDepth = 3;
let outputFile = null;
let jsonFile = null;
let updateWiki = false;
let wikiFile = 'docs/wiki/01-architecture-overview.md';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root' || args[i] === '-r') {
    rootArg = args[++i];
  } else if (args[i] === '--max-depth' || args[i] === '-m') {
    maxDepth = Number.parseInt(args[++i], 10);
  } else if (args[i] === '--output' || args[i] === '-o') {
    outputFile = args[++i];
  } else if (args[i] === '--json' || args[i] === '-j') {
    jsonFile = args[++i];
  } else if (args[i] === '--update-wiki' || args[i] === '-u') {
    updateWiki = true;
  } else if (args[i] === '--wiki-file' || args[i] === '-w') {
    wikiFile = args[++i];
  } else if (args[i] === '--help' || args[i] === '-h') {
    console.log(`
Repository Module Topology Extractor
Usage:
  node extract-module-graph.cjs [options]

Options:
  --root, -r <dir>         Repository root to scan (default: current directory)
  --max-depth, -m <n>      Max directory depth for manifest discovery (default: 3)
  --output, -o <file>      Write the module graph markdown document to a file
  --json, -j <file>        Export the machine-readable module graph
  --update-wiki, -u        Patch the graph block into the wiki page
  --wiki-file, -w <file>   Wiki page to patch (default: docs/wiki/01-architecture-overview.md)
  --help, -h               Show this help message
    `);
    process.exit(0);
  }
}

if (!Number.isFinite(maxDepth) || maxDepth < 1) {
  console.error('❌ --max-depth must be a positive integer');
  process.exit(1);
}

const rootDir = path.resolve(process.cwd(), rootArg);
if (!fs.existsSync(rootDir)) {
  console.error(`❌ Root directory not found: ${rootDir}`);
  process.exit(1);
}
const resolvedWikiFile = path.resolve(rootDir, wikiFile);
const toPosix = value => value.replace(/\\/g, '/');

console.log(`🕸️ [1/3] Discovering module manifests under: ${toPosix(path.relative(process.cwd(), rootDir)) || '.'}`);

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (_) {
    return null;
  }
}

function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function tomlSection(content, section) {
  const lines = content.split(/\r?\n/);
  const values = new Map();
  let active = false;
  for (const line of lines) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (header) {
      active = header[1].trim() === section;
      continue;
    }
    if (!active) continue;
    const pair = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/);
    if (pair) values.set(pair[1], pair[2]);
  }
  return values;
}

function unquote(value) {
  const trimmed = String(value || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeName(name) {
  return String(name || '').toLowerCase().replace(/_/g, '-');
}

function parseDependencyName(spec) {
  // "requests>=2.0", "@scope/pkg@1.2.3", "pkg[extra]==1.0" -> bare name
  const cleaned = String(spec).trim().replace(/^!/, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('@')) {
    const slash = cleaned.indexOf('/');
    if (slash === -1) return cleaned;
    const rest = cleaned.slice(slash + 1);
    const at = rest.search(/[@<>=!~[\s;]/);
    return at === -1 ? cleaned : cleaned.slice(0, slash + 1 + at);
  }
  const cut = cleaned.search(/[@<>=!~[\s;]/);
  return cut === -1 ? cleaned : cleaned.slice(0, cut);
}

/**
 * Each reader returns { name, version, deps: [{ name, range, kind }] } or null
 * when the manifest does not describe a real module.
 */
const MANIFEST_READERS = {
  'package.json'(dir, file) {
    const manifest = readJson(file);
    if (!manifest) return null;
    const deps = [];
    const collect = (bucket, kind) => {
      for (const [name, range] of Object.entries(bucket || {})) {
        deps.push({ name, range: String(range), kind });
      }
    };
    collect(manifest.dependencies, 'runtime');
    collect(manifest.devDependencies, 'development');
    collect(manifest.peerDependencies, 'peer');
    return {
      name: manifest.name || path.basename(dir),
      version: manifest.version || '',
      deps
    };
  },

  'Cargo.toml'(dir, file) {
    const content = readText(file);
    if (!content) return null;
    const pkg = tomlSection(content, 'package');
    if (!pkg.has('name')) return null;
    const deps = [];
    for (const [section, kind] of [['dependencies', 'runtime'], ['dev-dependencies', 'development'], ['build-dependencies', 'build']]) {
      for (const [name, value] of tomlSection(content, section)) {
        deps.push({ name: unquote(name), range: String(value).trim(), kind });
      }
    }
    return { name: unquote(pkg.get('name')), version: unquote(pkg.get('version') || ''), deps };
  },

  'pyproject.toml'(dir, file) {
    const content = readText(file);
    if (!content) return null;
    const project = tomlSection(content, 'project');
    if (!project.has('name')) return null;
    const deps = [];
    const arrayText = content.match(/^dependencies\s*=\s*\[([\s\S]*?)\]/m);
    if (arrayText) {
      for (const spec of arrayText[1].split(',')) {
        const name = parseDependencyName(unquote(spec.trim()));
        if (name) deps.push({ name, range: '', kind: 'runtime' });
      }
    }
    return { name: unquote(project.get('name')), version: unquote(project.get('version') || ''), deps };
  },

  'go.mod'(dir, file) {
    const content = readText(file);
    if (!content) return null;
    const moduleMatch = content.match(/^module\s+(\S+)/m);
    if (!moduleMatch) return null;
    const deps = [];
    const requires = content.matchAll(/^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z]{2,}\/\S+)\s+v\S+/gim);
    for (const match of requires) {
      deps.push({ name: match[1], range: '', kind: 'runtime' });
    }
    return { name: moduleMatch[1].trim(), version: '', deps };
  },

  'manifest.json'(dir, file) {
    const manifest = readJson(file);
    if (!manifest || !manifest.manifest_version || !manifest.name) return null;
    return { name: manifest.name, version: manifest.version || '', deps: [] };
  }
};

function discover(dir, depth, found) {
  if (depth > maxDepth) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }

  for (const manifestName of MANIFEST_ORDER) {
    const candidate = path.join(dir, manifestName);
    if (!fs.existsSync(candidate)) continue;
    const reader = MANIFEST_READERS[manifestName];
    const parsed = reader(dir, candidate);
    if (parsed) {
      found.push({
        dir,
        path: toPosix(path.relative(rootDir, dir)) || '.',
        manifest: manifestName,
        ...parsed
      });
      break;
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.tmp')) continue;
    discover(path.join(dir, entry.name), depth + 1, found);
  }
}

const modules = [];
discover(rootDir, 0, modules);
modules.sort((a, b) => a.path.localeCompare(b.path));

const byDir = new Map(modules.map(module => [path.resolve(module.dir), module]));
const moduleByPath = new Map(modules.map(module => [module.path, module]));
const nameCounts = new Map();
for (const module of modules) {
  const key = normalizeName(module.name);
  nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
}
const byName = new Map();
for (const module of modules) {
  const key = normalizeName(module.name);
  if (!byName.has(key)) byName.set(key, []);
  byName.get(key).push(module);
}

// A crate and a package can legitimately share a name (for example a Cargo
// crate inside a Node package). Only the directory path is a unique identity.
function displayName(module) {
  const key = normalizeName(module.name);
  if ((nameCounts.get(key) || 0) > 1 && module.path !== '.') {
    return `${module.name} (${module.path})`;
  }
  if ((nameCounts.get(key) || 0) > 1) {
    return `${module.name} (root)`;
  }
  return module.name;
}

const KIND_BY_MANIFEST = {
  'package.json': 'node',
  'Cargo.toml': 'rust',
  'pyproject.toml': 'python',
  'go.mod': 'go',
  'manifest.json': 'browser-extension'
};

function resolveRustPathDependency(module, value) {
  const pathMatch = String(value).match(/path\s*=\s*"([^"]+)"/);
  if (!pathMatch) return null;
  const resolved = path.resolve(module.dir, pathMatch[1]);
  return byDir.get(resolved) || null;
}

const edges = [];
for (const module of modules) {
  for (const dep of module.deps) {
    const named = byName.get(normalizeName(dep.name));
    const target =
      (named && named.length === 1 && named[0]) ||
      (module.manifest === 'Cargo.toml' ? resolveRustPathDependency(module, dep.range) : null);
    if (!target || target === module) continue;
    edges.push({ from: module.path, to: target.path, kind: dep.kind });
  }
}

// Deduplicate: a package listed in both dependencies and peerDependencies must
// not produce two arrows in the diagram.
const edgeKeys = new Set();
const uniqueEdges = [];
for (const edge of edges) {
  const key = `${edge.from}->${edge.to}:${edge.kind === 'development' ? 'dev' : 'runtime'}`;
  if (edgeKeys.has(key)) continue;
  edgeKeys.add(key);
  uniqueEdges.push(edge);
}
uniqueEdges.sort((a, b) => `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`));

function classify(module) {
  if (module.path === '.') return 'root';
  const top = module.path.split('/')[0];
  if (top === 'apps') return 'app';
  if (top === 'packages' || top === 'libs' || top === 'internal') return 'library';
  if (top === 'integrations' || top === 'tools' || top === 'scripts' || top === 'plugins') return 'tooling';
  if (KIND_BY_MANIFEST[module.manifest] === 'browser-extension') return 'app';
  return 'module';
}

function countTree(dir) {
  let files = 0;
  let codeFiles = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.tmp')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      files += 1;
      if (CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) codeFiles += 1;
      try {
        bytes += fs.statSync(full).size;
      } catch (_) {
        // File vanished between listing and stat; keep the inventory running.
      }
    }
  }
  return { files, codeFiles, bytes };
}

function nodeId(name) {
  return `m_${String(name).replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function escapeCell(value) {
  return String(value || '').replace(/\|/g, '\\|').trim() || '—';
}

const lines = [];
lines.push(START_MARKER);
lines.push('## Module Topology');
lines.push('');
lines.push(
  'Auto-generated from build manifests — **do not edit by hand**. Regenerate with ' +
  '`node .agents/skills/codebase-wiki-generator/scripts/extract-module-graph.cjs --update-wiki`.'
);
lines.push('');
lines.push(
  `Discovered **${modules.length} module(s)** across ${new Set(modules.map(module => KIND_BY_MANIFEST[module.manifest] || module.manifest)).size} ` +
  `stack(s) and **${uniqueEdges.length} internal dependency edge(s)** at scan depth ${maxDepth}. ` +
  'Arrows point from a dependent module to the module it consumes.'
);
lines.push('');

if (uniqueEdges.length > 0) {
  lines.push('```mermaid');
  lines.push('graph TD');
  lines.push('    classDef root fill:#1e293b,stroke:#38bdf8,stroke-width:2px,color:#fff;');
  lines.push('    classDef app fill:#0f172a,stroke:#818cf8,stroke-width:2px,color:#fff;');
  lines.push('    classDef library fill:#111827,stroke:#34d399,stroke-width:2px,color:#fff;');
  lines.push('    classDef tooling fill:#1f2937,stroke:#fbbf24,stroke-width:2px,color:#fff;');
  lines.push('    classDef module fill:#334155,stroke:#cbd5f5,stroke-width:2px,color:#fff;');

  const classOf = { root: 'root', app: 'app', library: 'library', tooling: 'tooling', module: 'module' };
  for (const module of modules) {
    lines.push(`    ${nodeId(module.path)}["${displayName(module)}"]:::${classOf[classify(module)]}`);
  }
  for (const edge of uniqueEdges) {
    const arrow = edge.kind === 'runtime' ? '-->' : '-.->';
    lines.push(`    ${nodeId(edge.from)} ${arrow} ${nodeId(edge.to)}`);
  }
  lines.push('```');
  lines.push('');
  lines.push('Solid arrows are runtime dependencies; dotted arrows are development-only dependencies.');
  lines.push('');
}

lines.push('## Module Inventory');
lines.push('');
lines.push('| Module | Stack | Version | Path | Runtime Deps | Dev Deps |');
lines.push('|:---|:---|:---|:---|:---|:---|');
for (const module of modules) {
  const runtimeDeps = uniqueEdges.filter(edge => edge.from === module.path && edge.kind === 'runtime').length;
  const devDeps = uniqueEdges.filter(edge => edge.from === module.path && edge.kind === 'development').length;
  lines.push(
    `| \`${displayName(module)}\` | ${KIND_BY_MANIFEST[module.manifest] || module.manifest} | ${escapeCell(module.version)} | ` +
    `\`${escapeCell(module.path)}\` | ${runtimeDeps} | ${devDeps} |`
  );
}
lines.push('');

lines.push('## Top-Level Directory Code Mass');
lines.push('');
lines.push(
  'Code mass is measured by footprint, not by intent: a large number is a hint that the area ' +
  'deserves deeper wiki coverage, not proof that it is architecturally important.'
);
lines.push('');
lines.push('| Directory | Files | Code Files | Size (MB) | Code Files per 100 Files |');
lines.push('|:---|:---|:---|:---|:---|');

const topLevelStats = [];
for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
  if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
  const stats = countTree(path.join(rootDir, entry.name));
  if (stats.files === 0) continue;
  topLevelStats.push({ name: entry.name, ...stats });
}
topLevelStats.sort((a, b) => b.codeFiles - a.codeFiles || a.name.localeCompare(b.name));
for (const stats of topLevelStats.slice(0, 20)) {
  const density = stats.files > 0 ? Math.round((stats.codeFiles / stats.files) * 100) : 0;
  lines.push(
    `| \`${stats.name}/\` | ${stats.files} | ${stats.codeFiles} | ${(stats.bytes / 1024 / 1024).toFixed(2)} | ${density} |`
  );
}
lines.push('');
lines.push(END_MARKER);

const block = lines.join('\n');

if (jsonFile) {
  const resolvedJson = path.resolve(rootDir, jsonFile);
  fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
  fs.writeFileSync(
    resolvedJson,
    `${JSON.stringify({ modules, edges: uniqueEdges, topLevelStats }, null, 2)}\n`,
    'utf8'
  );
  console.log(`   💾 Exported module graph JSON: ${toPosix(jsonFile)}`);
}

if (outputFile) {
  const resolvedOutput = path.resolve(rootDir, outputFile);
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  fs.writeFileSync(resolvedOutput, `${block}\n`, 'utf8');
  console.log(`   💾 Wrote module graph document: ${toPosix(outputFile)}`);
}

if (updateWiki) {
  fs.mkdirSync(path.dirname(resolvedWikiFile), { recursive: true });
  let content = fs.existsSync(resolvedWikiFile) ? fs.readFileSync(resolvedWikiFile, 'utf8') : '';
  const startIndex = content.indexOf(START_MARKER);
  const endIndex = content.indexOf(END_MARKER);

  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    content = `${content.slice(0, startIndex)}${block}${content.slice(endIndex + END_MARKER.length)}`;
  } else if (content.trim()) {
    content = `${content.trimEnd()}\n\n${block}\n`;
  } else {
    content = `${block}\n`;
  }

  fs.writeFileSync(resolvedWikiFile, content, 'utf8');
  console.log(`   ✅ Patched module topology into ${toPosix(path.relative(rootDir, resolvedWikiFile))}`);
}

console.log(`\n📊 [2/3] Module graph summary:`);
console.log(`   - Modules            : ${modules.length}`);
console.log(`   - Internal edges     : ${uniqueEdges.length}`);
const counts = modules.reduce((acc, module) => {
  const type = KIND_BY_MANIFEST[module.manifest] || module.manifest;
  acc[type] = (acc[type] || 0) + 1;
  return acc;
}, {});
console.log(`   - By stack           : ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ')}`);

if (!updateWiki && !outputFile && !jsonFile) {
  console.log('\nℹ️ Dry run only. Add --update-wiki, --output, or --json to write output.');
}

console.log('\n🎉 [3/3] Module topology extraction complete.');
