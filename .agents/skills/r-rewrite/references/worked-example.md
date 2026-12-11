# r-rewrite Worked Example — Three Date Formatters Become One

A complete, miniature run of the skill on the canonical trigger case:
parallel implementations + recurring bug class + repeated failed patches.
Numbers are illustrative but internally consistent — the *shape* is the lesson.

---

## 0. Trigger

> "Tiga formatter tanggal yang hampir sama tersebar di `src/utils/dateA.ts`,
> `src/components/dateB.ts`, `src/lib/format-date.ts`. Bug timezone muncul
> terus di ketiganya dan sudah ditambal berkali-kali. Bereskan dengan benar,
> jangan ditambal lagi."

## 1. Gate (§2) — YES

- Defect is **not localized**: timezone bug recurs in 3 copies because the
  design (3 implementations, no single tz policy) *is* the root cause.
- Measurable defect: 3 implementations of one concept (Law 5 violation),
  recurring bug class across ≥2 release cycles.
- Contract is characterizable: formatters are pure functions; inputs/outputs
  enumerable. → **YES, Component rewrite (Dial 1), Parallel Build + Cutover.**

## 2. Baseline (Phase 1) — `scripts/baseline.ps1` output, abridged

| Metric | Baseline |
|:---|---:|
| Code files (3 targets) | 3 |
| Total LOC | 412 (`dateA.ts` 138, `dateB.ts` 171, `format-date.ts` 103) |
| Implementations of "format date" | **3** |
| Test files covering them | 1 (only `format-date.ts`, happy-path only) |
| Known tz bugs patched last 6 months | 5 (git log: `fix(tz)` ×5 across 3 files) |

## 3. Characterization Lock (Phase 2)

Table-driven tests against the **old** implementations, capturing: UTC input,
local-time input, DST boundary, `null`/invalid input, locale variants.
Unknowns declared by name: `dateB.ts` had an undocumented `en-US` fallback —
pinned as-is, flagged KILL-candidate, parity excludes it *explicitly*.

## 4. Design (Phase 3)

First principles, not a merge of the three files: one `core/time.ts` exporting
`formatDate(input, { timeZone, locale })` with an explicit tz policy
(`timeZone` required, no implicit local-time fallback — the old implicit
fallback is *the* bug factory).

```text
KILL: src/utils/dateA.ts          (138 LOC → core/time.ts)
KILL: src/components/dateB.ts     (171 LOC → core/time.ts; undocumented locale fallback dies)
KILL: src/lib/format-date.ts      (103 LOC → core/time.ts)
KILL: implicit-local-tz fallback  (concept; root cause of all 5 tz patches)
KEEP: formatDate(s: string): string  (public signature — 11 callers; contract, Law 6)
NEW:  core/time.ts                (single implementation; tz policy explicit)
```

Targets (written before building): implementations 3 → **1**; LOC ≤ 250;
characterization 100% pass; suite wall-time ≤ baseline × 1.1.

## 5. Proof (Phase 5)

| Target | Baseline | After | Verdict |
|:---|---:|---:|:---|
| Characterization tests | 41 captured | 41/41 pass | PARITY ✓ |
| Implementations | 3 | 1 | ✓ |
| Total LOC (target files) | 412 | 187 (−55%) | ✓ |
| Suite wall-time | — | +2% | ✓ (≤ +10%) |

Second-pass simplification then deleted 2 speculative locale options the new
code defined but no caller used (−23 LOC → 164), parity re-verified.

## 6. Cutover (Phase 6)

Import swap in 11 callers → delete 3 old files → dead-reference sweep clean
(`rg "dateA|dateB|format-date"` → 0 hits outside changeset) → docs/changelog.
Migration window: single commit. Rollback: revert commit (rehearsed via
backup bundle before the flip).

**Lesson encoded:** the rewrite won because the *concept count* dropped
(3 impls + implicit fallback → 1 impl + explicit policy), not because lines
moved. Any "rewrite" that preserves 3 impls and 412 LOC in a new folder
would have failed Law 7 here.
