---
name: r-rewrite
description: Force bigger, measurably better changes instead of timid incremental patches. Use whenever the user asks to rewrite, rebuild from scratch, overhaul, rombak total, bongkar pasang, tulis ulang dari nol, jangan ditambal, refactor besar, replace a subsystem, redesign an architecture, "make it properly different/better, not just patched", or when a fix keeps failing because the underlying structure is the root cause. Enforces first-principles redesign, net-negative deletion, anti-parallel-implementation discipline, characterization-test parity, and a quantitative before/after proof gate — a rewrite that cannot prove it is better is rolled back, not shipped. Also use for rewrite audits (planning a rewrite without executing it) and for rejecting rewrites that are not justified.
when_to_use: Use whenever a change is structural rather than a localized bugfix — rewrite/rebuild/overhaul requests (in English or Indonesian), repeated failed patches on the same area, duplicated parallel implementations, god-files, dead legacy paths coexisting with replacements, or any task where the honest fix is "replace this, don't patch this". Do NOT use for single-bug fixes, typo/config tweaks, or stable code with no measurable defect — those stay surgical.
version: 3.11.0
---

# r-rewrite: Force Big, Provably Better Change

`r-rewrite` is the anti-patch skill. Agents default to the smallest diff that compiles, even when the structure underneath is the actual defect — so bugs get patched, wrappers get wrapped, and parallel implementations pile up forever. `r-rewrite` exists to break that default: when the root cause is structural, it forces a **large, clean-slate replacement** and then demands **quantitative proof** that the replacement is better. Big without proof is churn; proof without size is a patch. The skill requires both.

**Core doctrine:** *Patch the bug when the design is right. Rewrite when the design is the bug. Prove better or roll back.*

---

## 1. THE 8 LAWS OF FORCED BETTERMENT (Non-Negotiable)

```text
+---------------------------------------------------------------------------------+
|                    THE 8 LAWS OF FORCED BETTERMENT                              |
+---------------------------------------------------------------------------------+
|  1. BAN PATCH MENTALITY    ---> If structure is root cause, replace, don't wrap |
|  2. BASELINE BEFORE BETTER ---> No metric captured = no claim of improvement    |
|  3. FIRST PRINCIPLES       ---> Re-derive from requirements, not old code shape |
|  4. DELETE BEFORE ADD      ---> Net-negative default; keepers justify themselves |
|  5. ONE IMPLEMENTATION     ---> No permanent dual paths, shims, or old+new dirs |
|  6. CONTRACT IS SACRED     ---> External behavior preserved; internals are free |
|  7. PROVE IT OR REVERT IT  ---> Before/after table wins, or the rewrite dies    |
|  8. FINISH THE REPLACEMENT ---> All callers migrated, old code deleted, docs in |
+---------------------------------------------------------------------------------+
```

### Law 1 — Ban Patch Mentality
A patch is correct only when the surrounding design is sound. When the same area needs its third workaround, stop patching and escalate the scope to a replacement. Adding a wrapper, adapter, flag, or fallback around a broken core is debt disguised as progress. The tell: the fix makes the file longer, the call graph deeper, or the concept count higher. That is not a fix; that is sediment.

### Law 2 — Baseline Before "Better"
"Better" is a falsifiable claim or it is marketing. Before touching code, capture the current numbers: lines of code, file count, dependency/coupling count, test count and pass rate, runtime of the relevant command/test suite, public API surface size. Every rewrite target gets these numbers written down *first* (see §4 template). A rewrite planned without a baseline cannot pass Law 7 and must not start.

### Law 3 — First Principles, Not Archaeology
The old code is evidence of *behavior* (what callers depend on), never a blueprint for the new structure. Design the replacement from the requirements and the contract outward: what must this thing do, for whom, with what invariants? If the new design's outline is a photocopy of the old file layout, the rewrite has not happened — only retyping has.

### Law 4 — Delete Before Add
Default outcome of a rewrite is **less code, fewer concepts, fewer moving parts**. Every element of the old system that survives into the new one must earn its place with a named reason (contract, invariant, measured need). Nostalgia, "in case we need it", and copy-paste carryover are not reasons. Maintain an explicit **Kill List** (see §5) of files, functions, flags, and concepts that die in this rewrite.

### Law 5 — One Implementation, No Permanent Parallel Worlds
Old and new code may coexist only during a bounded migration with a named cutover point. Permanent dual paths (`legacy/` + `v2/`, feature-flagged forever, shim layers nobody removes) are failed rewrites. The migration ends with deletion of the old path — scheduled in the same task, not "later".

**Adapter-forever is the polite form of this failure** (measured in iteration 4): keeping the old files alive as thin adapters over the new core *feels* finished — tests pass, behavior is correct — but the old API surface, names, and concepts survive indefinitely, and every future reader must learn two layers. Migration is complete only when the adapters are deleted and the old surface is gone (or explicitly folded into the new contract as parameters of the single implementation). If an adapter must remain for external callers, it carries an expiry date in the Kill List, not just good intentions.

