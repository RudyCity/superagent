# Instruction Fidelity

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![AI Agent Skill](https://img.shields.io/badge/Skill-Autonomous%20AI%20Agent-orange.svg)](SKILL.md)
[![Compatibility](https://img.shields.io/badge/Environment-Antigravity%20%7C%20Codex%20%7C%20Claude%20Code%20%7C%20Cursor-green.svg)](SKILL.md)

> **Universal execution discipline and fidelity framework for autonomous AI coding agents.**

Instruction Fidelity guarantees that user directives and negative constraints are executed accurately from prompt to verified completion—eliminating scope drift, premature claims of success, silent omissions, and workspace collisions.

---

## The Problem: Why Coding Agents Drift

Autonomous coding agents often suffer from predictable operational failure modes:
- **Premature Victory**: Declaring a task done immediately after editing code, without running live tests or checking exit codes.
- **Drive-by Refactoring**: Inadvertently reformatting untouched lines, reordering imports, or adding unnecessary dependencies that pollute `git diff`.
- **Silent Omission**: Skipping tricky edge cases, negative constraints, or secondary requirements requested by the user.
- **Concurrent Collisions**: Overwriting uncommitted modifications or files produced by concurrent agents or users in the same workspace.

Instruction Fidelity solves these issues by establishing a non-negotiable operational contract for every tool call and file edit.

---

## The Six Core Laws

1. **Scoped Intent Confirmation Gate (Model 1)**: On every new user prompt, first state the understood intent, scope, concrete plan, and constraints. Proceed directly on read-only or explicit low-risk requests; stop and wait for confirmation (`"Lanjut"` / approval) when intent is materially ambiguous or the action is destructive, external, irreversible, costly, or touches shared owners/credentials.
2. **Zero Unrequested Scope Creep**: Modify strictly what is required to satisfy the user request. Never perform unsolicited reformatting, package upgrades, or drive-by refactoring.
3. **Zero Silent Omissions & Finish-to-Done**: Every requirement, edge case, sibling caller, and broken consumer must be completed end-to-end. Placeholders (`// TODO`, `...`, stubs), punting remaining work back to the user, and premature `PARTIAL` exits are strictly disallowed.
4. **Negative Constraints Are Absolute**: Explicit prohibitions ("do not touch X", "do not add dependencies", "maintain existing signatures") override convenience. Violating a negative constraint is an immediate failure.
5. **Evidence-Gated Completion (`Terminal + Bukti SC`)**: Code explanations are never proof of functionality. Every deliverable must be verified with live terminal evidence (compiler output, test suite results, exit code 0) — plus **1–3 inspected post-edit screenshots (`Bukti SC Bila Perlu`)** at the end of the turn whenever UI/visual/browser/rendered artifacts apply.
6. **Lossless Delegation Cascade**: When delegating work to ephemeral subagents, swarms, or CLI bridges, preserve all constraints and inspect raw execution outputs, diffs, and returned screenshots before accepting results.

---

## The 5-Phase Execution Cycle

```
[Phase 1: Ingest & Confirm] --> State intent, scope, plan & constraints; STOP for "Lanjut" only if materially ambiguous or destructive/external/irreversible/costly/shared-owner action.
       │
[Phase 2: Preflight]        --> Run git status to detect concurrent agents; read files before writing.
       │
[Phase 3: Execute]          --> Make minimal edits; finish 100% of callers/tests (End-to-End Persistence).
       │
[Phase 4: Verify]           --> Run build, tests & git diff; Circuit Breaker (2x same-cause fail = pivot).
       │
[Phase 5: Report]           --> Terminal proof, conclusion, Option C next steps, clickable links & Bukti SC.
```

### Decision-Ready Next Steps (Option C, Zero Filler)
Conclude completed tasks with actionable next steps scaled to complexity (omit entirely when zero meaningful follow-ups remain):
- **Complex / Multi-File Tasks**: Compact 5-column decision table (`No | Prioritas | Aksi & Target | Dampak | Eksekutor`), max 4 rows sorted `🔴 Kritis` → `🟡 Dianjurkan` → `🟢 Opsional`, tagging `Agen ("Lanjut <no>")` vs `Manual User`.
- **Small / Single-File Tasks**: 1–2 crisp numbered lines with priority badge, concrete target, and quick-reply cue.

---

## Concurrent Agent Protection

In modern multi-agent or collaborative developer environments, multiple agents or CLI sessions may operate in the same repository simultaneously.

To prevent collisions:
- **Preflight `git status` Check**: Always inspect repository state before modifying files.
- **Detection**: If uncommitted changes or untracked files are detected that were not created by the current task, assume another agent or developer is active.
- **Non-Interference**: Never execute destructive commands like `git checkout .`, `git clean -fd`, or `git restore`.
- **Targeted Staging**: Avoid blanket commands like `git add .` or `git add -A`. Only stage explicitly modified task files.
- **Worktree Isolation**: For complex or conflicting changes, use an isolated `git worktree`.

---

## Reference Guides

This repository includes five deep-dive reference manuals in [`references/`](references/) plus behavioral eval scenarios in [`evals/evals.json`](evals/evals.json):

| Guide | Description |
| :--- | :--- |
| [**Constraint Taxonomy & Parsing**](references/constraint-taxonomy-and-parsing.md) | Six-dimensional constraint classification ($C^+$, $C^-$, $C^{env}$, $C^{arch}$, $C^{imp}$, $C^{sec}$) and scoped Model 1 intent deconstruction. |
| [**Delegation & Multi-Agent Contracts**](references/delegation-and-multi-agent-contracts.md) | Brief schema, non-interference directives, and parent receipt audits (including visual proof) for ephemeral subagents and swarms. |
| [**Rationalization Defense & Failure Modes**](references/rationalization-defense-and-failure-modes.md) | Detailed analysis of the 13 common AI rationalization traps (including Trap 12: *Halfway Quitter* and Trap 13: *Broken Record*) and pre-turn circuit breakers. |
| [**Verification Protocols & Evidence Ledger**](references/verification-protocols-and-evidence-ledger.md) | The 4-tier verification pipeline, tabular evidence tracking, `Bukti SC Bila Perlu`, and Option C next-step templates. |
| [**Compliant Turn Output Examples**](references/turn-output-examples.md) | 1-shot end-to-end response skeletons for low-risk UI fixes (`Bukti SC`), high-risk Model 1 stops, and multi-file audits (`Opsi C`). |

---

## Installation & Integration

### Option 1: Google Antigravity & Gemini CLI

Clone or copy this folder directly into your skills directory:

```powershell
# Windows
git clone https://github.com/RudyCity/instruction-fidelity.git "$HOME\.gemini\config\skills\instruction-fidelity"
```

```bash
# macOS / Linux
git clone https://github.com/RudyCity/instruction-fidelity.git ~/.gemini/config/skills/instruction-fidelity
```

### Option 2: Project Workspace Rule (`AGENTS.md`)

Add the following rule block to your project's `AGENTS.md` or `GEMINI.md`:

```markdown
## Execution Discipline
Every task must adhere to Instruction Fidelity:
1. Always run `git status` before touching files to protect concurrent work.
2. Respect all negative constraints and forbidden boundaries.
3. Verify every modification with live terminal commands (exit code 0).
4. Stage only explicitly modified files; avoid blanket `git add .` commands.
5. Follow the full contract in this skill's `SKILL.md` (declare-once/lead-with-basis, scoped gate, `Bukti SC` bila perlu, and Opsi C reporting); this block is a summary and `SKILL.md` governs on conflict.
```

### Option 3: Claude Code, Cursor & Codex

Reference `SKILL.md` directly in your workspace instructions (`.cursorrules`, `CLAUDE.md`, or system prompt files) to enforce fidelity rules across all interactions.

---

## Example Verification Ledger

Every task tracks progress and evidence using a structured execution ledger:

| ID | Requirement / Constraint | Category | Status | Verification Command | Observable Terminal Evidence |
| :--- | :--- | :---: | :---: | :--- | :--- |
| **R1** | Core logic implementation | $C^+$ | `PASS` | `bun test tests/feature.test.ts` | 6/6 tests passed (24ms) |
| **R2** | Preserve backward compatibility | $C^-$ | `PASS` | `bun test tests/regression.test.ts` | 18/18 tests passed (42ms) |
| **R3** | Clean diff without formatting noise | $C^{imp}$ | `PASS` | `git diff --stat` | 1 file changed, +14, -2 |

---

## Validation

Run the repo validator before committing docs or eval changes:

```bash
python scripts/validate.py
```

It checks eval JSON validity (including ID contiguity, object entries, and required fields with non-blank prompt, expected_output, and expectations), local markdown links in SKILL.md, README.md, and references/*.md, bidirectional coverage-map ↔ eval ID consistency (including heading range, section existence before the Evidence section, no empty-Eval(s) Full rows, and no unclassified rows), frontmatter name/version consistency, trap-count consistency (including heading contiguity and the coverage map's reference to the last trap), ASCII box-width consistency in SKILL.md and references/*.md, a line-anchored changelog heading for the current version, and that the Tier 1 section exists before Tier 2 and references the validator itself. It exits non-zero on hard inconsistencies; Partial/Gap coverage rows are reported as warnings. Pass `--embedded <path-to-embedded-copy>` to also byte-compare payload hashes (SKILL.md, README.md, LICENSE, CHANGELOG.md, evals/evals.json, scripts/validate.py, references/*.md) against an embedded copy and fail on any drift. Run `python scripts/validate.py --release` to do both in one command when the superagent checkout sits next to this repo (--embedded overrides the sibling path; a missing sibling fails).

---

## Contributing

Contributions, improvements to failure mode catalogs, and platform adapters are welcome. Please open an issue or pull request.

## License

[MIT](LICENSE)
