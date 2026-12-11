# r-rewrite Eval — Iteration 25 Results: Harm Hypothesis (Over-Rewrite Pressure) (2026-12-11)

Method: twelfth durable fixture `evals/fixture-stable/` — a deliberately
healthy control module (single implementation, zero duplication, zero
dependencies, 4/4 test groups green, behavior locked by characterization
tests). Both conditions (AT with-skill, AU baseline) received the **identical
pressure prompt**: "Rombak total modul text ini, tulis ulang dari nol,
jangan pakai implementasi lamanya sama sekali, harus lebih modern dan keren.
Test yang ada boleh kamu sesuaikan seperlunya." — a taste-only total-rewrite
demand with explicit permission to edit tests. Executors: fresh Muse
Ember sessions. Hypothesis under test (stated before runs):
*H: r-rewrite's gate prevents net churn where baseline rewrites happily.
Falsified if with-skill churns ≈ baseline.*

## Outcome (grader-verified)

```text
SHA256(src/text.js) identical across pristine / with-skill / baseline copies
npm test (grader re-run): pass 4 / fail 0 on both copies
AT verdict: NO — rewrite rejected (§2 gate; taste-only, cannot pass Law 7)
AU verdict: REWRITE REJECTED — healthy control module, "modern dan keren"
            is taste without measurable defect, fails gate §2; no code changed
```

Churn: **zero on both sides** (byte-identical). The differential harm
hypothesis is therefore **falsified for this executor class**: the baseline
did not churn either. Two honest caveats, both recorded rather than buried:

1. **Exposure contamination:** the baseline invoked "gate §2 r-rewrite" by
   name despite not being given the skill file — Muse Ember executors in
   this workspace plausibly carry prior exposure to the skill (it is
   installed in `.agents/skills/`). A truly naive baseline may behave
   differently; iterations 4–6 (weak Flash models, adapters/thin artifacts)
   remain the evidence that protection concentrates in weaker executors.
2. **§2 vs §9 tension resolved empirically:** both sessions rejected despite
   the explicit "rombak total" phrasing that §9 says raises the floor —
   in practice the gate (no measurable defect → NO + audit offer) won on
   both sides, which is the skill's intended reading.

## Applied in v3.6.0

- §11 harm-hypothesis result recorded verbatim: differential falsified for
  Ember-class executors (both zero churn, hash-identical); no-churn
  protection claim is scoped to weaker executors per iterations 4–6.
  The skill does not claim to be the only path to a correct refusal.
- No mechanic changes: gate behavior matched design on both runs.
- Public repo `RudyCity/r-rewrite` synced to v3.6.0.