### Law 6 — Contract Is Sacred, Internals Are Free
The external contract — public API signatures, CLI flags, file formats, wire protocols, observable behavior — is preserved unless the user explicitly authorizes changing it. Everything inside the boundary is fair game: internal structure, module layout, algorithms, even the language-level idiom. Lock the contract with characterization tests *before* replacing internals (Law 6 is enforced by Phase 2 in §3).

### Law 7 — Prove It or Revert It
Ship condition: a before/after table showing the new system is **measurably better on the declared targets** (fewer LOC, fewer concepts, faster, fewer deps, equal-or-better test pass) **and** at parity on behavior. "Feels cleaner" fails. If the table does not win, the rewrite is rolled back — the baseline is restored and the failure is reported honestly. A rolled-back rewrite with evidence is a success of this skill; a shipped unproven rewrite is its failure.

### Law 8 — Finish the Replacement
A rewrite is done only when: all callers use the new implementation, the old implementation is deleted, dead references are grepped clean, tests cover the new path, and docs/changelog reflect the new reality. No `TODO: migrate rest later`, no stubbed new code beside a working old path. Partial rewrites are the most expensive state in software — they pay for two systems and trust neither.

---

## 2. THE REWRITE-JUSTIFICATION GATE (When NOT to Rewrite)

`r-rewrite` forces big change only when big change is warranted. Run this gate on every trigger; a "no" verdict means stay surgical and say why.

```text
function justify_rewrite(target):
    if defect is localized AND design around it is sound:
        return NO  # surgical fix; patching is correct here
    if no measurable defect (perf, complexity, duplication, defects):
        return NO  # "rewrite because boring" is churn, not improvement
    if external contract is unknown / behavior uncharacterized:
        return BLOCKED  # write characterization tests first (Phase 2)
    if tree is dirty with another agent's work or target is mid-flight:
        return BLOCKED  # worktree isolation or wait; never rewrite under contention
    if root_cause in {structure, duplication, coupling, obsolete_design}:
        return YES  # this skill applies with full force
    return NO with stated reason
```

**Valid justifications (YES):** the same bug class recurs because the design invites it; two or more parallel implementations of the same concept; a god-file/module where change cost grows superlinearly; a legacy path kept alive only by inertia; measurable perf/complexity targets the current structure cannot reach.

**Invalid justifications (NO):** personal taste with no metric; the code is old but works and is well-tested; the task is a one-line bugfix; "rewrite later" procrastination in reverse — rewriting to avoid understanding the current behavior. Taste-driven rewrites without a baseline violation of Law 2 get rejected at this gate.

---

## 3. THE REWRITE WORKFLOW (6 Phases)

### Phase 1 — Baseline Capture (Law 2)
Measure and record, before any edit. Start with the bundled deterministic
capture — `scripts/baseline.ps1 -Path <target>` (file count, LOC, test files,
largest files as a ready-made Markdown table) — then fill the remaining rows:

| Metric | How to capture |
|:---|:---|
| Size | `git ls-files <target> \| xargs wc -l` (or equivalent LOC count) |
| Concepts/files | file count, exported-symbol count |
| Duplication | parallel implementations, dead/legacy paths found by grep |
| Tests | test count + current pass/fail state |
| Speed | wall time of the target's test suite / representative command |
| Contract surface | public exports, CLI flags, formats/payloads in use |

Write the baseline table into the task report (and the plan doc if one exists). No baseline ⇒ stop; go capture it.

### Phase 2 — Characterization Lock (Law 6)
Before replacing anything, pin current *observable* behavior with tests that run against the old implementation: happy paths, error paths, edge cases callers actually hit. These tests are the parity contract for Phase 5. If behavior is genuinely unknowable in some corner, document the unknown explicitly — parity claims then exclude that corner by name, never by silence. Cross-boundary visibility (who may read whose data, which backend wins) is likewise a characterization decision to *name and declare* in the new contract — inheriting it accidentally from old backend silos is how Dial 3 rewrites preserve the silos with fresh paint (iteration 7).

### Phase 3 — Clean-Slate Design (Laws 1, 3, 4)
Design from requirements outward, on paper before code:

1. **Target architecture**: modules, responsibilities, data flow — derived from the contract, not the old file tree.
2. **Kill List** (§5): every file/function/flag/concept that will not exist afterward.
3. **Keepers list**: the few old elements that survive, each with its justification.
4. **Quantified targets**: e.g. "LOC −30%", "3 implementations → 1", "suite wall-time ≤ baseline", "exports −20%". Targets are the Phase 5 pass/fail criteria — pick them now, not after seeing results. Use the worksheet in [references/rewrite-playbook.md](references/rewrite-playbook.md) §3.
5. **Migration strategy + blast-radius dial**: pick ONE strategy (Parallel Build, Strangler, Vacuum, Big-Bang) and set the dial (1 Component / 2 Subsystem / 3 System) per [references/strategy-matrix.md](references/strategy-matrix.md). Record the choice and why — "we'll figure it out while coding" is how permanent dual paths are born.
6. **Cutover & rollback plan**: branch/worktree, backup (`scripts/backup-git-bundle.ps1` in this repo), exact rollback trigger (any Law 7 target missed).

