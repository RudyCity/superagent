# r-rewrite Eval — Iteration 12 Results: Multi-Day Surrogate Chain (2026-12-11)

Method: the fsstore fixture (iteration 8) executed as a **simulated 3-day
chain**: three fresh Muse Ember sessions, each seeded only from a dated
snapshot directory (previous day's tree, no shared memory), linked solely by
appended `ARTIFACTS.md` sections (206 → 352 → 531 lines). Day 1: baseline +
characterization (no edits). Day 2: design (U1–U14 resolved by name) + build
(legacy untouched, snapshot rollback taken). Day 3: proof vs Day-1 recorded
baseline and Day-2 targets, migration verification, second-pass removal of
`migrateLegacy`, cutover deletion, dead-ref sweep. Baseline comparison:
single-session Muse Ember fix-it run on its own copy (run U). Grader
re-ran harness write/read and baseline script on both final copies and
cross-checked Day-1 numbers against independent measurements.

## Chain integrity (the multi-day claim, verified)

- Day 1 numbers (7 files, 142 LOC, restart 1/3, mutation leak) match the
  grader's own iteration-8 measurements of the same fixture exactly.
- Day 3 explicitly flagged one Day-2 timing figure as non-reproducible
  rather than laundering it into the proof table — the handoff discipline
  working as designed (recorded caveat, targets T1/T2/T4/T5 all re-measured).
- Final state (grader re-run): legacy stores deleted, `src/store.js` +
  3 features + harness = 5 files / 96 LOC; restart reads profile `dark`,
  session `dark`, settings `solarized` (queue-stranded legacy data migrated
  before deletion, verified from an empty store by Day 3); mutation safe.

## Baseline comparison (run U, Muse Ember, single session)

Also complete: one namespaced fs store (`src/storage/store.js`, atomic
rename, clone in/out), legacy deleted, restart 3/3, mutation safe,
7/8 structural markers (grader re-run of both harness phases identical).
Single-session execution remains convergent with the 3-day chain on
outcomes; the chain's added evidence is **continuity** — decisions,
unknowns, and honest caveats surviving session boundaries via artifacts,
which a single session cannot demonstrate.

## Applied in v2.3.0

- §11: multi-day *surrogate* now tested (3 dated snapshots, chain verified
  end-to-end). Honest remaining limits: true multi-day wall-clock duration
  with real-world drift between sessions, true multi-machine partitions,
  production dependency graphs. No new fixture was needed — iteration 12
  re-executed `evals/fixture-fsstore/` under the day-chain protocol from
  playbook §8, which is precisely the protocol being validated.
