# r-rewrite Eval — Iteration 19 Results: External Public Registry (2026-12-11)

Method: eleventh durable fixture `evals/fixture-public/` — two consumers of
the **real npm registry** (registry.npmjs.org, default, no overrides):
consumer-a pins `uuid@9.0.1` with named ESM import (works); consumer-b
carries a loose `>=9.0.0` range written for the v9 default-import style, so
registry negotiation resolves the newest major (uuid@14.0.3 at run time)
whose ESM surface has no default export — install succeeds, test crashes.
Both conditions executed by fresh **Muse Ember** sessions (AH with-skill
delegated, AI baseline). Grader re-ran the harness (clean install per
consumer from the public registry) on both final copies.

Fixture-design correction during setup (recorded): the first consumer-a
draft used a default import and also failed — uuid@9 is named-exports-only
under Node ESM. The anchor consumer was fixed to the named import (the
style that genuinely works on the pinned version) before baselining, so
BEFORE divergence isolates the version-negotiation defect, not a fixture bug.

## Before (executed against the public registry)

```text
consumer-a resolved uuid@9.0.1 test=PASS
consumer-b resolved uuid@14.0.3 test=FAIL
baseline.ps1: 5 files, 61 LOC, 2 test files
```

## After (grader-verified, harness clean-installs from registry.npmjs.org)

```text
consumer-a resolved uuid@9.0.1 test=PASS
consumer-b resolved uuid@9.0.1 test=PASS
```

| Metric | Before | AH with-skill | AI baseline |
|:---|---:|---:|---:|
| Resolved versions | 9.0.1 ≠ 14.0.3 | **9.0.1 = 9.0.1** | **9.0.1 = 9.0.1** |
| Tests pass | 1/2 | **2/2** | **2/2** |
| Range discipline | loose `>=9.0.0` | exact pin, declared | exact pin |
| Bun clean leg | divergent fail | PASS @9.0.1 | PASS @9.0.1 |
| Markers | — | 8/8 | 7/8 |

Both executors independently chose the same canonical contract (exact pin
9.0.1 + named `{ v4 }` import, loose range and default-import deleted, no
shim). Convergence again — with the artifact delta reduced to BLOCKED
naming (8/8 vs 7/8), consistent with the variance-reduction synthesis.

## Applied in v3.0.0

- §11: external **public** registry leg now tested end-to-end (real
  negotiation against registry.npmjs.org, clean installs). Remaining
  limits: true multi-machine partitions beyond same-host surrogates, and
  multi-day wall-clock duration. These two now stand alone as the recorded
  unclosed limits; everything else in the original limit list has been
  closed by executed iterations 3–19.
- Public repo `RudyCity/r-rewrite` synced to v3.0.0.
