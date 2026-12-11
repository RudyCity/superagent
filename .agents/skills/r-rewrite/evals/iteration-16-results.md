# r-rewrite Eval — Iteration 16 Results: Real npm Workspace (2026-12-11)

Method: ninth durable fixture `evals/fixture-workspace/` — a real npm
workspaces monorepo (root `workspaces` field, per-package `build` scripts,
per-package `node:test` suites run by a root runner, cross-package imports
by package name through `node_modules` symlinks). Defects: duplicated
`money.js`/`config.js` per package with divergent semantics (half-up /
truncate / bankers; timeout 30s / 5000ms / 3000ms?) and a circular
auth↔billing workspace dependency that crashes (TDZ) depending on entry
order. Both conditions executed by fresh **Muse Ember** sessions
(AB with-skill delegated, AC baseline). Grader verified independently:
clean `node_modules` removal + `npm install --no-audit --no-fund` +
`npm run build` + `npm test` on both final copies.

Process note (recorded): the first fixture draft used the pnpm-style
`workspace:*` protocol; npm 11 rejects it (`EUNSUPPORTEDPROTOCOL`) — npm
links workspace packages by ordinary semver range (`*` matching the local
version). Fixed before baselining; documented here because the next
fixture author will hit the same wall.

## Before (executed)

```text
npm install        → links 3 workspace packages        ✓
npm run build      → FAILS (reports build TDZ crash)   ✗
npm test           → auth PASS, billing FAIL, reports FAIL (import TDZ)
baseline.ps1: 16 files, 141 LOC; money/config/index/build duplicated x3
```

## After (grader-verified on both copies)

```text
npm install (clean) → added 4 packages (3 ws + kernel where present)
npm run build       → exit 0, all packages built (both copies)
npm test            → pass 3, fail 0 (both copies, grader re-run)
```

| Metric | Before | AB with-skill | AC baseline |
|:---|---:|---:|---:|
| Build exit | fail (TDZ) | **0 (3/3)** | **0 (3/3)** |
| Tests | 1 pass / 2 fail | **3/0** | **3/0** |
| money/config impls | 3+3 divergent | 1+1 canonical | 1+1 canonical |
| Dependency cycle | auth↔billing | 0 (all → kernel) | 0 (DAG) |
| Canonical semantics | — | half-up `[13,38,1010]`, 30s | identical choice |
| Structural markers | — | **8/8** | **8/8** |

## Grading conclusion

Complete convergence — semantics, completion, **and** artifact vocabulary
(8/8 vs 8/8 by scan; AC's report carries gate/Kill List/characterization/
proof/rollback/dial/BLOCKED/targets). Measured delta this iteration ≈ 0.
This is the variance-reduction synthesis confirmed from the other side:
with strong executors and explicit "do it properly" framing, the floor the
skill guarantees is reached unaided; the skill's value is making that
outcome reproducible by construction rather than by executor luck
(iterations 4–6 show the counterfactual).

## Applied in v2.7.0

- §11: real package-manager workspace + build/test harness now tested.
  Remaining limits: external-registry dependency graphs (fixtures use only
  workspace-local deps, offline), true multi-machine partitions beyond
  same-host surrogates, multi-day wall-clock duration.
- Public repo `RudyCity/r-rewrite` synced to v2.7.0.
