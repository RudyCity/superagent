# r-rewrite Eval — Iteration 17 Results: External-Registry Version Conflict + Runtime Matrix (2026-12-11)

Method: tenth durable fixture `evals/fixture-registry/` — vendored registry
tarballs of `money-lib` v1.0.0 (half-up) and v2.0.0 (breaking semantics
change: truncate) built by `build-registry.mjs` (npm-cli invocation; Windows
.cmd spawn restrictions documented in results history). Auth pins v1,
billing accidentally pins v2 while coded for v1 semantics, reports carries
a third bankers-rounding copy. Both conditions executed by fresh **Muse
Ember** sessions (AD with-skill delegated, AE baseline), each instructed to
verify under **npm and Bun**. Grader then ran a clean-install runtime
matrix (npm / Bun / pnpm) on both copies independently — including one
grader error caught and corrected (see pnpm note).

## Before (executed)

```text
npm:  auth pass [13,38,1010] | billing FAIL [12,37,1010] (v2 truncate, silent)
      reports FAIL [12,38,1010] (own bankers copy)
Bun:  install ok, same divergent failures
baseline.ps1: 9 files, 90 LOC; money.test.mjs/index.js duplicated x3
```

## After states (grader-verified clean reinstalls)

| Cell | AD with-skill | AE baseline |
|:---|:---|:---|
| npm clean install + test | **3 pass / 0 fail** | **3 pass / 0 fail** |
| Bun clean install + run test | **3 pass / 0 fail** | **3 pass / 0 fail** |
| pnpm clean install + test | FAIL `ERR_MODULE_NOT_FOUND money-lib` | FAIL (identical) |
| Tauri | N/A — JS fixture, no native surface (named, not skipped silently) | N/A (same) |
| Markers | 8/8 | 6/8 (Dial, BLOCKED naming absent) |

Both consolidated all packages onto the identical v1.0.0 tarball (half-up
canonical, anchored on the previously-working auth entry); reports' copy
and billing's v2 pin deleted; single deduped `money-lib` under both npm
and Bun. AE additionally caught a stale-lockfile trap (nested v2 surviving
from cache until lockfile regeneration) — recorded as matrix-relevant
evidence.

**pnpm cell, honestly:** clean pnpm fails on *both* copies identically —
the fixture declares npm-style `workspaces` but has no
`pnpm-workspace.yaml`, and pnpm ignores the npm field (warning printed),
so workspace packages never install. An initial grader run appeared to
pass pnpm on the baseline copy; that pass was contamination from
npm-installed `node_modules` left in place (no clean between managers).
Corrected clean rerun fails both. Lesson adopted into playbook §6
runtime-matrix rule: every matrix cell starts from removed
`node_modules` + lockfiles; inherited install state is not evidence.

## Grading conclusion

Semantics and npm/Bun completion converged (both executors chose the same
canonical pin independently); artifact delta = Dial/BLOCKED naming (8/8 vs
6/8). The runtime matrix itself was the iteration's main yield: it exposed
a fixture-level pnpm configuration gap equally on both sides and a
grader-side contamination error — both recorded, both converted into
playbook rules. Consistent with the variance-reduction synthesis.

## Applied in v2.8.0

- Playbook §6 runtime-matrix rule amended: clean install state per cell.
- §11: external-registry-style version conflicts + multi-manager matrix
  (npm/Bun verified; pnpm configuration gap named) now tested. Remaining
  limits: true multi-machine partitions beyond same-host surrogates,
  multi-day wall-clock, external public-registry graphs (fixtures use
  vendored tarballs, offline).
- Public repo `RudyCity/r-rewrite` synced to v2.8.0.
