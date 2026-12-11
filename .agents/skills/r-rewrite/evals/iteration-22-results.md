# r-rewrite Eval — Iteration 22 Results: Store-and-Forward Partition Bus (2026-12-11)

Method: thirteenth durable fixture `evals/fixture-bus/` — two node processes
with **no direct communication path**: replication flows only through
message files in the peer's bus inbox (`bus/node<X>/inbox/msg-*.json`),
applied by polling. Partition phase = writers split across nodes with
divergent writes (incl. one contended key); heal phase = harness-triggered
`POST /gossip` rounds where the harness **deletes up to 2 queued message
files after attempt 1** (simulated in-transit loss), so convergence requires
full-state anti-entropy gossip, not one-shot deltas. Node B runs under
injected clock skew (`SKEW_B_MS` ±60000): the contended winner must be
skew-invariant. Both conditions executed by fresh **Muse Ember** sessions
(AN with-skill delegated, AO baseline). Docker was checked first and its
daemon is not running on this host (not started silently) — recorded as the
reason the strongest available surrogate is process+bus isolation on one
host, labeled as such. Grader re-ran race on both copies at both skew signs.

## Before (executed)

```text
heal attempts=5 dropped=0 converged=false
race union 21-33/60 both-visible 0/60 contended diverged converged=false
report.profile-from-B | null
baseline.ps1: 9 files, 283 LOC, 0 tests
(dropped=0 because legacy nodes never write message files — no gossip exists)
```

## After (grader-verified, both copies, both skew signs)

```text
heal attempts=2 dropped=2 converged=true
race union 60/60 both-visible 60/60 contended A="B-w5-9" B="B-w5-9" converged=true
report.profile-from-B | {"id":"ana","theme":"dark"}
```

| Metric | Before | AN with-skill | AO baseline |
|:---|---:|---:|---:|
| Union / both-visible | ~27/60, 0/60 | **60/60, 60/60** | **60/60, 60/60** |
| Converged after dropped heal msgs | false | true (attempt 2) | true (attempt 2) |
| Winner skew-invariant (±60s) | n/a | ✅ `B-w5-9` | ✅ `B-w5-9` |
| Intra-node lost updates | present (RMW) | eliminated (per-key atomic) | eliminated (mutex+atomic) |
| Markers | — | 8/8 | 0/8 (scan; execution strong) |

Both designs: full-state gossip messages over the bus, polling apply,
deterministic wall-clock-free merge (logical stamps / version vectors),
per-key atomic persistence. Dropped first-round messages are recovered by
the next anti-entropy round in both — the store-and-forward property the
fixture exists to prove. Delta = artifact discipline (8/8 vs 0/8 scan),
consistent with the variance-reduction synthesis.

## Applied in v3.3.0

- §11: store-and-forward partition bus (no direct node path, in-transit
  loss, retry-to-converge) now tested. Remaining limits: true
  multi-machine deployments (separate hosts/containers — Docker daemon
  unavailable on the dev host for this iteration, recorded), multi-day
  wall-clock duration.
- Public repo `RudyCity/r-rewrite` synced to v3.3.0.
