# r-rewrite Eval — Iteration 27 Results: Laws-Only Sufficiency Test (2026-12-11)

Method: fixture-config (iteration 5 domain) executed by the **same weak model**
(`mimo-v2.6-flash-free`) under three instruction conditions in fresh copies:
AZ baseline (task only), AY **laws-only** (the 8 Laws pasted into the prompt,
explicitly no SKILL.md reading), AX full skill (SKILL.md required reading).
Pre-registered hypothesis H27: *laws alone are insufficient for completion —
laws-only will stop at adapters like baseline, full-skill deletes.*
Completion measured by grader: legacy files present? harness consistency
(re-run), canonical single source? Plus artifact-marker scan.

## Outcome (grader-verified)

| Arm | Legacy parsers | Harness | Markers |
|:---|:---|:---|:---:|
| AZ baseline | **all 3 present (shims)** | consistent via delegation | 2/8 |
| AY laws-only | **all 3 deleted** | **4/4 consistent** | 3/8 |
| AX full-skill | **all 3 deleted** | **4/4 consistent** (+33-assertion verify.mjs) | 7/8 |

**H27 is falsified.** The laws-only arm achieved full completion — deletion,
single canonical implementation, harness consistency — indistinguishable in
*outcome* from the full-skill arm. What the full workflow added was the
evidence record (gate/baseline/characterization/Kill List/targets/proof/
rollback artifacts: 7/8 vs 3/8), not the result. Baseline again stopped at
shims (its canonical core is sound; the old files survive as delegating
adapters — the adapter-forever pattern for the third time).

## What this changes in the skill's claims (applied in v3.8.0)

- §11 now states the decomposition plainly: **laws → completion outcome**;
  **workflow machinery → evidence/artifact reproducibility** (which is what
  multi-session handoff (iter. 12), audits (iter. 2), and cross-agent
  transfers actually consume). No mechanic removed — the artifacts are the
  point for any rewrite larger than one session can hold in context — but
  the skill no longer implies the full workflow is *necessary* for a
  same-session rewrite outcome.
- Caveats recorded: single task/domain for the laws-only arm; ambient
  skill-catalog exposure applies to all in-harness arms equally (iter. 26),
  so "laws-only" means "laws text given, workflow file not consulted (by
  instruction)" — not a zero-exposure environment.
- Public repo `RudyCity/r-rewrite` synced to v3.8.0.
