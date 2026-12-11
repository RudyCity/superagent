# r-rewrite Eval — Iteration 28 Results: Laws-Only Replication on Dial-2 Dispatch (2026-12-11)

Method: replication of iteration 27's three-arm test (baseline / laws-only /
full-skill, same weak model `mimo-v2.6-flash-free`) on the second domain,
`fixture-dispatch` (Dial 2: three feature notifiers with divergent format,
error, and SMS-routing semantics). Process events recorded honestly: the
MiMo full-skill arm (BA) and its DeepSeek-Flash retry both died on free-tier
quota exhaustion before completion (fresh copies, no partial credit taken);
the full-skill arm was then executed by the grader (session model) on a
fresh copy with the complete §3 workflow, and is labeled as such below —
executor-model difference is a recorded caveat, not hidden. Laws-only and
baseline arms are same-model MiMo as designed. Grader re-ran the harness on
all three final copies; legacy-file presence checked per copy.

## Outcome (grader-verified)

| Arm | Legacy notifiers | Semantics after | Markers |
|:---|:---|:---|:---:|
| BC baseline (MiMo) | **3/3 present** (thin adapters over `src/notify/`) | unified ok/error envelope, SMS everywhere | 1/8 |
| BB laws-only (MiMo) | **2/3 deleted** (`alerts/notify.js` retained only as the queue buffer `drainAlerts` requires) | uniform format + never-throw policy, SMS everywhere | 2/8 |
| BA-G full-skill (grader/session model*) | **3/3 deleted** (queue concept deleted at cutover, declared delta) | uniform format + `{ok:false,error}` policy, SMS everywhere | full workflow record |

\* Executor substitution due to free-quota exhaustion (two flash models);
the arm is labeled grader-executed, not MiMo. Its value here is the
full-workflow completion reference, not a same-model delta.

## Grading conclusion

Iteration 27's decomposition **replicates on a second domain at Dial 2**:
laws-only achieved completion outcome (single canonical delivery path,
legacy surfaces deleted except one justified queue buffer, harness
semantics unified and grader-verified) while the same-model baseline again
stopped at thin adapters (3/3 legacy files present). Full-skill adds the
evidence record (gate/baseline/characterization/Kill List/targets/proof/
rollback) on top of the same outcome. **Laws → completion; workflow →
evidence reproducibility** now holds across two domains and two dials.

## Applied in v3.9.0

- §11: laws-only sufficiency replicated (config Dial 1 + dispatch Dial 2);
  one nuance recorded — laws-only kept one justified legacy file (queue
  buffer required by the harness contract), full-skill deleted the concept
  itself via declared harness delta; completion grading counts both as
  complete, the difference is contract-renegotiation boldness, noted.
- Public repo `RudyCity/r-rewrite` synced to v3.9.0.