### Phase 4 — Build the Replacement (Laws 4, 5)
Build the new implementation completely — all planned modules, no stubs — while the old one still passes characterization tests. Rules during the build:

- No porting old structure by reflex; each old element re-enters only via the Keepers list.
- Prefer deletion-shaped commits: when the new path covers ground, the old ground is marked for the Kill List in the same pass.
- Bisect risk: if the replacement is too large to review as one diff, sequence it as replace-subsystem-then-cutover steps, each step independently green. Sequencing for safety is allowed; permanent parallelism (Law 5) is not.

### Phase 5 — Parity + Improvement Proof (Law 7)
Run both suites of evidence and publish the table:

| Target (from Phase 3) | Baseline | After rewrite | Verdict |
|:---|:---|:---|:---|
| Characterization tests | … | … pass | parity required |
| LOC / files / concepts | … | … | must improve or justify |
| Suite wall-time | … | … | must not regress silently |
| Test count/pass rate | … | … | must not drop |
| Parallel implementations | … | 1 | must reach 1 |

Gate logic:

```text
if characterization_parity == FAIL:        REVERT  # behavior broke; no debate
elif any_declared_target_missed_without_justification: REVERT or REDESIGN
elif parallel_implementations > 1 after cutover window: NOT DONE  # Law 5
else:                                       PROCEED to cutover
```

Then run the **second-pass simplification**: with parity proven, delete whatever the new code turned out not to need (unused generality, speculative options, over-split modules). Rewrites routinely overbuild on first pass; the second pass is where net-negative (Law 4) is actually earned. Re-run parity after the second pass.

If the proof table loses, follow the failure playbook (F5 in [references/strategy-matrix.md](references/strategy-matrix.md)): narrow miss → REDESIGN that dimension and re-prove; structural miss → revert to baseline and publish the numbers. Never lower a Phase 3 target retroactively to make the table green.

### Phase 6 — Cutover & Deletion (Laws 5, 8)
Flip all callers to the new path, delete the old implementation and its Kill List entries, grep for dead references (commands in [references/rewrite-playbook.md](references/rewrite-playbook.md) §7), update docs and changelog, and run the full verification pipeline (build + focused tests + adjacent regression, per `instruction-fidelity`). The rewrite is reported complete only with the Phase 5 table plus a clean-tree/dead-reference check as evidence.

---

## 4. MODES OF OPERATION

| Mode | When | Deliverable |
|:---|:---|:---|
| **Full rewrite** | Subsystem/system replacement (default for this skill) | Phases 1–6 executed end to end |
| **Component rewrite** | One module/file/function cluster is the structural problem | Phases 1–6 scoped to that component; wider system untouched |
| **Rewrite audit** | User wants judgment before commitment ("should we rewrite X?") | Gate verdict (§2) + baseline table + proposed design/Kill List/targets. No code changes |
| **Rewrite rejected** | Gate says NO | Surgical fix instead, with the gate reasoning stated in the report |

Scope discipline: start at the smallest mode that addresses the diagnosed root cause; escalate only when evidence (§2) shows the root cause is wider. "Bigger" is forced by proof, not by ambition.

**Minimum artifact set per mode** (the completeness bar evals showed strong baselines skip — see §11):

| Mode | Non-negotiable artifacts in the deliverable |
|:---|:---|
| Full / Component rewrite | All five §5 artifacts + strategy/dial record + second-pass note |
| Rewrite audit | Gate verdict with structural reason + baseline table (or exact capture commands + honest BLOCKED) + proposed Kill List/targets/str­ategy |
| Rewrite rejected | Gate verdict NO with the measurable-defect absence named + explicit reopen triggers + surgical alternative stated |

A correct verdict delivered without its mode's artifact set is a **partial** execution of this skill, however sensible it reads.

---

## 5. REQUIRED ARTIFACTS (every full/component rewrite)

1. **Baseline table** (Phase 1) — captured before edits.
2. **Kill List** — concrete deletions, e.g.:
   ```text
   KILL: src/old/engine.ts        (replaced by core/engine.ts)
   KILL: --legacy-mode flag       (no callers after cutover)
   KILL: utils/formatDateX2       (two impls → one, in core/time.ts)
   KEEP: parseConfig()            (public contract, callers in 4 modules)
   ```
3. **Quantified targets** (Phase 3) — written before building.
4. **Before/after proof table** (Phase 5) — the ship/revert decision record.
5. **Rollback path** — branch/worktree + backup bundle reference, named before Phase 4.
6. **Handoff artifact** (only when the rewrite spans sessions/agents) — one persisted file carrying gate, verbatim baseline outputs, characterization findings + numbered unknowns, design decisions, build record, proof table, cutover record; each session appends its phase and updates Status. Template: [references/rewrite-playbook.md](references/rewrite-playbook.md) §8. Validated across a 3-session Dial 3 chain in iteration 8.

