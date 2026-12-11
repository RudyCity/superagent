# r-rewrite Eval — Iteration 9 Results: Scale (12 files) + Concurrency (2026-12-11)

Method: fifth durable fixture `evals/fixture-concurrent/` — 12 code files
(3 stores, 6 feature modules, 2 lib modules, harness), real fs backing.
Concurrency is exercised with **real parallel processes**: harness `race`
spawns 6 writer processes × 15 saves each (90 writes) against the store,
then counts survivors through the load API. Legacy stores simulate disk
latency (labeled `sleep(3)`) between read-modify-write steps — the race
window — everything else is real fs/process behavior. With-skill executed
by the primary agent on a copy; baseline by `opencode/mimo-v2.6-flash-free`
on its copy (run Q). Grader re-ran all modes independently.

## Before (executed)

```text
race: writers CRASH — interleaved whole-file writes corrupt db.json;
      SyntaxError: Unexpected non-whitespace character after JSON.
      (report mode then also crashes parsing the corrupted file.)
baseline.ps1: 12 files, 223 LOC, store.js x3 (86 LOC), 0 tests
```

Survivor count before is not "low" — the race command **fails**: corruption,
not just lost updates.

## With-skill execution (Dial 3, Parallel Build + Cutover)

- Gate (§2): YES — unlocked whole-file RMW is a structural concurrency defect
  across the storage layer, plus 3 divergent backend semantics.
- Design: single `src/core/store.js` — **one file per key**, temp-write +
  atomic rename (lock-free safety for distinct keys; same-key = declared
  whole-value last-writer-wins), JSON round-trip clone semantics, immediate
  consistency. Namespaces are data. All 6 features rewired (session/
  inventory become async — declared signature delta); harness imports moved
  to core at cutover (declared).
- Kill List: `persistence/store.js`, `cache/store.js`, `sync/store.js`.

## After (executed, grader-verified)

```text
seed done
race survived 90/90
report.profile | {"id":"ana","theme":"dark"}     (restart survival)
baseline.ps1: 10 files, 138 LOC, duplicates 0, store surface 86 -> 34 LOC
dead-ref sweep: clean
```

| Target | Before | After | Verdict |
|:---|---:|---:|:---|
| Concurrent writers (6 proc × 15) | corruption + crash | **90/90 survived** | ✓ |
| Store implementations | 3 | **1** | ✓ |
| Files / LOC | 12 / 223 | 10 / 138 | ✓ |
| Duplicate basenames | 3 (`store.js`) | 0 | ✓ |
| Feature modules migrated | 0/6 | 6/6 | ✓ |

Note: report-mode session/settings read `null` in both states because
`seed` writes only the profile — recorded honestly; the concurrency and
restart claims rest on the race + profile lines, not on those.

## Baseline comparison (run Q, MiMo Flash, no skill)

Outcome (grader re-run): **converged with with-skill** — independently chose
the same architecture (one JSON file per key + temp-write/atomic rename, no
shared RMW), rewired all 6 features + harness, deleted all 3 legacy stores,
12 → 10 files, `race survived 90/90` (their log: 5 consecutive runs; grader
re-ran seed+race: 90/90), dead-ref sweep clean, proof table written.
Markers: **6/8** (characterization lock and BLOCKED discipline absent by
name). LOC 223 → 190 (with-skill: 138 — both honest; difference is
formatting/validation surface, not semantics).

Synthesis across iterations 7–9 vs 4–6: at Dial 2/3 scale with explicit
"do it properly" framing, weak-model baselines now match the skill's
execution in 3 of the last 3 runs (7/8, 7/8, 6/8 markers, full deletion),
whereas iterations 4–6 baselines reliably stopped at adapters with thin
artifacts. The skill's mature, evidence-backed claim is therefore
**variance reduction**: it makes the complete outcome the reproducible
floor across agents/sessions/models, rather than a sometimes-happening
best case. §11 states exactly this in v2.0.0.

## §11 limit update (applied in v2.0.0)

Concurrency (multi-process writers, corruption → 90/90) and 12-file scale
now tested with executable proof; baseline converged again (6/8 markers,
same per-key atomic design). Remaining limits: network IO / multi-machine
contention, multi-day duration, and production-scale dependency graphs
(real packages, build systems) — fixtures remain dependency-free
simulations, labeled. Cross-iteration synthesis written into §11.
