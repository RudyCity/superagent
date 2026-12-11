# r-rewrite Eval — Iteration 24 Results: Real Container Partition (Docker) (2026-12-11)

Method: fourteenth durable fixture `evals/fixture-container/` — two
**Docker containers** on a real bridge network (separate network
namespaces, container DNS, published host ports). Partition is a genuine
`docker network disconnect` (node B loses all network paths; local writes
via `docker exec` still succeed, exactly like a client on B's LAN). Heal =
`docker network connect`; the first gossip attempt happens *while still
disconnected* (dropped), then retries converge. Docker daemon was started
for this iteration (Desktop, server 29.9.2) after being found down.
Both conditions executed by fresh **Muse Ember** sessions (AR with-skill
delegated, AS baseline). Grader re-ran race sequentially per copy at
SKEW_B_MS ±60000 (image tag shared between copies, so sequential
build-per-copy reruns avoid cross-contamination; agents' parallel runs
were cross-checked against these).

## Before (executed)

```text
partition: nodeB disconnected from bridge network
heal attempts=5 droppedFirst=true converged=false
race union 24/60 both-visible 0/60 contended diverged converged=false
report.profile-from-B | null
baseline.ps1: 10 files, 284 LOC
```

## After (grader-verified, both copies, both skew signs)

```text
heal attempts=2 droppedFirst=true converged=true
race union 60/60 both-visible 60/60 contended A=B=<same> converged=true
report.profile-from-B | {"id":"ana","theme":"dark"}
```

| Metric | Before | AR with-skill | AS baseline |
|:---|---:|---:|---:|
| Union / both-visible | 24/60, 0/60 | **60/60, 60/60** | **60/60, 60/60** |
| Converged after real disconnect heal | false | true (attempt 2) | true (attempt 2) |
| Winner origin stable across skew | n/a | ✅ node B both signs | ✅ node B both signs |
| Profile cross-node read | null | visible | visible |
| Markers | — | 7/8 | 5/8 |

Honest nuance: the exact contended *writer index* (`B-w4-9` vs `B-w5-9`)
varies run-to-run because three writers on the same node race the contended
key locally (pre-existing harness property, also visible in BEFORE values);
what is invariant in every verified run is cross-node convergence and the
winning origin node. Both rewrites touch only `server.mjs` (+ AS client
causal sessions), use logical/versioned merge with no wall-clock ordering,
and recover from the dropped first gossip via anti-entropy retry.

## Applied in v3.5.0

- §11: real container network partition (disconnect/heal, separate
  namespaces) now tested. Remaining limit, precisely stated: **physical**
  multi-machine deployment (separate hosts, real WAN) — containers share
  one host kernel; everything short of that (processes, proxy, bus, VM,
  containers) has now been executed.
- Public repo `RudyCity/r-rewrite` synced to v3.5.0.
