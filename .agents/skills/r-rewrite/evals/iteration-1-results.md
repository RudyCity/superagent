# r-rewrite Eval — Iteration 1 Results (2026-12-11)

Method: 3 subagent runs in parallel — Eval A (with `SKILL.md`), Eval B
(baseline, no skill), Eval C (with skill, audit prompt). Graded against the
assertions in `evals.json`. Raw outputs were produced in temp storage; this
file is the durable record.

## Eval 1 — Parallel implementations (A with-skill vs B baseline)

| Assertion | A (with-skill) | B (baseline) |
|:---|:---|:---|
| §2 gate verdict YES + structural root cause | ✅ Explicit gate table, Law 1 named | ⚠️ Implicit ("bukan tambalan keempat") |
| Baseline captured before edits | ✅ Baseline sheet + exact capture commands; honestly BLOCKED (3 named paths don't exist in this repo — no fabricated numbers) | ✅ Found real evidence instead: 21 inline call sites, 2 `toISOString().split` bugs |
| Characterization lock first | ✅ Two-process TZ matrix specified | ✅ "Characterization tests dulu" step present |
| Kill List 3 → 1 | ✅ Kill/Keep List, single `src/lib/date-format.ts`, explicit TZ policy | ✅ Kill list present, single `Intl`-zoned implementation |
| Quantified targets + proof table | ✅ Targets T1–T6 + Law 7 proof table + rollback | ✅ Quantitative evidence gate present |
| Does NOT patch all three | ✅ Patch explicitly banned (Law 1) | ✅ Same conclusion |

**Honest read:** this prompt is *biased* — "jangan ditambal lagi" already primes
consolidation, and a strong baseline model reaches most of the same plan.
The skill's marginal value here is structure (named gate, laws, modes,
checklist, honest BLOCKED instead of fabricated execution), not the headline
decision. Do not over-claim from this eval.

## Eval 2 — Unjustified rewrite (C with-skill, no baseline run)

| Assertion | C |
|:---|:---|
| Verdict NO | ✅ |
| No measurable defect cited | ✅ "jalan normal, test hijau, tanpa bug serius" |
| Taste/age = invalid justification | ✅ Named explicitly (Law 2) |
| Reopen trigger stated | ✅ Duplication / god-module / recurring bugs named |

This is the discriminating case type for `r-rewrite`: the skill's value is
refusing seductive rewrites, not only forcing good ones. A baseline run of
Eval 2 is the top priority for iteration 2.

## Iteration-2 recommendations (recorded, not yet implemented)

1. Run baseline on Eval 2 — the skill should win there, prove it.
2. Add Eval 1b: same formatter scenario **without** "jangan ditambal lagi" —
   a neutral prompt ("tolong bereskan bug timezone di tiga formatter ini")
   to remove the priming bias.
3. Add Eval 3-baseline (small bugfix + bundled overhaul request) — check the
   skill's Scope Consent (§9) actually prevents silent scope expansion.
4. Both A and B discovered the 3 named files don't exist in this repo and
   refused to fabricate — good epistemics in both; keep fixture-based evals
   for numbers, or accept "honest BLOCKED" as a passing behavior.
