# r-rewrite Eval — Iteration 10 Results: Network-IO Contention (2026-12-11)

Method: sixth durable fixture `evals/fixture-httpstore/` — a real HTTP KV
server (localhost sockets, separate server process) whose legacy handler
does whole-file JSON read-modify-write with labeled latency between read
and write. Contention is genuine multi-process: harness `race` boots the
server, seeds via the profile feature, spawns **6 concurrent writer
processes × 12 PUTs** over real sockets, then counts surviving keys via GET.
With-skill executed by the primary agent on a copy; baseline by
`opencode/mimo-v2.6-flash-free` on its copy (run R). Grader re-ran race
twice on the with-skill copy.

## Before (executed)

```text
race survived 15/72
report.profile | {"id":"ana","theme":"dark"}
baseline.ps1: 9 files, 208 LOC, 0 tests
```

57 of 72 acknowledged writes (all HTTP 200) silently lost — whole-file
overwrite races. No corruption this time (server serializes synchronous
writeFileSync within its process; losses are logical, not torn JSON).

## With-skill execution (Dial 3, Parallel Build + Cutover)

- Gate (§2): YES — unlocked RMW under network concurrency is structural;
  correctness depended on timing luck.
- Design: server rewritten to **one file per key** under `data/kv/`,
  temp-write + atomic rename; routes namespaced (`/kv/:ns/:key`); client
  API becomes `put(ns,key,val)`/`get(ns,key)`; features rewired with
  namespace-as-data. **Latency sleep retained deliberately** — race safety
  must be structural, not "fast enough to usually win". Same-key semantics
  declared: whole-value last-writer-wins.
- Kill List: whole-file RMW handler + flat-key client API.

## After (executed, grader-verified ×2 runs)

```text
race survived 72/72        (run 1)
race survived 72/72        (run 2, consecutive)
report.profile | {"id":"ana","theme":"dark"}
baseline.ps1: 9 files, 197 LOC; dead-ref sweep clean (no db.json/readAll remnants)
```

| Target | Before | After | Verdict |
|:---|---:|---:|:---|
| Concurrent writers (6 proc × 12 PUT) | 15/72 | **72/72 (×2 runs)** | ✓ |
| Acknowledged-but-lost writes | 57 | 0 | ✓ |
| LOC | 208 | 197 | ✓ (honest: server grew, features shrank) |

## Baseline comparison (run R, MiMo Flash, no skill)

Outcome (grader re-run verified): **converged again, with deeper repetition
evidence than the with-skill run.** Independently chose the same per-key
atomic design (+ Windows EPERM/EBUSY retry, wrapped handler, one-shot legacy
`db.json` import), kept client/features/harness byte-identical, deleted the
RMW path. Their race evidence: 72/72 on **12/12 runs** (grader re-ran:
72/72) plus a `verify.mjs` suite (feature parity, reads-during-writes,
two-server contention 60/60, zero tmp leftovers). Markers by regex: 4/8
(kill list/proof/targets present; characterization/gate/dial naming absent)
— but execution and verification depth matched or exceeded with-skill.

Adopted from the baseline into v2.1.0 (credit where due): **concurrency
claims require repeated runs** — the with-skill run showed 2/2, the baseline
12/12. Playbook §6 now requires ≥5 race runs and reporting the minimum
survivor count, not the mean. A skill that cannot learn from its baselines
is dogma, not engineering.

## §11 limit update (applied in v2.1.0)

Network-IO contention (single-host sockets, multi-process clients) now
tested end-to-end. Remaining limits: multi-machine/multi-node contention
(distributed locks, consensus semantics), multi-day duration, and
production dependency graphs.
