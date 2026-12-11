# r-rewrite Eval — Iteration 13 Results: Partitioned Two-Node Replication (2026-12-11)

Method: seventh durable fixture `evals/fixture-partition/` — two server
processes with **node-local whole-file DBs, no replication**. Harness phase 1
(partition): writers 0–2 → node A, writers 3–5 → node B, each writing 10
distinct keys + repeatedly overwriting one contended key with node-specific
values. Phase 2 (heal): gossip via `GET /dump` + `POST /sync` both ways.
Both conditions executed by fresh **Muse Ember** sessions (with-skill
delegated per user direction, run V; baseline fix-it, run W). Grader re-ran
`race` twice on each final copy; metrics below are grader-verified minima.

Honest surrogate label: same-host processes with separate dirs simulate
node-local storage + partition; true multi-machine adds network partitions,
clock skew, and partial-failure modes this fixture does not claim.

## Before (executed)

```text
heal sync A->B=false B->A=false
race union 21/60 both-visible 0/60 contended A="A-w2-9" B="B-w5-9" converged=false
report.profile-from-B | null
baseline.ps1: 9 files, 256 LOC, 0 tests
```

## With-skill (run V, Ember delegated)

`server.mjs` rewritten only (harness/client/features byte-identical):
per-key versioned entries `{key,value,clock,node}` persisted per node,
deterministic LWW merge `max(clock,node,value)`, heal endpoints
`GET /dump` + `POST /sync`. Evidence: 5/5 race runs at union 60/60,
both-visible 60/60, converged, profile-from-B visible; characterization
parity, reverse-order/idempotence, restart persistence checks PASS.
Grader re-run ×2: identical (winner `A-w2-9` both nodes).

## Baseline (run W, Ember, no skill)

Also converged: in-memory state + mutex-serialized mutations + atomic
persistence, gossip with hybrid-logical `(t,c,nodeId)` LWW stamps,
`server.mjs` only, client/features/harness unchanged. Evidence: 7-run
stability claimed; grader re-run ×2: union 60/60, both-visible 60/60,
converged (winner `B-w5-9` — different deterministic tie-break, equally
valid as a declared contract), profile-from-B visible. Extra verification
(reverse heal, idempotent re-sync, falsy values, restart) noted.
Structural-marker scan: 0/8 by keyword (execution depth high; artifact
vocabulary absent) vs with-skill 7/8.

| Metric (grader re-run) | Before | V with-skill | W baseline |
|:---|---:|---:|---:|
| Union survivors | 21/60 | **60/60** | **60/60** |
| Both-visible | 0/60 | **60/60** | **60/60** |
| Contended converged | false | true (`A-w2-9`) | true (`B-w5-9`) |
| Profile-from-B | null | visible | visible |

## Grading conclusion

Replication semantics converged under both conditions (deterministic
winner differs by declared rule — convergence, not the specific winner, is
the correctness property). The with-skill delta in this iteration is again
artifact discipline (gate/Kill List/characterization/proof/rollback record:
7/8 vs 0/8 by scan) rather than outcome. Consistent with the §11 synthesis.

## Applied in v2.4.0

- §11: partitioned two-node replication (surrogate) tested; remaining
  limits: true multi-machine partitions/clock skew beyond same-host
  surrogate, multi-day wall-clock, production dependency graphs.
