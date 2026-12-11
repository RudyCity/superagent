// Lighthouse audit for the showcase over a local HTTP server.
// Copied into a temp fixture by scripts/lighthouse-audit.mjs.
// Usage: node lighthouse-runner.mjs <references-dir> <fixture-dir>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const referencesDir = process.argv[2];
const fixtureDir = process.argv[3];
if (!referencesDir || !fixtureDir) {
  console.error('usage: node lighthouse-runner.mjs <references-dir> <fixture-dir>');
  process.exit(2);
}

const candidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const chromePath = candidates.find((candidate) => fs.existsSync(candidate));
if (!chromePath) {
  console.error('no Chrome/Edge executable found (set CHROME_PATH)');
  process.exit(2);
}

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  const filePath = path.join(referencesDir, urlPath === '/' ? 'examples/r-ui-showcase.html' : urlPath);
  if (!filePath.startsWith(referencesDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/examples/r-ui-showcase.html`;
const reportPath = path.join(fixtureDir, 'lighthouse-report.json');
const cliCandidates = [
  path.join(fixtureDir, 'node_modules', 'lighthouse', 'cli', 'index.js'),
  path.join(fixtureDir, 'node_modules', 'lighthouse', 'cli.js'),
];
const cliPath = cliCandidates.find((candidate) => fs.existsSync(candidate)) || cliCandidates[0];

let fails = 0;
try {
  // Async spawn is essential: this process also hosts the HTTP server
  // Lighthouse navigates to — a sync spawn would freeze the event loop
  // and starve the page load (observed: "Target closed" on navigate).
  const runLighthouse = async (categories, outputPath) => {
    fs.rmSync(outputPath, { force: true });
    const status = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          cliPath,
          url,
          `--only-categories=${categories}`,
          '--output=json',
          `--output-path=${outputPath}`,
          `--chrome-path=${chromePath}`,
          '--chrome-flags=--headless --disable-gpu --no-sandbox',
          '--quiet',
        ],
        { stdio: 'inherit' },
      );
      child.on('error', () => resolve(1));
      child.on('close', (code) => resolve(code ?? 1));
    });
    if (status !== 0 || !fs.existsSync(outputPath)) return null;
    return JSON.parse(fs.readFileSync(outputPath, 'utf8'));
  };

  const report = await runLighthouse('accessibility,best-practices,seo', reportPath);
  if (!report) {
    console.error('lighthouse CLI failed to produce a report');
    server.close();
    process.exit(1);
  }
  for (const categoryId of ['accessibility', 'best-practices', 'seo']) {
    const category = report.categories[categoryId];
    const score = category ? Math.round(category.score * 100) : 0;
    const failedAudits = (category?.auditRefs || [])
      .map((ref) => report.audits[ref.id])
      .filter((audit) => audit && audit.score !== null && audit.score < 1 && audit.scoreDisplayMode !== 'notApplicable' && audit.scoreDisplayMode !== 'informative' && audit.scoreDisplayMode !== 'manual');
    console.log(`${score === 100 && !failedAudits.length ? 'PASS' : 'FAIL'}  Lighthouse ${categoryId}: ${score} (${failedAudits.length} failing audits)`);
    for (const audit of failedAudits.slice(0, 8)) console.log(`  - ${audit.id}: ${audit.title}`);
    if (score !== 100 || failedAudits.length) fails += 1;
  }

  // Performance is simulated-throttling dependent and varies run to run
  // (observed single-run range 84-96 on an unchanged page), so it gates
  // on the median of three runs against a conservative floor, plus zero
  // CLS in every run, rather than one noisy sample against an exact score.
  const perfScores = [];
  let clsAllPerfect = true;
  for (let i = 1; i <= 3; i += 1) {
    const perfReport = await runLighthouse('performance', path.join(fixtureDir, `lighthouse-perf-${i}.json`));
    if (!perfReport) {
      console.log(`FAIL  Lighthouse performance run ${i}: CLI failed`);
      clsAllPerfect = false;
      continue;
    }
    perfScores.push(Math.round((perfReport.categories.performance?.score || 0) * 100));
    if (perfReport.audits['cumulative-layout-shift']?.score !== 1) clsAllPerfect = false;
  }
  const sorted = [...perfScores].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const perfOk = sorted.length === 3 && median >= 80 && clsAllPerfect;
  console.log(
    `${perfOk ? 'PASS' : 'FAIL'}  Lighthouse performance: median ${median} of [${perfScores.join(', ')}] (floor 80, CLS perfect in all runs: ${clsAllPerfect})`,
  );
  if (!perfOk) fails += 1;
} finally {
  server.close();
}
console.log(`\nLighthouse failures: ${fails}`);
process.exit(fails ? 1 : 0);
