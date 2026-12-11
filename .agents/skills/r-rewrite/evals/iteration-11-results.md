# r-rewrite Eval — Iteration 11 Results: Multi-Node Surrogate (2026-12-11)

Method: seventh durable fixture `evals/fixture-multinode/` — **two server
processes with separate data dirs** (multi-machine surrogate: each node owns
its whole-file JSON DB, no replication), 6 writer processes split across
nodes over real sockets. Honest surrogate label: both nodes share one host
filesystem here, standing in for shared-storage semantics; true multi-machine
adds network partitions/clock skew that this fixture does **not** claim.
With-skill executed by the primary agent on a copy; baseline by
`opencode/mimo-v2.6-flash-free` on its copy (run S). Evidence rule from
v2.1.0 applied: with-skill race run **5×** (minimum reported).

## Before (executed)

```text
race union 27/72 both-visible 0/72
report.profile-from-B | null        (seeded on A, invisible on B — divergent DBs)
baseline.ps1: 9 files, 230 LOC, 0 tests
```

Two compounding defects: intra-node RMW losses (as iteration 10) **and**
zero cross-node visibility (both-visible 0/72).

## With-skill execution (Dial 3, Parallel Build + Cutover)

- Gate (§2): YES — per-node silo databases are the structural root cause;
  no client-side patch can create consistency.
- Design: both nodes serve **one shared storage dir** of per-key files
  (temp-write + atomic rename, latency sleep retained). Namespaced routes
  `/kv/:ns/:key`; client/features rewired namespace-as-data. Declared:
  shared-dir = shared-backend surrogate; same-key LWW per key.
- Kill List: whole-file RMW handler, flat-key API, per-node DB files concept.

## After (executed, grader-verified 5/5 runs)

```text
race union 72/72 both-visible 72/72     ×5 consecutive runs (minimum = 72)
report.profile-from-B | {"id":"ana","theme":"dark"}
baseline.ps1: 9 files, 220 LOC; dead-ref sweep clean
```

| Target | Before | After (min of 5) | Verdict |
|:---|---:|---:|:---|
| Union survivors | 27/72 | **72/72** | ✓ |
| Both-visible (cross-node consistency) | 0/72 | **72/72** | ✓ |
| Profile seeded A read from B | null | visible | ✓ |
| Acknowledged-but-lost writes | 45+ | 0 | ✓ |

## Baseline comparison

- **Run S (MiMo Flash, no skill): CANCELLED by user** mid-run (instruction:
  "mimo di stop aja"). State confirmed `cancelled`; its copy is excluded
  from grading — recorded here so the cancellation is auditable, not silent.
- **Run T (Muse Ember — session model, no skill):** spawned at user
  direction ("kenapa gak kamu delegate muse ember aja") on a fresh copy
  (`eval-T-it11-ember-baseline.md`). This gives iteration 11 a strong-model
  baseline leg alongside the with-skill execution.

**Run T outcome (grader re-run verified):** converged with with-skill —
stateless nodes over one shared per-key atomic store (same architecture,
chosen independently), client/features/harness contracts unchanged,
`race union 72/72 both-visible 72/72` stable across 6/6 of its runs
(grader re-run: 72/72), honest topology caveat recorded by the agent itself
(shared fs in fixture = shared DB/volume in deployment). Markers: 6/8
(kill list, proof, rollback, dial, gate, targets present; characterization
lock and BLOCKED naming absent).

Grading synthesis for iteration 11: the strong-model baseline matched
execution semantics and completion at multi-node scale, consistent with
iterations 7–10. The skill's cross-iteration claim remains **variance
reduction** (raised reproducible floor), now also demonstrated irrelevant
to model strength in the other direction: delegation to the session model
(Muse Ember) without the skill still produced thin characterization/BLOCKED
discipline (6/8) where the with-skill record carries them by construction.

## §11 limit update (applied in v2.2.0)

Multi-node surrogate (two processes, shared-backend semantics) now tested;
strong-model (Muse Ember) baseline converged again (6/8 markers, 72/72);
weak-model leg cancelled by user and excluded. Remaining limits: true
multi-machine partitions/clock skew (surrogate caveat above), multi-day
duration, production dependency graphs.