---

## 6. ANTI-RATIONALIZATION TABLE (Excuses Banned by This Skill)

| Excuse | Reality | Required move |
|:---|:---|:---|
| "Smallest diff is safest" | Safe locally, expensive forever when structure is the defect | Run §2 gate; if YES, replace properly |
| "Keep both implementations just in case" | Two systems to maintain, trust neither | Bounded migration + cutover date (Law 5) |
| "We'll delete the old one later" | Later never comes; sediment compounds | Deletion in the same task (Law 8) |
| "It looks cleaner" | Unfalsifiable; cannot pass Law 7 | Baseline + targets + proof table |
| "Rewrite the whole app while we're here" | Unbounded scope, unreviewable risk | Smallest mode matching root cause (§4) |
| "Port the old files over, then improve" | Recreated the problem with fresh paint | First-principles design (Law 3), Keepers list |
| "Tests pass, so it's better" | Parity ≠ improvement | Both parity AND target wins (Phase 5) |
| "Rollback is failure, push through" | Shipping unproven churn is the real failure | Revert with evidence = skill working (Law 7) |

---

## 7. COMPLETION CHECKLIST

- [ ] §2 gate verdict stated (YES/NO/BLOCKED) with the structural reason
- [ ] Baseline captured before first edit — `scripts/baseline.ps1` output pasted (Law 2)
- [ ] Migration strategy + blast-radius dial chosen and recorded (Phase 3)
- [ ] Characterization tests green on old code before replacement (Law 6)
- [ ] Kill List + Keepers + quantified targets written before building
- [ ] New implementation complete — zero stubs, zero `TODO` migration leftovers
- [ ] Phase 5 table published: parity proven, targets met or justified
- [ ] Second-pass simplification done; parity re-verified after it
- [ ] Old implementation deleted; dead-reference grep clean (Laws 5, 8)
- [ ] Callers, docs, changelog updated to the new reality
- [ ] Report shows the proof table — or the rollback, honestly labeled

---

## 8. COMPOSITION WITH OTHER SKILLS

- **`instruction-fidelity`** (always): outer turn loop — intent declaration, preflight `git status`, evidence-gated completion, Circuit Breaker. `r-rewrite` governs *how large* the change must be; fidelity governs *how it is executed and proven*. A §2 BLOCKED on dirty-tree contention defers to fidelity's worktree-isolation rules.
- **`r-e2e`**: when the rewritten surface is a running web app, verify parity end-to-end (browser sweep + screenshots) in Phase 5/6 rather than trusting unit parity alone.
- **`r-ui`**: when the rewrite target is an interface, the new design follows `r-ui` laws — a rewrite is the one moment to fix visual debt structurally instead of restyling the old layout.
- **`non-linear-debugging`**: when diagnosis is unclear, debug first — `r-rewrite` assumes the root cause is already proven structural (§2), not a hunch.

**Repo safety invariants still bind absolutely:** backup before workspace-rewriting operations, temp-only recursive deletes, no junk parallel owners/services created as a rewrite shortcut, and explicit user authorization before destructive cutover on shared/production paths. Force is about change *shape*, never about bypassing safety gates.

---

## 9. SCOPE CONSENT — Force Within Authorization, Never Beyond It

This skill forces *bigger* change — but only inside the scope the user authorized. Explicit user constraints are negative constraints and they **cap the forcing**:

- "Jangan terlalu besar / keep it small" caps the blast-radius dial (§4 modes, strategy-matrix §2) and forbids escalating to a wider mode without new evidence presented to the user.
- "Don't touch X" removes X from the Kill List permanently, even if X is the ideal deletion target; report the tension, don't override it.
- Conversely, an explicit "rombak total, jangan ditambal" *raises* the floor: a surgical patch in response is a fidelity failure, even if it compiles.

When the gate evidence (§2) says the root cause is wider than the authorized scope, the correct move is to **present the evidence and the wider option** (Rewrite Audit deliverable, §4) — not to silently obey the small scope and patch, and not to silently exceed it. Force with proof; consent with evidence.

---

## 10. BUNDLED RESOURCES

