# r-rewrite Eval — Iteration 4 Results: Weaker/Faster Model (2026-12-11)

Method: both conditions executed by `opencode/deepseek-v4.1-flash-free`
(Flash tier — the weaker/faster class the previous iterations lacked) on
fresh copies of `evals/fixture/`. J = with-skill (SKILL.md v1.4.0 required),
K = baseline fix-it framing. All claims below were re-verified by the primary
agent: harness re-run on both copies, both test suites re-run, structural
markers scanned on both reports.

> Note: the first choice (`claude-haiku-5-5`) failed at the billing layer
> (empty balance) before doing any work; the free Flash model replaced it
> with zero data contamination (copies recreated pristine, verified).

## Independently verified outcomes

| Dimension | J — with-skill (weak) | K — baseline (weak) |
|:---|:---|:---|
| Harness: one instant, one calendar day | ✅ Jan 16 / Jun 1 (Jakarta) unanimous across callers | ✅ Jan 16 / Jun 1 unanimous |
| Tests (re-run by grader) | 5/5 pass | 9/9 pass |
| Old 3 files deleted | ✅ deleted; single `src/core/time.js` | ❌ kept as 6-line adapters over new core |
| Implementations after | 1 | 1 core + 3 permanent adapter surfaces |
| Structural markers (Kill/Char/Proof/Rollback/Dial/BLOCKED/Gate/Targets) | **7/8** | **2/8** |
| Honest cost disclosure | ✅ declared LOC 55→70 "bought validation" | — |

## Grading conclusion

With a weak/fast model the skill's delta is **larger and more concrete** than
with the strong model of iterations 1–3:

1. **Completion delta (Law 5/8):** the baseline built a sound zoned core but
   stopped at adapters — the legacy surface survives forever, which is
   exactly the permanent-parallel-path failure this skill exists to prevent.
   The with-skill run deleted the old files and folded format differences
   into parameters of the single implementation.
2. **Artifact delta:** 7/8 vs 2/8 structural markers on identical task/model.
3. **No capability gap on the bugfix itself:** both runs fixed the day
   divergence and shipped green tests. A weak model *can* fix the bug; what
   it does not do unprompted is finish the replacement and prove it.

Iteration-3's strong-model baseline had the inverse profile (consistency via
silent UTC redefinition, 0/8 markers). Across model strengths the pattern is
stable: **verdicts converge, completion + artifacts diverge.**

## Applied in v1.5.0

- SKILL.md §11: weaker-model delta now *measured* (was "unmeasured, expected
  larger"); remaining limits restated (one weak model, one fixture).
- Law 5 sharpened with the adapter-forever anti-pattern named from run K:
  legacy files kept as thin adapters over a new core = migration NOT
  complete; complete = adapters deleted, old API surface gone or folded
  into the new contract explicitly.
