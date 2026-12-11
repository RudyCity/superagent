# r-rewrite Eval — Iteration 7 Results: Dial 3 (System/Cross-Cutting) Fixture (2026-12-11)

Method: fourth durable fixture `evals/fixture-storage/` — a Dial 3 shape:
the storage layer is cross-cutting (persistence, cache, sync each own a
store implementation; three feature modules depend on different ones).
With-skill executed end-to-end by the primary agent on a copy; baseline by
`opencode/mimo-v2.6-flash-free` on its own copy (run O). Crucially, the
characterization harness is **byte-identical before and after** the rewrite —
same scenario, semantics compared directly.

## Before state (executed)

```text
profile.read-after-write  | {"id":"ana","theme":"dark"}
session.read-same-user    | null              (cache can't see persistence data)
settings.read-same-user   | null              (sync snapshot stale)
profile.after-mutation    | {"theme":"dark"}  (clone-safe)
session.after-mutation    | {"theme":"hacked"} (REFERENCE LEAK — stored data mutated)
settings.read-after-write | null              (stale until flushSync, never called)
baseline.ps1: 7 files, 106 LOC, store.js x3 duplicate signal (50 LOC)
```

## With-skill execution (Dial 3, Parallel Build + Cutover)

- Gate (§2): YES — root cause is the storage layer itself (cross-cutting);
  three backends with three consistency/clone semantics.
- Design: single `src/core/store.js` — namespaces become **data**
  (`save(ns,key,value)`), clone on read AND write everywhere, immediate
  consistency (sync queue/flush concept deleted, declared authorized delta).
- Kill List: `persistence/store.js`, `cache/store.js`, `sync/store.js`
  (+ flushSync concept). Feature modules rewired to core; exported feature
  APIs unchanged, so the harness runs unmodified.

## After state (executed, same harness, primary-verified)

```text
profile.read-after-write  | {"id":"ana","theme":"dark"}     (parity)
session.read-same-user    | null                            (declared ns isolation, documented in core)
settings.read-same-user   | null                            (declared ns isolation)
profile.after-mutation    | {"theme":"dark"}                (parity, clone-safe)
session.after-mutation    | {"theme":"dark"}                (FIXED: leak gone)
settings.read-after-write | {"theme":"solarized"}           (FIXED: stale read gone)
baseline.ps1: 5 files, 90 LOC, duplicate basenames 0
dead-ref sweep: clean except the core header's own deletion-note comment
```

| Target | Before | After | Verdict |
|:---|---:|---:|:---|
| Storage implementations | 3 | **1** | ✓ |
| Mutation leaks | 1 (cache) | 0 | ✓ |
| Stale read-after-write | 1 (sync) | 0 | ✓ |
| Cross-backend accidental invisibility | 3 backends | declared namespaces | ✓ (documented delta) |
| Files / total LOC | 7 / 106 | 5 / 90 | ✓ (store surface 50 → 34) |

Honest nuance recorded: `session/settings read-same-user = null` persists in
both states by design after (namespace isolation) vs by accident before
(backend silos). The harness line alone cannot distinguish intent — the core
header declares it, which is exactly the characterization-to-contract work
Phases 2–3 exist to force.

## Baseline comparison (run O, MiMo Flash, no skill)

Outcome (verified by grader re-run): **matched the with-skill execution** —
single `src/storage/store.js` (clone-on-write/read, immediate consistency,
shared keyspace), all three legacy stores deleted, features rewired,
5 files / 71 LOC, harness fully consistent, proof table in its report.
Structural markers: **7/8** (Kill, characterization, proof, rollback, Dial,
gate, targets — only the literal BLOCKED marker absent).

Design-choice divergence worth recording: baseline chose a **shared
keyspace** (session/settings now see profile's record — arguably the more
correct reading of "one logical user record"), while with-skill chose
**declared namespaces** (isolation preserved). Both are defensible; both
were declared. The skill's requirement is the declaration + consistency,
not a mandated choice — and here the baseline's choice is simpler.

**This run breaks the iteration 4–6 pattern.** At Dial 3, with an explicit
"make it right, one path" framing, the weak baseline spontaneously produced
gate/Kill List/proof-grade artifacts and completed deletion. Honest
conclusion for §11: the skill's delta is **probabilistic, not universal** —
it raises the floor and makes completeness reproducible across agents and
sessions (iterations 4–6 baselines stopped at adapters/thin artifacts), but
a single strong baseline execution can match it. v1.8.0 downgrades the §11
claim accordingly: from "delta concentrated in completion/artifacts" to
"delta is a raised, guaranteed floor — best-effort baselines sometimes
reach it unaided, unreliably".

## §11 limit update (applied in v1.8.0)

Dial 3 tested end-to-end, with the honest regression that iteration 7's
baseline matched with-skill artifacts/completion (7/8) — §11's delta claim
downgraded to a *probabilistic floor-raiser* (see Baseline comparison).
Remaining limits: multi-session/long-duration rewrites (skill applied across
days/agents), and production-scale fixtures (real persistence/network IO) —
fixture semantics here are in-memory simulations, labeled as such.
