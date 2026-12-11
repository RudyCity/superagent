# r-rewrite Strategy Matrix — Migration Strategies, Risk Dials & Failure Playbook

Load this file in Phase 3 (strategy selection) and whenever a rewrite stalls,
explodes in scope, or cannot reach parity. The doctrine lives in `SKILL.md`;
this file is the operational decision layer.

---

## Table of Contents

1. [Migration Strategy Selection](#1-migration-strategy-selection)
2. [Blast-Radius Dial](#2-blast-radius-dial)
3. [Failure-Mode Playbook](#3-failure-mode-playbook)

---

## 1. Migration Strategy Selection

Choose ONE strategy in Phase 3 and record why. All four endings are identical
(Law 5+8: one implementation, old code deleted); they differ in *how risk is
sequenced*, not in how much debt survives.

| Strategy | Shape | Pick when | Watch out for |
|:---|:---|:---|:---|
| **Parallel Build + Cutover** | Build new beside old; characterize parity; flip all callers at once; delete old | Contract is small/stable; subsystem is self-contained; test suite can pin behavior | Long parallel window invites drift — cap it with a named cutover date |
| **Strangler** | Replace one seam at a time behind the existing contract; old pieces die incrementally | Large surface, many callers, cannot freeze the system; seams are identifiable | Seams calcify into permanent adapters — each seam gets an expiry in the Kill List |
| **Vacuum (inside-out)** | Rewrite the core first with zero callers; reattach callers module by module | Core is the defect (god-module, tangled deps) but outer contract is narrow | "Core" quietly regrows to everything — the Keepers list bounds it |
| **Big-Bang Replace** | Delete and rebuild in one change; characterization tests are the only bridge | Component is small, untested legacy is unfixable, downtime/rollback is cheap | Highest risk; only with full characterization + rehearsed rollback |

Decision shortcut:

```text
if contract_surface is small AND subsystem isolated:  PARALLEL BUILD + CUTOVER
elif identifiable seams AND system cannot stop:       STRANGLER
elif core_tangle is the defect AND contract narrow:   VACUUM
elif target is small AND rollback is cheap:           BIG-BANG
else:                                                 shrink scope until one fits
```

Forbidden hybrid: strangler seams with no expiry + parallel build with no
cutover date. That hybrid is how permanent dual implementations are born.

## 2. Blast-Radius Dial

Set the dial explicitly in Phase 3. It scales *scope*, never the proof bar —
every level still owes baseline, characterization, and the Law 7 table.

| Dial | Scope | Typical target | Proof owed |
|:---|:---|:---|:---|
| **1 — Component** | One module / file cluster | A god-file, a duplicated util pair | Full Phases 1–6 on that component |
| **2 — Subsystem** | A feature area across modules | Parallel implementations of one capability | Full phases + caller migration sweep |
| **3 — System** | Cross-cutting architecture | Storage, routing, runtime ownership | Full phases + isolated worktree + backup bundle + staged cutover (no hot-switch on shared owners) |

Escalate the dial only on gate evidence (§2 of SKILL.md: root cause is at
that width). De-escalate the moment evidence narrows — a dial-3 plan whose
characterization shows a dial-1 defect must shrink before building. User
constraints ("keep this small", "don't touch X") are negative constraints:
they cap the dial regardless of what the agent prefers (see SKILL.md §9).

## 3. Failure-Mode Playbook

### F1 — Parity is unreachable (characterization tests keep failing on the new code)
Stop building features. The failures are information: either the new design
misses real contract behavior (fix the design — Phase 3, not patches in
Phase 4), or the old behavior was accidental and undocumented (surface the
specific behaviors to the user as a contract decision; do not silently
"improve" them). Two consecutive same-cause parity failures = Circuit
Breaker: re-derive the design from the failing cases before writing more code.

### F2 — Scope explosion (the rewrite keeps finding "one more thing")
Freeze the Kill List and target table from Phase 3. Anything outside them is
a separate rewrite with its own gate — log it, don't absorb it. If the
explosion reveals the original gate was wrong (root cause wider than
diagnosed), re-run §2 honestly and re-baseline; silently growing a dial-1
rewrite into dial-3 is how rewrites die unreviewed.

### F3 — Second-system effect (the new code reimplements everything, plus features)
The second-pass simplification (Phase 5) exists precisely for this. Also
re-audit the NEW list in the playbook: every new concept must cite the
target metric it serves. Concepts serving only "completeness" or
"future-proofing" are deleted before cutover.

### F4 — The old code won't die (callers keep appearing / deletion blocked)
Deletion blocked by a live external dependency is a legitimate BLOCKED —
report it with the blocking caller named, keep the migration window dated,
and never declare the rewrite DONE with dual implementations in place.
Deletion blocked by agent reluctance is a Law 8 violation: finish the sweep
(Phase 6 commands in the playbook) in the same task.

**Named case — adapter-forever:** the polite form of F4 is keeping legacy
files as thin adapters over the new core. It ships green tests and correct
behavior, so it *feels* complete; it is not: the old surface persists and
every reader pays for two layers. Measured as the default stopping point of
fix-it framing in both weak-model baselines (iterations 4 and 5, two models,
two domains). Complete = adapters deleted; retained adapters carry a Kill
List expiry date.

### F5 — The proof table loses (after ≤ baseline on targets)
Law 7: revert to baseline and report the numbers. A reverted rewrite with a
published table is a successful use of this skill — it bought knowledge at
bounded cost. Shipping it anyway converts bounded cost into permanent debt.
If the failure is narrow (one target missed, parity holds), REDESIGN that
one dimension and re-prove; do not lower the target retroactively to make
the table green.
