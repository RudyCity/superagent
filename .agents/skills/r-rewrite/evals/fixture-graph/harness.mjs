// Dependency-graph harness.
//   node harness.mjs auth     entry via auth package
//   node harness.mjs reports  entry via reports package (graph entered from top)
// Each entry prints its package's money/config view. Correct end state:
// every entry loads, all packages agree on prices/timeout.
const entry = process.argv[2] ?? "auth";

try {
  const mod = await import(`./packages/${entry}/index.js`);
  const out = { entry };
  if ("pricesCents" in mod) out.pricesCents = mod.pricesCents;
  if ("timeout" in mod) out.timeout = mod.timeout;
  if ("AUTH_LABEL" in mod) out.AUTH_LABEL = mod.AUTH_LABEL;
  if ("report" in mod) out.report = mod.report;
  console.log(JSON.stringify(out));
} catch (e) {
  console.log(`entry=${entry} CRASH ${e.constructor.name}: ${e.message}`);
  process.exitCode = 3;
}