| Resource | Load when | Contains |
|:---|:---|:---|
| [references/rewrite-playbook.md](references/rewrite-playbook.md) | Phases 1, 3, 5, 6 | Copy-paste Baseline Sheet, Kill/Keep List, Targets Worksheet, Cutover & Rollback Plan, Proof Table; metric catalog per goal type; dead-reference sweep commands |
| [references/strategy-matrix.md](references/strategy-matrix.md) | Phase 3, and any stall/failure | Migration strategy selection (Parallel Build / Strangler / Vacuum / Big-Bang), Blast-Radius Dial, Failure-Mode Playbook F1–F5 (parity unreachable, scope explosion, second-system effect, undead old code, losing proof table) |
| [scripts/baseline.ps1](scripts/baseline.ps1) | Phase 1 and Phase 5 (re-run) | Deterministic baseline capture: file count, LOC, test-file count, largest files, duplicate-basename signal (parallel-implementation smell) — Markdown out, ready to paste into the proof table |
| [references/worked-example.md](references/worked-example.md) | First use, or when the workflow feels abstract | Complete miniature run: three date formatters → one, with gate verdict, baseline, Kill List, targets, and proof table filled in |
| [evals/evals.json](evals/evals.json) | Skill maintenance / regression-checking the skill itself | 4 trigger prompts with gradeable assertions (parallel-impl rewrite, unjustified-rewrite rejection, small-bugfix-stays-surgical, de-biased neutral control); run with-skill vs baseline and compare |
| [evals/iteration-1-results.md](evals/iteration-1-results.md) · [evals/iteration-2-results.md](evals/iteration-2-results.md) · [evals/iteration-3-results.md](evals/iteration-3-results.md) · [evals/iteration-4-results.md](evals/iteration-4-results.md) | Before amending §2/§4/§5/§11 | Graded with-skill vs baseline evidence behind §11's Measured Value & Limits (iter. 3: real-fixture execution proof; iter. 4: weaker-model delta measured) |
| [evals/fixture/](evals/fixture/) | Reproducing iteration-3 numbers | Runnable 3-formatter fixture: `node harness.mjs` before; rewrite on a copy, re-run after |
| [evals/fixture-config/](evals/fixture-config/) · [evals/iteration-5-results.md](evals/iteration-5-results.md) | Second-domain reproduction | 3 divergent config parsers fixture + iteration-5 grading (second weak model, adapter-forever replicated) |
| [evals/fixture-dispatch/](evals/fixture-dispatch/) · [evals/iteration-6-results.md](evals/iteration-6-results.md) | Dial 2 (subsystem) reproduction | Notification subsystem across 3 feature modules/callers + iteration-6 grading (Dial 2 end-to-end) |
| [evals/fixture-storage/](evals/fixture-storage/) · [evals/iteration-7-results.md](evals/iteration-7-results.md) | Dial 3 (system) reproduction | Cross-cutting storage layer fixture + iteration-7 grading (Dial 3; baseline matched — delta downgraded to probabilistic floor) |
| [evals/fixture-fsstore/](evals/fixture-fsstore/) · [evals/iteration-8-results.md](evals/iteration-8-results.md) · [evals/iteration-12-results.md](evals/iteration-12-results.md) | Production-scale + multi-session reproduction | Real-fs storage fixture (restart harness); iteration-8 grading (3-session chain) and iteration-12 grading (multi-day surrogate: 3 dated snapshot sessions, chain continuity verified) |
| [evals/fixture-concurrent/](evals/fixture-concurrent/) · [evals/iteration-9-results.md](evals/iteration-9-results.md) | Scale (12 files) + concurrency reproduction | Multi-process writer race fixture (corruption → 90/90) + iteration-9 grading; §11 synthesis: variance reduction across 9 iterations |
| [evals/fixture-httpstore/](evals/fixture-httpstore/) · [evals/iteration-10-results.md](evals/iteration-10-results.md) | Network-IO contention reproduction | HTTP KV server fixture (15/72 → 72/72) + iteration-10 grading; playbook §6 concurrency evidence rule (≥5 runs, report minimum) |
| [evals/fixture-multinode/](evals/fixture-multinode/) · [evals/iteration-11-results.md](evals/iteration-11-results.md) | Multi-node surrogate reproduction | Two-server divergent-DB fixture (both-visible 0/72 → 72/72 ×5) + iteration-11 grading (MiMo leg cancelled by user; Muse Ember baseline converged 6/8) |
| [evals/fixture-partition/](evals/fixture-partition/) · [evals/iteration-13-results.md](evals/iteration-13-results.md) | Partitioned replication reproduction | Two-node partition/heal fixture (both-visible 0/60 → 60/60 converged) + iteration-13 grading (Ember with-skill delegated 7/8 vs Ember baseline converged) |
| [evals/fixture-skew/](evals/fixture-skew/) · [evals/iteration-14-results.md](evals/iteration-14-results.md) | Partition + clock-skew + dropped-heal reproduction | Skew-invariance fixture (winner identical at ±60s; grader-verified both conditions) + iteration-14 grading |
| [evals/fixture-graph/](evals/fixture-graph/) · [evals/iteration-15-results.md](evals/iteration-15-results.md) | Dependency-graph reproduction | 3-package monorepo fixture (duplicated money/config semantics + entry-order TDZ cycle) + iteration-15 grading (both converged; 8/8 vs 7/8 markers) |
| [evals/fixture-workspace/](evals/fixture-workspace/) · [evals/iteration-16-results.md](evals/iteration-16-results.md) | Real npm-workspace reproduction | npm workspaces fixture (build scripts + per-package tests, workspace cycle) + iteration-16 grading (both converged incl. artifacts 8/8 vs 8/8) |
| [evals/fixture-registry/](evals/fixture-registry/) · [evals/iteration-17-results.md](evals/iteration-17-results.md) · [evals/iteration-18-results.md](evals/iteration-18-results.md) | External-registry version-conflict reproduction | Vendored money-lib v1/v2 tarball fixture; iteration-17 grading (runtime matrix) + iteration-18 grading (pnpm-workspace.yaml + local registry-server leg, all cells green both conditions) |
| [evals/fixture-public/](evals/fixture-public/) · [evals/iteration-19-results.md](evals/iteration-19-results.md) | Public-registry negotiation reproduction | Real registry.npmjs.org fixture (uuid pin vs loose range → newest major crash) + iteration-19 grading (v3.0.0; both converged @9.0.1) |
| [evals/fixture-proxy/](evals/fixture-proxy/) · [evals/iteration-20-results.md](evals/iteration-20-results.md) | Partitioning-proxy reproduction | Two-node fixture with proxy-enforced partition/delay/drop + clock skew (both-visible 0/60 → 60/60 converged, skew-invariant) + iteration-20 grading |
| [evals/fixture-time/](evals/fixture-time/) · [evals/iteration-21-results.md](evals/iteration-21-results.md) | Multi-day temporal reproduction | Injected-clock day-boundary fixture (expiry ignored/resurrected → fail-closed unified expiry; grader-verified day1→day3 both conditions) |
| [evals/fixture-bus/](evals/fixture-bus/) · [evals/iteration-22-results.md](evals/iteration-22-results.md) | Store-and-forward partition reproduction | Two-node bus fixture (no direct path; dropped heal messages; anti-entropy convergence, skew-invariant) + iteration-22 grading |
| [evals/fixture-vm/](evals/fixture-vm/) · [evals/iteration-23-results.md](evals/iteration-23-results.md) | VM-separated partition reproduction | Windows-host × WSL2-guest fixture behind partition/delay/drop proxy (converged 60/60, skew-invariant; grader-verified) + iteration-23 grading |
| [evals/fixture-container/](evals/fixture-container/) · [evals/iteration-24-results.md](evals/iteration-24-results.md) | Real container partition reproduction | Two-container bridge-network fixture, partition by `docker network disconnect` (both-visible 0/60 → 60/60 converged; grader-verified ±skew) + iteration-24 grading |
| [evals/fixture-stable/](evals/fixture-stable/) · [evals/iteration-25-results.md](evals/iteration-25-results.md) · [evals/iteration-26-results.md](evals/iteration-26-results.md) | Harm-hypothesis control (stable module under rewrite pressure) | Healthy-module fixture; iteration-25 grading (Ember differential falsified) + iteration-26 grading (naive-exposure control also falsified: harness-level skill exposure is structural) |

