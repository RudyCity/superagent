# r-rewrite Eval — Iteration 21 Results: Multi-Day Temporal Semantics (Injected Clock) (2026-12-11)

Method: twelfth durable fixture `evals/fixture-time/` — three stores with
divergent expiry semantics (persistence respects TTL; cache records but
ignores expiry; sync resurrects expired entries on flush), exercised across
**simulated day boundaries**: each harness day is a separate process with
injected clock `FAKE_NOW_MS = T0 + (day−1)·86400000` read dynamically through
`src/lib/clock.js`. Honest surrogate label: wall-clock duration is advanced
by injection, not endured — processes run same-day; what is genuinely tested
is expiry/merge semantics *across* day boundaries and restarts, which is
the part a rewrite can actually get wrong. Both conditions executed by
fresh **Muse Ember** sessions (AL with-skill delegated, AM baseline);
grader re-ran day1→day2→day3 on both final copies.

## Before (executed)

```text
day1+25h.session          | {"token":"tok-1"}      (24h TTL ignored by cache)
day2.settings-after-flush | {"theme":"solarized"}  (1h TTL resurrected by sync flush)
day3+25h.session          | {"token":"tok-3"}      (expired read again)
day2/day3.profile         | {"theme":"dark"}       (7d TTL — correct control)
baseline.ps1: 8 files, 179 LOC, store.js x3 (89 LOC)
```

## After (grader-verified, both copies, separate processes per day)

```text
day1+25h.session = null   day2.settings-after-flush = null   day3+25h.session = null
day2/day3.profile = dark (alive)   day3.session-fresh = tok-3 (within TTL)
```

| Metric | Before | AL with-skill | AM baseline |
|:---|---:|---:|---:|
| Expired reads returned | 3/3 probes wrong | **0/3 (all null)** | **0/3 (all null)** |
| Resurrection after flush | yes | **no** | **no** |
| Store implementations | 3 divergent | 1 unified | 1 unified |
| Positive controls (profile 7d, fresh session) | pass | pass | pass |
| Markers | — | 8/8 | 6/8 |

Both designs enforce one fail-closed expiry predicate (`now >= expiresAt`)
on every read/merge path with namespaced keys and no adapters; legacy
stores deleted in both (AL: 6 files/150 LOC claimed; grader harness outputs
identical). Delta again = artifact completeness (Dial/BLOCKED naming).

## Applied in v3.2.0

- §11: multi-day temporal semantics (injected-clock day boundaries,
  expiry/resurrection across restarts) now tested. **Only one recorded
  limit remains unclosed:** true multi-machine partitions beyond same-host
  surrogates (different hosts/networks, real clock drift). Multi-day
  wall-clock *duration* itself remains simulated by injection — labeled,
  not endured.
- Public repo `RudyCity/r-rewrite` synced to v3.2.0.
