# r-rewrite Eval — Iteration 14 Results: Partition + Clock Skew + Dropped Heal (2026-12-11)

Method: eighth durable fixture `evals/fixture-skew/` — two server processes
with node-local stores, partition-phase divergent writes (incl. one
contended key written on both sides), then a heal phase where the **first
A→B gossip attempt is dropped** (simulated message loss; harness retries).
Node B runs under configurable clock skew (`SKEW_B_MS`): the falsifiable
property is **skew-invariance** — the contended winner must be identical at
skew +60s and −60s. A wall-clock LWW merge flips its winner with the skew
sign; logical-clock/causal merges do not. Both conditions executed by fresh
**Muse Ember** sessions (X with-skill delegated, Y baseline). Grader
re-ran race on both copies at both skew signs independently.

Honest surrogate label: same-host processes; skew is injected into server
process env, partition/drop are harness-simulated. True WAN partitions,
partial failures mid-sync, and real clock drift remain untested.

## Before (executed, both skews)

```text
heal dropped=1 converged=false
race skewB=60000  union 22/60 both-visible 0/60 contended A="A-w2-9" B="B-w5-9" converged=false
race skewB=-60000 union 21/60 both-visible 0/60 contended A="A-w2-9" B="B-w5-9" converged=false
report.profile-from-B | null
baseline.ps1: 9 files, 273 LOC, 0 tests
```

## Grader-verified after states

| Run | skew +60000 | skew −60000 | Winner stable? |
|:---|:---|:---|:---:|
| X with-skill | union 60/60, both 60/60, converged, winner `A-w2-9` | identical | ✅ |
| Y baseline | union 60/60, both 60/60, converged, winner `A-w0-9` | identical | ✅ |

Both designs avoid wall-clock in merge (X: logical `(seq,origin,value)`
max-merge; Y: multi-value register with causal supersession then fixed
total order (origin,canonical,id)). Profile-from-B visible in all runs;
dropped first heal recovered by retry in both. X additionally caught and
fixed a subtle harness-interaction bug (one-way heal exiting before the
dropped A→B retry lands: first build 30/60 → redesigned origin priority →
60/60) — reported transparently. Markers: X 7/8; Y 0/8 by keyword scan
(execution/verification depth high — 7-run stability claim + extra probes —
but artifact vocabulary absent; regex limits noted).

## Grading conclusion

Skew-invariance held under both conditions with different deterministic
rules (winner differs by declared contract, as in iteration 13). The
with-skill delta again concentrates in artifact discipline (7/8 vs 0/8
scan) and in the recorded first-build failure + redesign — the process
evidence a proof table exists to capture. Semantics: converged.

## Applied in v2.5.0

- §11: partition+skew+drop surrogate tested (skew-invariance verified by
  grader at both signs). Remaining limits: true multi-machine network
  partitions/partial failure, multi-day wall-clock, production dependency
  graphs.
