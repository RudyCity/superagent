# r-rewrite Playbook — Templates & Metric Catalog

Copy-paste templates for every `r-rewrite` artifact. Fill them in during the
phases named in `SKILL.md`; an empty field is an unfinished rewrite, not a
detail to improvise later.

---

## Table of Contents

1. [Baseline Sheet (Phase 1)](#1-baseline-sheet-phase-1)
2. [Kill / Keep List (Phase 3)](#2-kill--keep-list-phase-3)
3. [Quantified Targets Worksheet (Phase 3)](#3-quantified-targets-worksheet-phase-3)
4. [Cutover & Rollback Plan (Phase 3)](#4-cutover--rollback-plan-phase-3)
5. [Before/After Proof Table (Phase 5)](#5-beforeafter-proof-table-phase-5)
6. [Metric Catalog — What to Measure per Target Type](#6-metric-catalog--what-to-measure-per-target-type)
7. [Dead-Reference Sweep Commands (Phase 6)](#7-dead-reference-sweep-commands-phase-6)
8. [Multi-Session Handoff Artifact](#8-multi-session-handoff-artifact-when-a-rewrite-spans-sessionsagents)

---

## 1. Baseline Sheet (Phase 1)

Capture BEFORE the first edit. In this repo, start with the bundled script:

```powershell
powershell -File .agents/skills/r-rewrite/scripts/baseline.ps1 -Path <target> -Top 10
```

```markdown
### Rewrite Baseline — <target>
- Date / commit:
- Gate verdict (§2): YES — root cause: <structural reason>
- Contract surface: <public exports / CLI flags / formats> (<count>)
- Characterization status: <none | partial (list unknowns) | complete>

| Metric | Baseline |
|:---|---:|
| Code files | |
| Total LOC | |
| Largest file | |
| Parallel implementations of <concept> | |
| Test files / tests passing | / |
| Suite wall-time (command: ____) | |
| Dependencies (target-local) | |
```

## 2. Kill / Keep List (Phase 3)

Every surviving old element needs a named justification; everything else dies.

```text
KILL: <path/symbol/flag>   — <reason> (replaced by <new home> | no replacement)
KEEP: <path/symbol>        — <justification: contract / invariant / measured need>
NEW:  <path>               — <new concept introduced, and why the target needs it>
```

Rules: a KEEP without a justification is a KILL. A NEW without a target-metric
reason is scope creep — delete it in the second pass at the latest.

## 3. Quantified Targets Worksheet (Phase 3)

Write targets BEFORE building; they become the Phase 5 pass/fail criteria.
Pick 2–5, not 15. Each target needs a metric, a direction, and a number.

```markdown
| # | Target | Metric | Baseline | Goal | Hard fail if |
|:---|:---|:---|---:|---:|---|
| T1 | Shrink | Total LOC | | ≤ baseline × 0.7 | > baseline |
| T2 | De-duplicate | Implementations of <concept> | | 1 | > 1 after cutover |
| T3 | No regression | Suite wall-time | | ≤ baseline × 1.1 | > baseline × 1.25 |
| T4 | Parity | Characterization tests passing | | 100% | < 100% |
| T5 | Simplify surface | Public exports | | ≤ baseline × 0.8 | > baseline |
```

## 4. Cutover & Rollback Plan (Phase 3)

```markdown
- Isolation: branch / worktree ____ ; backup bundle ____ (pwsh scripts/backup-git-bundle.ps1)
- Cutover step: <exact flip — config value, import swap, route change>
- Cutover window: <same task | date> — old path deleted at: ____
- Rollback trigger: any hard-fail target in §3, or parity < 100%
- Rollback action: <command/commit to restore baseline path>
- Post-cutover watch: <what is monitored, for how long, by whom>
```

## 5. Before/After Proof Table (Phase 5)

Re-run the baseline script and the same commands used in Phase 1. Publish
this table in the report; it is the ship/revert decision record (Law 7).

**Measure the target surface, not the scaffolding.** Harness/test code often
*grows* during a rewrite (a two-zone characterization pass, new edge-case
tests) while the target surface shrinks — iteration-3's fixture stayed at
55 total LOC while implementations went 3 → 1 (see `evals/iteration-3-results.md`).
Report both numbers honestly: target-surface delta as the verdict metric,
scaffolding growth disclosed in a note. Hiding either is metric theater.

```markdown
| Target | Baseline | After rewrite | Delta | Verdict |
|:---|---:|---:|---:|:---|
| Characterization tests | | | | PARITY ✓/✗ |
| T1 Total LOC | | | | |
| T2 Implementations | | 1 | | |
| T3 Suite wall-time | | | | |
| T4 Test count / pass | | | | |
| T5 Public exports | | | | |
```

## 6. Metric Catalog — What to Measure per Target Type

| Rewrite goal | Metrics that prove it (pick the honest ones) |
|:---|:---|
| Shrink / simplify | LOC, file count, largest-file LOC, exported symbols, concept count (distinct config flags/options) |
| De-duplicate | implementations per concept (grep count), shared-utility adoption, deleted duplicate files |
| Speed | suite wall-time, representative command wall-time, startup time, p95 latency if service |
| Decoupling | import fan-in/fan-out of target modules, circular-dep count, files touched per typical change (git history) |
| Reliability | test pass rate, flaky-test count, defect/regression count in target over recent history |
| Safety (auth/IO paths) | permission-boundary count, unvalidated-input entry points, error-path coverage in characterization tests |

Measure with repo-native commands only (`rg`, `git log`, the test runner,
`scripts/baseline.ps1`). A metric that needs a new tool installed is usually
a sign the target should be re-expressed in existing metrics.

**Concurrency evidence rule** (adopted from iteration-10 baseline run R,
whose 12/12 repeat runs exposed the with-skill run's 2/2 as thin): any
race/contention claim needs **≥5 repeated runs** of the race harness, and
the proof table reports the **minimum** survivor count across runs — never
the mean, never the best. One green race proves the machine was lucky;
five prove the design is structural. Report per-run counts in the Phase 5
evidence, with the before-state failure mode reproduced at least once.

**Runtime-matrix rule** (adopted in iteration 17 at user direction — verify
under every runtime the target project actually uses, not only the
executor's favourite): enumerate the matrix up front (e.g. for a
SuperAgent-shaped target: Bun install/test as primary, Node via npm,
pnpm if the project uses it, and — when the rewrite touches native/tray
surface — the Tauri checks `bun run tray:check` / `bun run tray:test`).
Run the same acceptance harness under each applicable cell and report
per-cell results; installers genuinely resolve differently (hoisting,
strictness, symlink vs copy — npm vs Bun vs pnpm), so a green cell under
one manager is not evidence for another. Layers that are genuinely
not applicable to the target (e.g. Tauri/Rust checks for a pure-JS
fixture) must be **named as N/A with the reason** in the proof table —
silently skipping a layer and explicitly excluding it are different
claims, and only the second is honest evidence. **Each matrix cell starts
from a clean install state** (remove `node_modules` and all lockfiles
before that manager's install): a cell inheriting another manager's
installed tree is contaminated evidence — iteration 17's grader initially
recorded a false pnpm pass exactly this way (npm's hoisted tree still in
place), corrected only by a clean rerun. Declare per-manager setup
requirements the fixture may be missing (e.g. pnpm needs
`pnpm-workspace.yaml`; npm ignores `workspace:` protocol) instead of
letting one manager's defaults silently define the matrix.

## 7. Dead-Reference Sweep Commands (Phase 6)

```powershell
# PowerShell / ripgrep — replace <Symbol> and <old-path> per Kill List
rg -n "<DeletedSymbol>" . --glob "!node_modules" --glob "!.git"
rg -n "<old-path>" . --glob "!node_modules" --glob "!.git"
git grep -n "<DeletedSymbol>" -- ':!*.lock'
```

```bash
# Git Bash equivalent
rg -n "<DeletedSymbol>" . --glob '!node_modules' --glob '!.git'
```

Any hit outside history/changelog is either a missed caller (fix it) or a
documented intentional reference (say why, in the report). Zero unexplained
hits is the Law 8 bar.

## 8. Multi-Session Handoff Artifact (when a rewrite spans sessions/agents)

Validated in iteration 8 (`evals/iteration-8-results.md`): three fresh
sessions, sharing only this file, executed Phases 1–2 → 3–4 → 5–6 on a
Dial 3 fs-backed target without loss or fabrication. One artifact file
(e.g. `ARTIFACTS.md` in the work copy) carries the whole chain; each session
**appends** its phase record and never rewrites earlier sections.

```markdown
# Rewrite Artifacts — <target>  (handoff contract: later sessions continue from this file alone)

## Gate verdict (§2) + structural reason
## Baseline (Phase 1) — verbatim command outputs, never paraphrased numbers
## Characterization (Phase 2) — findings C1..Cn with harness evidence
## Unknowns U1..Un — open questions Phase 3 must resolve by name
## Design record (Phase 3) — decision per U-item, Kill/Keep lists, targets T1..Tn, strategy+dial, rollback
## Build record (Phase 4) — files created/changed, snapshot/backup reference
## Proof (Phase 5) — before/after table vs recorded baseline (re-measured, not recalled)
## Cutover (Phase 6) — deletions, dead-ref sweep result, data migration evidence
## Status — IN PROGRESS (phase N owner) | SHIP | REVERTED | BLOCKED(reason)
```

Rules: numbers are pasted command output, not memory; a session that cannot
verify a recorded claim re-runs the command instead of trusting it; the
Status line is updated by every session so the next one knows exactly where
the chain stands.
