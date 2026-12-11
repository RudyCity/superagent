# r-rewrite Eval — Iteration 15 Results: Production Dependency Graph (2026-12-11)

Method: ninth durable fixture `evals/fixture-graph/` — a mini monorepo:
three packages (auth/billing/reports), each carrying its own copies of
`money.js` (half-up vs truncate vs bankers rounding) and `config.js`
(timeout 30s vs 5000ms vs 3000ms?), plus a circular auth↔billing import
that crashes (TDZ `ReferenceError`) unless the graph is entered via auth.
Both conditions executed by fresh **Muse Ember** sessions (Z with-skill
delegated, AA baseline). Grader re-ran all three harness entries on both
final copies independently.

## Before (executed)

```text
entry=auth     {"pricesCents":[13,38,1010],"timeout":{"value":30,"unit":"s"},...}   (works)
entry=billing  CRASH ReferenceError: Cannot access 'planName' before initialization
entry=reports  CRASH ReferenceError: Cannot access 'planName' before initialization
baseline.ps1: 10 files, 83 LOC; money.js x3, config.js x3, index.js x3 duplicate signal
```

## After (grader-verified on both copies)

All three entries exit 0 with **byte-identical canonical output** on both
copies: `pricesCents [13,38,1010]`, `timeout {30,"s"}` (anchor: the
previously-working auth entry's semantics, chosen independently by both
runs), `plan-for-Ana` everywhere. Cycles: 0 (shared kernel + leaf identity
modules). Deleted duplicate files: 6 (3× money, 3× config).

| Metric | Before | Z with-skill | AA baseline |
|:---|---:|---:|---:|
| Entries passing | 1/3 | **3/3** | **3/3** |
| money/config implementations | 3+3 | 1+1 | 1+1 |
| Circular edges | 1 cycle | 0 (DAG) | 0 (DAG) |
| Cross-package price agreement | divergent | identical | identical |
| Structural markers | — | **8/8** | **7/8** |

## Grading conclusion

Full convergence this iteration, including artifacts (AA report carries
gate/baseline/Kill List/proof table/rollback/targets by scan; only the
literal BLOCKED marker absent). The remaining with-skill edge is formal:
gate verdict and dial recorded before building, canonical semantics
declared as a decision (anchor = previously-working entry) rather than
emerging implicitly. Consistent with the §11 variance-reduction synthesis:
the floor is now reached unaided by strong executions, and guaranteed by
construction with the skill.

## Applied in v2.6.0

- §11: dependency-graph scale (multi-package, entry-order-dependent
  cycles, cross-package semantic divergence) now tested end-to-end.
  Honest remaining limits: real package managers/build tooling (fixtures
  are dependency-free ESM dirs, labeled), true multi-machine partitions,
  multi-day wall-clock.
