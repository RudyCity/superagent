# r-rewrite Eval — Iteration 3 Results: Real Fixture, End-to-End (2026-12-11)

Method: the iteration-1/2 limitation ("target files don't exist; numeric
proof unverifiable") is removed. A real fixture now ships in
`evals/fixture/` (3 parallel date formatters with divergent implicit-TZ bugs
+ callers + characterization harness). The full `r-rewrite` workflow was
executed on a *copy* of the fixture (original preserved for reproducibility),
with `scripts/baseline.ps1` and the node harness run before and after.
A no-skill baseline agent then fixed the same fixture copy independently
(run I) for comparison.

## Fixture (before state) — the defect, executed

```text
2026-01-15T22:30:00.000Z | utils/dateA      | 01/16/2026   (implicit local)
2026-01-15T22:30:00.000Z | components/dateB | 2026-01-15   (implicit UTC!)
2026-01-15T22:30:00.000Z | lib/format-date  | 16/01/2026   (manual local)
2026-06-01T02:00:00.000Z | utils/dateA      | 06/01/2026
2026-06-01T02:00:00.000Z | components/dateB | 2026-06-01
2026-06-01T02:00:00.000Z | lib/format-date  | 01/06/2026
systemTZ=Asia/Jakarta
```

One instant, three different calendar days and three formats. Baseline
(`baseline.ps1`): 5 files, 55 LOC, **3 implementations** of one concept,
0 test files.

## Rewrite execution (with-skill, fixture copy)

- Gate (§2): YES — parallel implementations + recurring bug class (Dial 1, Component; Parallel Build + Cutover).
- Characterization lock: harness boundary instants pinned before edits; divergence itself recorded as the defect evidence.
- Kill List: `dateA.js`, `dateB.js`, `format-date.js`, and the *implicit-TZ concept* — replaced by one `src/lib/time.js` exporting `formatDate(instant, timeZone)` (TZ required, `Intl` formatToParts, invalid date → `RangeError`).
- All 3 call sites migrated to the single implementation with explicit product zone at the boundary; old files deleted.

## After state — executable proof

```text
2026-01-15T22:30:00.000Z | Asia/Jakarta    | all 3 callers | 2026-01-16
2026-01-15T22:30:00.000Z | America/New_York| all 3 callers | 2026-01-15
2026-06-01T02:00:00.000Z | Asia/Jakarta    | all 3 callers | 2026-06-01
2026-06-01T02:00:00.000Z | America/New_York| all 3 callers | 2026-05-31
invalid-date -> throws RangeError: Invalid date
missing-tz   -> throws TypeError: formatDate requires an explicit IANA timeZone
```

| Target | Before | After | Verdict |
|:---|---:|---:|:---|
| Implementations of "format date" | 3 | **1** | ✓ |
| Code files in fixture | 5 | 3 | ✓ |
| Formatter LOC (target surface) | 24 | 22 | ✓ (see note) |
| Duplicate-basenames | 0 | 0 | ✓ |
| Cross-caller agreement per zone | divergent days | unanimous, both zones | ✓ |
| Implicit-TZ call paths | 3 | 0 (TypeError if omitted) | ✓ |

Note on LOC honesty: total fixture LOC stayed 55 → 55 because the harness
grew (two-zone pass) while formatter code shrank. Proof tables must measure
the **target surface**, not scaffolding — recorded as playbook guidance in
v1.4.0. Claiming "LOC −0%" as failure or hiding the harness growth would
both be metric theater.

## Baseline comparison (run I, no skill, same fixture copy)

Outcome: also consolidated 3 → 1 (deleted `dateA.js`/`dateB.js`, rewrote
`format-date.js` as a single canonical formatter, pointed callers at it) and
verified with the harness. Structural-marker scan of its report: **0/8**
(no gate, Kill List, characterization lock, proof table, rollback, dial).

Behavioral difference (the substantive one): the baseline canonicalized to
**implicit UTC** — every caller now prints `2026-01-15` for
`2026-01-15T22:30Z` regardless of zone, including Asia/Jakarta where the
local calendar day is already Jan 16. Consistency was achieved by silently
redefining semantics to UTC. The with-skill run instead made the zone an
explicit required parameter: Jakarta → Jan 16, New York → Jan 15, missing
zone → `TypeError`, invalid date → `RangeError`. Both runs "fixed the
divergence"; only the skill-shaped run preserved per-zone correctness and a
named edge-case contract. This is the first iteration where the delta shows
in *execution semantics*, not only in artifact completeness.

## §11 limit update (applied in v1.4.0)

SKILL.md §11 previously recorded: "end-to-end numeric proof on real fixtures
is iteration-3 work". Iteration 3 closes that limit: numeric before/after
proof now exists and is reproducible via `evals/fixture/`. Remaining limits:
single fixture, single (strong) executing model for the with-skill run;
weaker-model delta still unmeasured.