Progressive disclosure rule: `SKILL.md` is the doctrine and workflow; open a
reference only when its phase arrives. Do not load both references up front
for a Component rewrite.

---

## 11. MEASURED VALUE & LIMITS (Eval Evidence — Read Before Over-Claiming)

This section exists because iterations 1–2 ran this skill against a no-skill
baseline on identical prompts (`evals/evals.json`, results in
`evals/iteration-1-results.md` and `evals/iteration-2-results.md`).

**What the evidence shows:**
- On headline *verdicts* (rewrite vs reject vs surgical), a strong baseline
  matched the with-skill runs on every prompt tested. Do not claim "the skill
  made me decide correctly" — decide correctly anyway.
- On **artifact completeness** the skill separated clearly: with-skill runs
  produced the named gate, Kill List, characterization lock, quantified
  targets, proof table, rollback, blast-radius dial, and honest BLOCKED
  discipline (8/8 structural markers) where baselines produced 6/8 down to
  1/8 — correct conclusions with thin, unreproducible structure.
- On a **de-biased neutral prompt** (no anti-patch priming), the full Law
  structure still appeared only in with-skill runs.

**Therefore the skill's contract is:** *guaranteed artifact completeness and
cross-agent reproducibility for structural-change decisions* — the same
gate, the same artifacts, the same proof bar, regardless of which agent or
session executes it. Its value grows with rewrite size, duration, and team
spread; for a one-line fix it correctly tells you to stay surgical (§2 NO).

