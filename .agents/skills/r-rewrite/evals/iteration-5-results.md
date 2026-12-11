# r-rewrite Eval — Iteration 5 Results: Second Fixture, Second Weak Model (2026-12-11)

Method: new durable fixture `evals/fixture-config/` (3 divergent config
parsers: port defaults 3000/8080/`"3000"`, timeout seconds-vs-ms, reversed
precedence in `settings.js`, debug `"true"` vs `"1"`, NaN port leak — all
executed before-state, 5 files / 68 LOC). Both conditions executed by
`opencode/mimo-v2.6-flash-free` (a *different* weak/fast model than
iteration 4's DeepSeek Flash) on fresh copies. Grader re-ran both harnesses
and the baseline test suite; markers scanned on both reports.

## Independently verified outcomes

| Dimension | L — with-skill (MiMo Flash) | M — baseline (MiMo Flash) |
|:---|:---|:---|
| Harness: same env → same config, all callers | ✅ 4/4 cases unanimous | ✅ 4/4 cases unanimous |
| Tests (re-run by grader) | harness-based proof (claimed exit 0) | `node --test`: fail 0 (18 assertions claimed) |
| Old 3 parser files | ✅ **deleted**; single `src/config/index.js` | ❌ kept as thin adapters |
| Files after | 3 | 7 (incl. test file) |
| Structural markers (Kill/Char/Proof/Rollback/Dial/BLOCKED/Gate/Targets) | **7/8** | **3/8** |
| Declared canonical defaults | port 3000, timeoutMs default 30000, tolerant debug | port 3000, timeoutMs default 5000, tolerant debug |

Both runs chose *different* canonical timeout defaults (30000 vs 5000 ms) —
a legitimate, declared design decision in each; the eval grades consistency
and completion, not which default is "right".

## Grading conclusion

Iteration 4's pattern **replicated exactly** on a second domain with a
second weak model:

1. **Capability converges:** both fixed the divergence executably; baseline
   even shipped a larger test suite.
2. **Completion diverges identically:** baseline stops at adapters over a new
   core (again); with-skill deletes the old surface (again).
3. **Artifacts diverge identically:** 7/8 vs 3/8 markers.

Adapter-forever is therefore not a one-model quirk — it is the default
stopping point of fix-it framing across models and domains, and precisely
the Law 5/8 behavior this skill overrides. Two-fixture / two-weak-model
replication upgrades §11's claim from "measured once" to "measured twice,
same shape".

## Applied in v1.6.0

- SKILL.md §11 limits updated: two fixtures, two weak models, strong-model
  execution (iterations 1–3) — remaining limits: medium/large-scale rewrite
  (Dial 2–3) untested end-to-end; cross-fixture canonical-choice variance is
  by design (declared deltas), not a defect.
- strategy-matrix F4 gains the adapter-forever named case with its
  iteration 4+5 replication note.
