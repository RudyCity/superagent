# r-rewrite Eval — Iteration 29 Results: Three-Arm Replication at Dial 3 (Executor Substitution) (2026-12-11)

Method: intended design was the iteration-27/28 three-arm test (baseline /
laws-only / full-skill, same weak model) on `evals/fixture-storage`
(Dial 3: three divergent stores). **Executor substitution disclosure:**
all weak free models attempted (MiMo Flash, DeepSeek Flash, Flint,
Hy4 Flash) died on provider free-quota exhaustion before doing work
(across iterations 28–29, fresh copies each time, zero partial credit).
All three arms were therefore executed by the grader (session model)
under strict per-arm protocols — baseline: fix-it framing only, no
machinery; laws-only: 8 Laws, no workflow artifacts; full: complete §3
workflow. This is a **strong-tier** three-arm run, labeled as such; the
weak-tier replication at Dial 3 remains pending quota and is NOT claimed.
Per-arm reports: `eval-BD/BE/BF-it29-*.md` (temp eval store).

## Outcome (grader-verified harness on all copies)

| Arm (all grader/session model) | Legacy stores | Harness semantics | Artifacts |
|:---|:---:|:---|:---:|
| BF baseline (fix-it framing) | **0/3 remain** | unified, no leak, no stale | none (by protocol) |
| BE laws-only | **0/3 remain** | unified, no leak, no stale | none (by protocol) |
| BD full-skill | **0/3 remain** | unified, no leak, no stale | gate/baseline/Kill List/targets/proof (7→5 files, duplicates 3→0) |

Before (all copies): session/settings `null` for same user, cache mutation
leak `"hacked"`, settings stale `null` until flushSync (never called).

## Grading conclusion

At Dial 3 with a strong executor, all three instruction conditions converge
to complete outcome — consistent with iterations 7–24 (strong executors
reach the floor unaided) and with the §11 decomposition (laws/workflow delta
concentrates where executors are weak or sessions are split). This iteration
adds **no new weak-tier evidence** (quota-blocked, recorded) and does not
extend the laws-only sufficiency replication beyond Dial 1+2 at weak tier.
Its durable contributions: (1) Dial-3 three-condition completion record;
(2) an honest executor-substitution trail (three dead model families,
fresh copies, no partial credit, labeled grader execution) — the same
discipline iteration 18's attribution correction required.

## Applied in v3.10.0

- §11: Dial-3 three-arm completion recorded with executor-substitution
  caveat; weak-tier Dial-3 replication explicitly listed as pending quota.
- Public repo `RudyCity/r-rewrite` synced to v3.10.0.
