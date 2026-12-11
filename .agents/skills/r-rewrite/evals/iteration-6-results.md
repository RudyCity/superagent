# r-rewrite Eval — Iteration 6 Results: Dial 2 (Subsystem) Fixture (2026-12-11)

Method: third durable fixture `evals/fixture-dispatch/` — a Dial 2 shape:
three feature modules (billing/reports/alerts) each with its own notifier,
three feature callers, one harness crossing all of them. With-skill executed
end-to-end by the primary agent on a copy (full workflow: gate, baseline,
characterization lock, clean-slate core, caller migration, deletion,
dead-reference sweep). Baseline executed by `opencode/mimo-v2.6-flash-free`
on its own copy with fix-it framing (run N).

## Before state (executed)

```text
normal:    billing ok=email | reports ok=email | alerts queued (no ok flag)
failing:   billing {ok:false, swallowed:true} | reports THROWS "smtp down" | alerts queued happily
sms-user:  billing email-only | reports sms | alerts queued
baseline.ps1: 7 files, 79 LOC, notify.js x3 duplicate-basename signal (36 LOC)
```

Three implementations, three formats, three error semantics
(swallow / throw / ignore), SMS routing in exactly 1 of 3 features.

## With-skill execution (Dial 2, Parallel Build + Cutover)

- Gate (§2): YES — duplication across a subsystem; root cause structural
  (per-feature notifiers), not a localized bug.
- Characterization lock: harness users (normal/failing/sms) pinned before edits.
- Design: single `src/core/notify.js` — `sendNotification({user,kind,message})`;
  kind is data (prefix map), channel resolution unified, error policy unified:
  delivery failure returns `{ok:false,error}`, never throws, never silent.
  Declared authorized deltas: alerts queue/`drainAlerts` concept deleted;
  reports throw-on-failure replaced by result object.
- Kill List: `billing/notify.js`, `reports/notify.js`, `alerts/notify.js`
  (+ queue concept). All 3 feature callers migrated; old files deleted.

## After state (executed, primary-verified)

```text
normal:    all three -> {ok:true, email, canonical body}
failing:   all three -> {ok:false, error:"delivery failed"}   (no throw anywhere)
sms-user:  all three -> sms routing                            (was reports-only)
no-address: all three -> {ok:false, error:"unreachable..."}    (new edge, handled)
baseline.ps1: 5 files, 69 LOC, duplicate basenames 0
dead-ref sweep: clean except the harness's own deletion-note comment
                (documented intentional reference, not a missed caller)
```

| Target | Before | After | Verdict |
|:---|---:|---:|:---|
| Notifier implementations (subsystem) | 3 | **1** | ✓ |
| Feature callers migrated | 0/3 | 3/3 | ✓ |
| Duplicate-basename files | 3 (`notify.js`) | 0 | ✓ |
| Error semantics | swallow/throw/ignore | 1 documented policy | ✓ |
| SMS routing coverage | 1/3 features | 3/3 | ✓ |
| Total LOC (fixture) | 79 | 69 | ✓ (surface 36 → 29) |

## Baseline comparison (run N, MiMo Flash, no skill)

Outcome (verified by grader re-run): also reached canonical semantics —
single `src/notify/send.js`, one body format, unified channel routing
(SMS everywhere), never-throw `{ok:false,error}` policy. Deleted
`billing/notify.js` + `reports/notify.js`, but **kept `alerts/notify.js` as
a rewired shim** (queue drain preserved; 6 files remain vs with-skill 5).
Structural markers on its report: **0/8** (full harness transcripts were
included, but no gate, Kill List, characterization lock, targets, proof
table, rollback, or dial record).

Grading: at Dial 2 the pattern from iterations 4–5 holds with a stronger
baseline than usual — semantics converge completely (both executions
independently chose never-throw + unified routing), while completion
(shim retention) and artifacts (0/8 vs complete) diverge. The skill's
measured value at subsystem scale is the same two deltas, now demonstrated
across 3 feature modules and 3 callers, not only single-file fixtures.

## §11 limit update (applied in v1.7.0)

Dial 2 is now tested end-to-end with executable proof (this iteration).
Remaining limit: Dial 3 (system/cross-cutting, e.g. storage or runtime
ownership shapes) and multi-session/long-duration rewrites.
