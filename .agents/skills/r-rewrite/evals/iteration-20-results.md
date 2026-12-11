# r-rewrite Eval — Iteration 20 Results: Partitioning Proxy (Drop/Delay) + Skew (2026-12-11)

Method: twelfth durable fixture `evals/fixture-proxy/` — two node processes
that **cannot talk directly**: all traffic flows through `proxy.mjs`, which
enforces partition (sync paths blocked, local writes pass), then
heal-delayed (sync delayed 250ms, first 2 sync POSTs dropped), then clean.
Harness heal loop retries gossip (`GET /dump` + `POST /sync` through the
proxy) until convergence or 5 attempts; node B carries injected clock skew
(`SKEW_B_MS` ±60000). Both conditions executed by fresh **Muse Ember**
sessions (AJ with-skill delegated, AK baseline), explicitly instructed not
to weaken proxy semantics. Grader re-ran race on both copies at both skew
signs independently (≥5-run rule satisfied jointly by agent + grader runs).

## Before (executed)

```text
heal attempts=5 dropped=0 delayed=10 converged=false
race union 21-23/60 both-visible 0/60 contended diverged converged=false
report.profile-from-B | null
baseline.ps1: 10 files, 364 LOC, 0 tests
```

## After (grader-verified, both copies, both skew signs)

```text
heal attempts=2 dropped=2 delayed=6 converged=true
race union 60/60 both-visible 60/60 contended A="B-w5-9" B="B-w5-9" converged=true
report.profile-from-B | {"id":"ana","theme":"dark"}
```

| Metric | Before | AJ with-skill | AK baseline |
|:---|---:|---:|---:|
| Union / both-visible | ~22/60, 0/60 | **60/60, 60/60** | **60/60, 60/60** |
| Converged after drop+delay heal | false | true (attempt 2) | true (attempt 2) |
| Winner stable across ±60s skew | n/a (diverged) | ✅ `B-w5-9` | ✅ `B-w5-9` |
| Proxy untouched | — | hash-verified by agent | untouched |
| Markers | — | 7/8 | 1/8 (scan; execution strong) |

Both designs converge on logical/versioned merge without wall-clock
determinism (AJ: logical-stamp multi-value register + synchronous join;
AK: version-vector deterministic resolution), and both recover from the
proxy's dropped first syncs via retry at attempt 2 — the transport loss is
absorbed by gossip idempotence, exactly the property the fixture exists to
prove. Artifact delta again favors with-skill (7/8 vs 1/8 by keyword scan;
AK's execution/verification depth was high — 12/12 claimed runs — but its
report carries almost none of the gate/Kill List/proof vocabulary).

## Grading conclusion

Partition-through-proxy semantics converge under both conditions,
skew-invariance holds for both (and both pick the same winner this time).
Measured delta = artifact discipline only. Consistent with the §11
variance-reduction synthesis across all 20 iterations.

## Applied in v3.1.0

- §11: partitioning-proxy surrogate (blocked/delayed/dropped inter-node
  traffic, retry-to-converge) now tested. Remaining limits: true
  multi-machine deployments (different hosts/networks — fixture nodes are
  same-host processes behind a proxy, labeled), multi-day wall-clock.
- Public repo `RudyCity/r-rewrite` synced to v3.1.0.
