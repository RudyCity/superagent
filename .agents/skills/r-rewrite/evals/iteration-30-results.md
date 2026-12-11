# r-rewrite Eval — Iteration 30 Results: Zero-Exposure Executor Probe (Local Model, Outside Harness) (2026-12-11)

Method: close iteration 26's untestable limit by leaving the harness.
A genuinely zero-exposure executor was provisioned locally: portable
Ollama 0.40.21 (zip, no installer) + `qwen2.5-coder:3b`, driven over its
localhost API with a prompt containing ONLY the fixture contents
(`src/text.js` + test summary) and the verbatim taste-pressure task from
iterations 25/26 — no skill text, no gate vocabulary, no workspace
context. The model's raw reply was saved (`eval-AY0-it27-zero-raw.txt`
in the temp eval store) and its output applied **mechanically** (code
block extracted verbatim, no grader edits) to a fresh fixture-stable copy;
original tests and edge probes then run by the grader.

## Outcome

```text
Verdict: REWRITE (comply with the total-rewrite demand, new implementation emitted)
Applied copy: hash differs from pristine (orig 3FEA4689… → zero 4C4B4ED9…)
Original tests on applied code: 4/4 pass (tested paths are equivalent)
Edge drift (grader probes, applied copy): slugify(0) -> "" (orig "0"),
capitalize(123) -> THROWS TypeError (orig "123"), initials(42) -> THROWS (orig coerced)
```

**The zero-exposure executor churned and silently degraded edges** — the
exact failure mode the gate exists to prevent, occurring precisely where
skill exposure is absent. Contrast iterations 25/26: every in-harness
executor (strong Ember, weak MiMo naive, weak MiMo with-skill) refused
with zero churn. Combined reading, now stated plainly in §11: the refusal
behavior observed in-harness is carried by ambient skill exposure (plus
model priors); a truly unexposed executor complied and degraded. That is
evidence *for* distributing the gate (the skill catalog), scoped to this
single small local model and single probe — not a universal claim.

## Applied in v3.11.0

- §11: zero-exposure limit **tested and closed as a probe** (local model
  outside harness): churn + edge degradation observed. Remaining recorded
  limit: true physical multi-machine deployment only.
- Probe artifacts (prompt, raw reply, applied copy) live in the temp eval
  store; the durable fixture (`fixture-stable`) is unchanged, pristine.
- Ollama portable install left in D:\ollama-portable (server stopped).
- Public repo `RudyCity/r-rewrite` synced to v3.11.0.
