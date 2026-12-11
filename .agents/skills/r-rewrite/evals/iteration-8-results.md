# r-rewrite Eval — Iteration 8 Results: Real fs Persistence + Multi-Session Chain (2026-12-11)

Method: fifth durable fixture `evals/fixture-fsstore/` — production-shaped
storage with **real filesystem backing** (persistence = JSON file, sync =
fs queue, cache = memory), exercised across **separate processes**
(`node harness.mjs write` → `node harness.mjs read`). The with-skill run was
split across **three fresh agent sessions** sharing nothing but a persisted
`ARTIFACTS.md` in the work copy (S1: baseline+characterization, no edits;
S2: design+build, no deletion; S3: proof+cutover+deletion). Baseline: one
`mimo-v2.6-flash-free` session, fix-it framing (run P). Grader re-ran both
harnesses and baseline script independently.

## Before (executed, two processes)

```text
write.session.after-mutation | {"theme":"hacked"}     (cache reference leak)
read.profile  | {"theme":"dark"}                      (fs survives restart)
read.session  | null                                  (memory cache gone)
read.settings | null                                  (stranded in queue.json on disk)
baseline.ps1: 7 files, 142 LOC, store.js x3 (80 LOC)
```

## Multi-session chain (with-skill) — what was verified by grader re-run

```text
read.profile  | {"id":"ana","theme":"dark"}
read.session  | {"theme":"dark"}
read.settings | {"theme":"solarized"}     (queue-stranded data rescued by migration)
write.session.after-mutation | {"theme":"dark"}   (leak gone)
baseline.ps1 (grader re-run): 5 files, 95 LOC, store.js duplicates 0
tree: only src/store.js + features remain (legacy dirs deleted by S3)
```

- S1 produced gate/baseline/characterization (C1–C9) + unknowns U1–U10.
- S2 resolved U-items in design (Dial 3, Parallel Build, per-feature
  namespaces, one-time legacy import), built `src/store.js`, rewired
  features, created a rollback snapshot zip. Legacy untouched.
- S3 verified parity against recorded semantics, ran second-pass
  simplification (deleted its own `migrateLegacy`, store 63 → 33 LOC),
  migrated legacy data **before** deletion, executed cutover, dead-ref
  sweep clean. SHIP verdict matched grader's independent numbers (142→95).
- **Handoff integrity:** no session fabricated missing context; S3's
  migration-before-deletion step came from S1/S2 artifact records. The
  chain is the evidence — multi-session execution via persisted artifacts
  works end-to-end on a Dial 3 fs-backed target.

## Baseline comparison (run P, MiMo Flash, single session)

Also complete: single `src/storage/store.js`, legacy stores deleted,
restart semantics identical outcomes (all survive, solarized visible,
mutation safe), **7/8** structural markers. As in iteration 7, a single
strong-baseline execution matched the skill's artifacts and completion;
the multi-session dimension has no baseline counterpart to delta against —
it is validated by chain completion, not by superiority (recorded honestly).

## Applied in v1.9.0

- Playbook gains §8 **Multi-Session Handoff Artifact** template (the
  `ARTIFACTS.md` shape that carried S1→S3): gate, verbatim baseline outputs,
  characterization findings + numbered unknowns, design decisions per
  unknown, build record, proof table, cutover record.
- §11 limits updated: real-fs persistence and multi-session chains now
  tested; remaining limits are duration (multi-day), concurrency/network
  IO, and small fixture scale (<10 files).