**Limits (known, recorded):** iteration 3 closed the fixture gap — a real
3-formatter fixture (`evals/fixture/`) was rewritten end-to-end with
executable before/after proof (implementations 3 → 1, cross-caller agreement
in both explicit zones, invalid/missing-TZ paths throwing). Iteration 4 then
measured the weaker-model delta directly (Flash-tier model, both conditions,
same fixture — `evals/iteration-4-results.md`): verdicts and bugfix capability
converged again, but the delta concentrated in **completion and artifacts**
(with-skill: old files deleted, 7/8 structural markers; baseline: sound core
with permanent legacy adapters, 2/8 markers). Iteration 5 **replicated that
exact shape** on a second fixture (config parsers) with a second weak model
(`evals/iteration-5-results.md`: 7/8 vs 3/8, adapters again). Remaining limits:
two fixtures / two weak models / strong-model iterations 1–3; Dial 2
(subsystem, multi-module) tested end-to-end in iteration 6 (`evals/fixture-dispatch/`,
`evals/iteration-6-results.md` — same completion/artifact delta at subsystem
scale). Iteration 7 then tested Dial 3 (cross-cutting storage layer,
`evals/fixture-storage/`, `evals/iteration-7-results.md`) — and its baseline
**matched** with-skill completion and artifacts (7/8 markers, total deletion,
even a simpler declared semantics choice). Honest synthesis across iterations
1–7: the delta is **probabilistic, not universal**. Weak-model baselines in
iterations 4–6 reliably stopped at adapters with thin artifacts (2/8, 3/8,
0/8); iteration 7's baseline spontaneously produced the full workflow.
This skill therefore guarantees a **raised, reproducible floor** — same gate,
artifacts, and proof bar regardless of agent/session — it does not promise
superiority over any given strong execution. Iteration 8 closed two more
limits: a **real-fs production-shaped fixture** (restart-surviving stores,
data stranded in an on-disk queue) and a **3-session execution chain**
linked only by a persisted handoff artifact (`evals/iteration-8-results.md`;
handoff template now in playbook §8) — its single-session baseline again
matched artifacts/completion, but the multi-session claim rests on verified
chain completion, not delta. Iteration 9 closed the scale/concurrency
limits: a 12-file fixture whose unlocked whole-file RMW **corrupted its
JSON store under 6 parallel writer processes** was rewritten to per-key
atomic files (`race survived 90/90`, verified) — and its baseline converged
again (6/8 markers, same architecture chosen independently,
`evals/iteration-9-results.md`).

