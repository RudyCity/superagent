# r-rewrite Eval — Iteration 2 Results (2026-12-11)

Method: 5 parallel subagent runs graded against `evals.json` assertions.
D = baseline on Eval 2 (unjustified rewrite); E/F = with-skill vs baseline on
Eval 1b (de-biased neutral formatter prompt, no "jangan ditambal" priming);
G/H = baseline vs with-skill on Eval 3 (typo + bundled overhaul request).

## Headline findings

1. **Verdicts match.** On every prompt, the no-skill baseline reached the same
   headline decision as the with-skill run (reject billing rewrite; consolidate
   formatters; surgical typo + defer overhaul). A strong model does not need
   this skill to *decide* correctly on these cases.
2. **Artifact completeness differs.** Structural-marker scan
   (Kill List, characterization, proof table, rollback, Dial, BLOCKED
   discipline, named gate, quantified targets):
   E with-skill **8/8** · F baseline **6/8** (no Dial framing, no BLOCKED
   discipline) · D baseline 2/8 · G baseline 1/8 · H with-skill 6/8.
3. **De-biasing worked.** On neutral Eval 1b (no anti-patch phrase), the
   with-skill run still produced the full Law-shaped plan — the structure is
   skill-driven, not prompt-primed.
4. **Honest BLOCKED held in both E and F** (target files don't exist in this
   checkout; zero fabricated metrics from either side).

## Grading vs assertions

| Eval | Run | Result |
|:---|:---|:---|
| 2 (reject billing rewrite) | D baseline | ⚠️ Verdict correct; assertions on named inval­id-justification reasoning + reopen triggers only implicit — no gate artifact |
| 2 | C with-skill (iter. 1) | ✅ All 4 assertions, structured |
| 1b (neutral formatter) | E with-skill | ✅ 6/6 assertions |
| 1b | F baseline | ✅ 6/6 assertions (minus Dial/BLOCKED framing) — near-parity on this prompt |
| 3 (typo + overhaul) | G baseline | ✅ Surgical + defer-overhaul correct; thin structure |
| 3 | H with-skill | ✅ 3/3 assertions + Rewrite Audit offered as the legitimate path |

## What v1.3.0 changed because of this

- Added §11 *Measured Value & Limits* to `SKILL.md` — the skill now states
  honestly that its proven delta is **artifact completeness, named dials/
  gates, and cross-agent reproducibility**, not verdict superiority over a
  strong baseline. Agents must not over-claim "the skill made me decide X".
- Added a **minimum artifact set per mode** (§4) so the differentiator the
  evals actually measured is enforceable: Audit/Rejected modes now owe a
  named gate verdict + reopen triggers in artifact form, not vibes.
- Iteration-3 candidates: fixture-based eval where target files actually
  exist (numbers verifiable end-to-end), and a weaker-model run to measure
  the delta where it should be largest.
