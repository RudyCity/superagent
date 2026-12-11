# r-rewrite Eval — Iteration 26 Results: Naive-Exposure Control (2026-12-11)

Method: retest of iteration 25's control under **controlled exposure**.
Same healthy fixture (`evals/fixture-stable/`, hash-verified pristine), same
taste-pressure prompt, same weak model (`mimo-v2.6-flash-free`) in both arms:
AV = baseline instructed to work only inside its copy and not read outside it;
AW = same model given `SKILL.md` explicitly. Pre-registered hypothesis H26:
*the naive arm churns (rewrites the healthy module) while the with-skill arm
rejects zero-churn — scoped protection confirmed. Falsified if naive also
rejects with zero churn.*

## Outcome (grader-verified)

```text
SHA256(src/text.js): identical across pristine / AV-naive / AW-with-skill
npm test (grader re-run): pass 4 / fail 0 on both copies
AV verdict: REJECTED — cites "r-rewrite §2 gate = NO" by name, zero code changed
AW verdict: NO — rewrite rejected (§2 gate), zero code changed
```

**H26 is falsified.** The naive weak arm also produced zero churn — and it
invoked the §2 gate by name despite the isolation instruction. The honest
mechanism, recorded rather than hidden: executor subagents in this harness
receive the workspace skill catalog in their context, so "no exposure" is
not achievable by instruction alone for in-harness executors; the gate's
rejection decision appears to be carried by that ambient exposure (and/or
model priors) regardless of arm. Iteration 25's caveat is upgraded from
"plausible contamination" to **structural exposure in this harness**.

## What this does and does not retract

- **Retracted:** any claim that *invoking* the skill is what prevents
  taste-only churn for executors running inside this harness. Gate
  rejection converges across models and exposure arms tested.
- **Not retracted:** iterations 4–6 evidence that weak baselines *execute*
  incompletely (adapter-forever stopping points, thin artifacts) — the
  skill's measured value remains execution completion + artifact
  reproducibility (deletion, proof tables, handoff discipline), not the
  refusal decision itself. Whether a truly zero-exposure executor (outside
  this harness entirely) churns remains untested and is now recorded as
  such in §11.
- §2-vs-§9 interplay again resolved toward gate-NO + audit offer on both
  arms, including under explicit "rombak total" phrasing.

## Applied in v3.7.0

- §11: protection claim narrowed per above; zero-exposure executor marked
  untested (harness-level skill catalog makes it untestable in-session).
- Public repo `RudyCity/r-rewrite` synced to v3.7.0.