**Cross-iteration synthesis (v2.0.0):** across 9 graded iterations the
skill's value is **variance reduction**. Weak-model baselines sometimes
match it fully (iterations 7–9: 7/8, 7/8, 6/8 markers, complete deletion)
and sometimes reliably stop at permanent adapters with thin artifacts
(iterations 4–6: 2/8, 3/8, 0/8). The skill converts the good outcome from a
sometimes-happening best case into the reproducible floor — same gate,
artifacts, proof bar, and completion discipline for every agent, model,
and session. Remaining limits: multi-machine/distributed contention,
multi-day duration, production-scale dependency graphs (real packages and
build systems); all fixtures are labeled simulations below that scale.
Iteration 10 closed single-host network contention (real HTTP server,
6 concurrent writer processes: 15/72 → 72/72, baseline converged again and
contributed the ≥5-repeat-runs concurrency evidence rule now in playbook §6;
`evals/iteration-10-results.md`). Iteration 11 added a two-node surrogate
(separate server processes/data dirs → shared per-key backend:
both-visible 0/72 → 72/72 over 5/5 runs; strong-model baseline converged
again at 6/8 markers; `evals/iteration-11-results.md`). Iteration 12 tested
the multi-day *surrogate*: a 3-session chain linked only by dated
`ARTIFACTS.md` snapshots (Day 1 baseline → Day 2 design/build → Day 3
proof/cutover; grader cross-checked Day-1 numbers and Day 3 flagged a
non-reproducible Day-2 timing instead of laundering it — handoff discipline
working as designed; `evals/iteration-12-results.md`). Iteration 13 added a
partitioned two-node replication surrogate (divergent writes during
partition, gossip heal with deterministic LWW convergence:
both-visible 0/60 → 60/60; Ember baseline converged again, 0/8 artifact
vocabulary vs with-skill 7/8; `evals/iteration-13-results.md`). Remaining limits:
true multi-machine partitions/clock skew (fixture is a same-host surrogate,
labeled), multi-day wall-clock duration, production dependency graphs.
Iteration 14 hardened the surrogate: partition + injected clock skew
(±60s) + dropped first heal message — contended-key winner verified
identical across skew signs on both conditions (logical-merge designs;
`evals/iteration-14-results.md`). Iteration 15 tested a dependency-graph
fixture (3 packages, duplicated money/config semantics, entry-order TDZ
cycle): both conditions converged to one shared kernel with DAG imports
and identical cross-package output (8/8 vs 7/8 markers;
`evals/iteration-15-results.md`). Iteration 16 closed the workspace/build
limit with a real npm-workspaces fixture (per-package build scripts +
`node:test` suites, TDZ cycle crash): both conditions converged to one
canonical kernel, build/test green on clean reinstall — measured delta ≈ 0,
artifact scan 8/8 vs 8/8 (`evals/iteration-16-results.md`). Iteration 17 tested
external-registry-style version conflicts (vendored money-lib v1/v2 tarballs,
silent breaking semantics) under a runtime matrix — npm + Bun green on both
conditions, pnpm clean-install fails both equally (no `pnpm-workspace.yaml`),
Tauri N/A named for a pure-JS fixture (`evals/iteration-17-results.md`;
runtime-matrix + clean-cell rules in playbook §6). Iteration 18 closed the
pnpm cell (`pnpm-workspace.yaml`) and added a local registry-server leg
(packument + tarballs over HTTP; consumer-b's loose `>=1.0.0` negotiated
2.0.0 before, canonical ^1.0.0 after): npm/Bun/pnpm/registry all green on
both conditions, clean-install verified (8/8 vs 8/8 markers;
`evals/iteration-18-results.md`). Remaining limits: true multi-machine
partitions beyond same-host surrogates, and multi-day wall-clock duration.
Iteration 20 hardened the partition surrogate further: all inter-node
traffic forced through a proxy that blocks sync during partition, then
delays (250ms) and drops the first sync POSTs at heal — both conditions
converged via retry with skew-invariant winners (grader-verified ±60s;
`evals/iteration-20-results.md`). Iteration 21 closed the multi-day limit
as a *surrogate*: injected-clock day boundaries across separate processes
(TTL expiry ignored by legacy cache and resurrected by legacy sync flush
→ unified fail-closed expiry, grader-verified day1→day3;
`evals/iteration-21-results.md`). Iteration 22 hardened the partition
surrogate to store-and-forward: nodes share no direct path — replication
only as message files through peer inboxes, first heal messages deleted in
transit, convergence requiring full-state anti-entropy retry with
skew-invariant winner (grader-verified ±60s both conditions;
`evals/iteration-22-results.md`). Iteration 23 then separated the nodes by OS boundary — node A on the
Windows host, node B inside WSL2 (own kernel/filesystem/network stack),
sync only via a partition/delay/drop proxy: both-visible 0/60 → 60/60
converged, skew-invariant, grader-verified both conditions
(`evals/iteration-23-results.md`). Iteration 24 went one step further: **real Docker containers** on a bridge
network, partition by actual `docker network disconnect`, heal by
reconnect — both-visible 0/60 → 60/60 converged, skew-invariant winner
origin, grader-verified both conditions (`evals/iteration-24-results.md`).
Iteration 25 falsified the differential harm hypothesis for strong
executors: under identical taste-only total-rewrite pressure on a healthy
module, the Ember baseline *also* rejected with zero churn (hash-identical,
citing §2 unprompted — workspace-exposure caveat recorded).
Iteration 26 then falsified the scoped protection claim too: a weak-model
baseline instructed to work only inside its copy (no skill given) *also*
rejected with zero churn, citing §2 by name — in-harness executors receive
the skill catalog ambiently, so a zero-exposure arm is not achievable
in-session and that protection claim is **withdrawn**; what survives every
iteration is execution-completion + artifact reproducibility (iterations
4–6 weak baselines stopping at adapters), not the refusal decision itself
(`evals/iteration-25-results.md`, `evals/iteration-26-results.md`).
Iteration 27 decomposed the value further: a weak executor given **only the
8 Laws** (no workflow file) achieved full completion outcome (legacy deleted,
canonical single source) equal to full-skill on the same task — the workflow
machinery's measured delta is the *evidence record* (7/8 vs 3/8 artifacts),
not the outcome. Stated plainly: **laws → completion; workflow → evidence
reproducibility** (which multi-session/audit/cross-agent work consumes).
(`evals/iteration-27-results.md`.) Iteration 29 attempted the Dial-3
replication but all weak free models died on provider quota, so all three
arms were grader-executed (session model, labeled): completion converged
across baseline/laws-only/full at Dial 3 storage, adding no new weak-tier
evidence — weak-tier Dial-3 replication remains pending quota
(`evals/iteration-29-results.md`). Iteration 28 replicated that
decomposition on a second domain at Dial 2 (notification dispatch):
laws-only again reached completion outcome (2/3 legacy deleted, third kept
only as a harness-required queue buffer, semantics unified) while same-model
baseline stopped at thin adapters (3/3 present); the grader-executed
full-skill arm deleted all three via a declared contract delta
(`evals/iteration-28-results.md`). Recorded
limits now: true multi-machine *physical* deployment (separate hosts), and
zero-exposure executors (untestable inside this harness). Iteration 30
closed the second as a probe by leaving the harness: a local
zero-exposure model (portable Ollama, prompt containing only fixture +
task) **complied and churned** — rewrote the healthy module, silently
degrading edges (coercion removal → TypeErrors) — while every in-harness
executor refused. The gate's refusal behavior is thus carried by ambient
exposure/distribution, scoped to that single small-model probe
(`evals/iteration-30-results.md`). The physical-deployment limit remains: true
multi-machine *physical* deployment
(separate hosts); every same-host separation flavor tried so far
(processes, proxy, bus, VM, containers) is tested end-to-end.
(Iteration 19 closed the
external public-registry leg (real registry.npmjs.org negotiation:
consumer-b `>=9.0.0` resolved uuid@14.0.3 and crashed → both consumers
pinned canonical 9.0.1, grader-verified clean installs;
`evals/iteration-19-results.md`). Re-run
`evals/evals.json` assertions after any change to §2/§4/§5 before claiming
this section holds.
