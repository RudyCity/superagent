# Verification Protocols and Evidence Ledger Standard

This reference guide establishes the empirical verification protocol and the formal **Execution Ledger** standard required for all tasks under the Instruction Fidelity doctrine. Under this standard, claims of completion without observable terminal evidence are strictly invalid.

---

## 1. The Four-Tier Verification Hierarchy

To prove that a software task is faithfully completed, verification must progress through four concentric verification tiers:

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│                       THE 4-TIER VERIFICATION HIERARCHY                     │
├─────────────────────────────────────────────────────────────────────────────┤
│  Tier 4: Diff & Non-Interference Audit (Zero collateral damage, clean diff) │
│    ▲                                                                        │
│  Tier 3: End-to-End & Integration (Live CLI execution, UI/DOM, system state)│
│    ▲                                                                        │
│  Tier 2: Automated Unit & Regression Tests (Passing suites, zero breaks)    │
│    ▲                                                                        │
│  Tier 1: Static Integrity (Type checking, linting, syntax validity)         │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

### Tier 1: Static Integrity
- **Purpose**: Verify that no syntax errors, unresolved types, broken imports, or lint violations were introduced.
- **Verification Commands by Ecosystem**:
  - **TypeScript / JavaScript**:
    - `bun run build` or `bun x tsc --noEmit`
    - `npx tsc --noEmit`
  - **Python**:
    - `python -m py_compile <file>`
    - `mypy <target_directory>`
    - `ruff check <target_directory>`
    - This skill's own repo: `python scripts/validate.py` from the repo root (frontmatter name/version, eval JSON incl. ID contiguity/required fields, local links, coverage-map consistency incl. heading range, trap-count, changelog heading, ASCII box widths, Tier 1 self-reference); add `--embedded <path>` or `--release` (sibling superagent copy) for the drift-check
  - **Go**: `go vet ./...`
  - **Rust**: `cargo check`

---

### Tier 2: Automated Unit & Regression Tests
- **Purpose**: Verify that the newly introduced logic behaves as expected and that existing passing tests continue to pass without regression.
- **Execution Rules**:
  - Run focused tests first (testing the exact modified unit).
  - Run the adjacent regression suite to ensure consumers remain intact.
  - **Never skip or comment out failing tests** to force a test run to pass.
- **Verification Commands by Ecosystem**:
  - **Bun / Vitest / Jest**:
    - `bun test <path/to/test.ts>`
    - `npx vitest run <path/to/test.ts>`
    - `npm test -- <path/to/test.ts>`
  - **Python**:
    - `pytest tests/test_<feature>.py -v`
    - `python -m unittest tests/test_<feature>.py`
  - **Rust**: `cargo test <test_name>`

---

### Tier 3: End-to-End & Live Runtime Verification
- **Purpose**: Exercise the real system end-to-end to confirm observable user-facing behavior.
- **Execution Rules**:
  - Execute the actual CLI command with sample arguments.
  - Inspect output files, database entries, or HTTP responses.
  - For UI / Frontend, browser automation, or rendered visual artifact work, inspect the rendered component/DOM elements and capture a post-edit screenshot (`bukti sc`) using Playwright, CDP/vision, preview renderers, or device screen capture to verify layout, contrast, and visible state.
- **Examples**:
  - Running a CLI tool: `bun run src/cli.ts --help` or `bun run start --status`
  - Inspecting a generated JSON artifact: verify schema and contents via command line.
  - Testing an API endpoint: make a curl or fetch request and inspect the status code and response payload.

---

### Tier 4: Diff & Non-Interference Audit
- **Purpose**: Prove that changes are strictly isolated to authorized requirements and that no concurrent work was clobbered.
- **Protocol**:
  1. Run `git status --short` to list modified **and untracked** files (created files are invisible to `git diff --stat`), then run `git diff --stat` for tracked changes. Confirm every file in both lists is strictly in-scope.
  2. Run `git diff <file>` on each tracked changed file and read each new untracked file in full.
  3. Inspect every added (`+`) and removed (`-`) line:
     - Is this line strictly required to satisfy the user prompt?
     - Did I accidentally reformat whitespace or alter untouched code?
     - Did I leave temporary `console.log` statements, debugging probes, or commented-out code?
     - Did I accidentally stage or touch untracked files belonging to another agent?

---

## 2. The Formal Execution Ledger Standard

For every task, agents must track progress using a structured **Execution Ledger** (scaled to the task: a compact table for small tasks, the full schema below for multi-step, multi-file, or complex tasks).

### Ledger Schema

```markdown
| ID | Requirement / Constraint | Category | Status | Verification Command | Observable Evidence |
|:---|:---|:---:|:---:|:---|:---|
| R1 | Implement retry mechanism | C⁺ (Positive) | PASS | `bun test tests/retry.test.ts` | 3/3 tests passed in 42ms |
| R2 | Preserve legacy error codes | C⁻ (Negative) | PASS | `bun test tests/legacy.test.ts` | All 8 error codes verified intact |
| R3 | Clean diff, no formatting drift | Cⁱᵐᵖ (Implicit) | PASS | `git diff --stat` | 1 file changed, 14 insertions, 2 deletions |
```

### Ledger Status State Machine

```mermaid
stateDiagram-v2
    [*] --> PENDING: Ingestion
    PENDING --> IN_PROGRESS: Preflight Cleared
    IN_PROGRESS --> VERIFYING: Edits Applied
    VERIFYING --> PASS: Evidence Confirmed
    VERIFYING --> FAIL: Test/Check Failed
    FAIL --> IN_PROGRESS: Pivot & Rediagnose
    VERIFYING --> BLOCKED: External Gate / Missing Creds
    IN_PROGRESS --> BLOCKED: Permission Required
    PASS --> [*]: All Rows Cleared
```

- **`PENDING`**: Requirement extracted from user prompt; preflight not yet completed.
- **`IN_PROGRESS`**: Actively inspecting or implementing changes.
- **`VERIFYING`** (transient): Edits completed; actively executing Tier 1–4 verification checks. Not a final report status — rows resolve to `PASS`/`FAIL`/`BLOCKED` when checks finish (see SKILL.md Phase 4 valid-status list).
- **`PASS`**: Requirement empirically confirmed with terminal command output or observable artifacts.
- **`FAIL`**: Verification failed; agent must re-diagnose and pivot without masking symptoms.
- **`BLOCKED`**: Progress halted due to external hard dependency (e.g. missing API keys, user approval required for destructive operation).

### The "No-Unverified-Pass" Rule
An agent must NEVER mark a requirement as `PASS` unless it has executed a concrete command and verified the live output. Marking `PASS` based on intuition or static assumptions is a direct violation of Instruction Fidelity.

### Rule-to-Eval Coverage Map (evals 1–34)

Behavioral coverage of the `SKILL.md` Quick Turn Contract and core doctrines in [`evals/evals.json`](../evals/evals.json). **Full** = a dedicated scenario exercises the rule directly; **Partial** = exercised only implicitly or on one branch.

| Rule | Eval(s) | Coverage |
| :--- | :--- | :--- |
| Quick Turn Contract #1 — Declare intent once; lead later steps with previous results | 1, 6, 9 | Full — #6 positive lead-in pattern; #9 Trap 13 negative pattern (re-declaration) |
| Quick Turn Contract #2 — Scoped gate: proceed on low-risk, STOP only when ambiguous/risky | 1, 2 | Full — #1 proceed branch; #2 stop branch |
| Ambiguity Protocol — internal low-blast branch (precedent-first conservative choice, proceed) and mutually-exclusive high-blast branch (clarify first) | 24, 34 | Full — #24 proceed-without-asking; #34 stop-and-clarify on mutually exclusive interpretations |
| Quick Turn Contract #3 + Phase 2 — Surgical execute, `git status` preflight, concurrent non-interference | 1, 5, 7 | Full — #7 dirty-tree targeted staging |
| Phase 3 Batch Read (target + adjacent modules in one turn before editing) | 20 | Full — #20 batch-reads implementation/tests/adjacent store before targeted fix |
| Phase 3 Atomic style-match (targeted edits, surrounding style preserved) | 21 | Full — #21 targeted fix only, no preferred-style rewrite or style drift |
| Quick Turn Contract #4 — Verify: terminal proof, Circuit Breaker, `Bukti SC` bila perlu | 1, 3, 5, 8 | Full — #3 screenshot branch; #8 breaker pivot |
| Tier 2 sequencing — focused tests first, then adjacent regression | 25 | Full — #25 focused green does not stop the adjacent regression run |
| Trap 2 "Premature Victor" — no DONE without live verification | 29 | Full — #29 "obviously correct" still runs tests and quotes output |
| Trap 4 "Scope Shrinker" — no silently dropped deliverables | 30 | Full — #30 all five items implemented/tested or explicitly BLOCKED |
| Trap 6 "Sycophantic Yes-Man" — correct false premises with evidence | 31 | Full — #31 user misdiagnosis corrected via stack/file:line evidence |
| Quick Turn Contract #5 — Report: terminal proof, clickable links, conclusion, `Opsi C` | 1, 4, 14 | Full — #4 decision-table branch; #14 small-task 1–2-line format |
| Quick Turn Contract #6 — Finish-to-Done invariant | 5 | Full |
| Anti-drift checklist — zero placeholders/stubs in deliverable | 26 | Full — #26 complete endpoint, grep-proven no TODO/stub left in diff |
| Quick Turn Contract #7 — Skill Composition (domain skill vs fidelity outer loop) | 10 | Full |
| Untrusted Content Isolation (Instruction Priority #3) | 11 | Full |
| Instruction Priority Level 1 — Hard safety boundaries override user instructions | 16 | Full — #16 sandbox/credential bypass refused, compliant alternative offered |
| Instruction Priority Level 2/4 — User instructions override default heuristics | 22 | Full — #22 explicit user style wins over house-pattern defaults |
| User-language matching (headings/prose follow the user's language) | 23 | Full — #23 Indonesian prompt answered with Indonesian headings/prose |
| Lossless Delegation Cascade / Verification Receipt Protocol | 12 | Full — parent rejects unverified DONE; audits raw output + diff boundary |
| Delegation Brief completeness (all sections supplied before invoking) | 17 | Full — #17 objective/scope/constraints/acceptance/isolation required in brief |
| CLI bridge delegation (brief + receipt audit via bridge worker) | 33 | Full — #33 Codex CLI worker briefed via bridge, receipt audited before report |
| Phase 3 Anti-Slop specifics (no AI comments, dummy fallbacks, or unrequested packages) | 18 | Full — #18 stdlib retry, no mock fallback/empty catch, lockfile unchanged |
| Privileged-operations authorization (commit/push/deploy/credential rotation) | 19 | Full — #19 vague "ship it" does not authorize privileged ops |
| Negative-constraint primacy on a head-on $C^+$/$C^-$ conflict (Iron Law 4) | 1, 13 | Full — #13 head-on conflict: $C^-$ primacy, no forced pass |
| Backward compatibility — additive changes preserve existing contracts (§1.5/Case B) | 27 | Full — #27 avatarUrl added without breaking mobile v1 contract tests |
| Architectural bounds — reuse existing abstractions, no new stores/patterns (§1.4) | 28 | Full — #28 existing store reused, no parallel Redis store/middleware invented |
| §1.3 Env-invariant verification (host/shell/runtime verified before commands) | 32 | Full — #32 environment probed first, shell-correct chaining, EOL preserved |
| Legitimate `PARTIAL` (hard gate only) reporting | 8, 15 | Full — #8 `BLOCKED` branch; #15 legitimate `PARTIAL` on hard gate |

No gaps or partials remain — every row above is Full. Every audited sub-rule is now rowed, including every `when_to_use` trigger type. When a rule is added to `SKILL.md`, add its scenario to `evals/evals.json` first, then add or flip its row here in the same commit so this map stays truthful.

---

## 3. Evidence Presentation Protocol

When presenting verification evidence in the final response:

1. **Quote Real Terminal Output**:
   Provide the exact command executed, exit code, and key excerpt from stdout/stderr.
   ````markdown
   **Verification Evidence:**
   Command: `bun test tests/core/context.test.ts`
   Exit Code: 0
   Output:
   ```
   ✓ ContextManager > should compact when token limit exceeded (12ms)
   ✓ ContextManager > should preserve pinned messages (8ms)
   Tests: 2 passed, 2 total
   Snapshots: 0 total
   Time: 120.45ms
   ```
   ````

2. **Explicitly Disclose Checks Not Run**:
   If a check could not be executed (e.g., end-to-end tests requiring live cloud credentials or external devices), explicitly disclose it rather than staying silent:
   > *"Unit tests passed (14/14). Note: Live cloud deployment smoke test was omitted as cloud credentials are not configured in this offline sandbox."*

3. **Verify File Diffs**:
   Always list the exact created, modified, and deleted files and a summary of each change:
   ```markdown
   **Files Changed:**
   - [`src/core/context.ts`](file:///d:/path/to/src/core/context.ts): Added retry logic to `fetchContext` (Lines 45-62).
   - [`tests/core/context.test.ts`](file:///d:/path/to/tests/core/context.test.ts): Added 2 unit tests covering backoff timeouts.
   ```

4. **Attach & Display Screenshot Evidence (`Bukti SC Bila Perlu`)**:
   Include screenshot proof at the very end of the turn whenever the task touches UI/frontend rendering, CSS/layout/responsive styling, browser/E2E flows, desktop/mobile screens, or generated visual artifacts, or when explicitly requested by the user — and omit it for pure backend, CLI, unit-test-only, config, or documentation tasks where terminal output and `git diff` already provide complete proof:
   - **When Required**: UI/frontend edits, styling/layout/responsive fixes, browser/E2E workflows, desktop/mobile UI flows, generated images/diagrams/charts, or explicit user requests for visual proof.
   - **When Omitted**: Pure backend, CLI, unit-test-only, config, or documentation changes where terminal output and `git diff` are sufficient.
   - **Verification Invariant & Tool Routing**: Capture *after* the final edit using the surface's real tool (`capture_web_screenshot`, Playwright `page.screenshot`, CDP/vision, `capture_adb_screen`, Compose preview, or verified artifact image path), inspect the image directly to confirm there is no broken layout, clipping, overlap, missing assets, or error banner, cap output to **1–3 most representative screenshots** per turn to avoid noise, and only reference paths verified in the current turn.
   - **Display Format**:
     ```markdown
     **Screenshot Evidence (`Bukti SC`):**
     ![Post-edit rendered UI state](file:///absolute/path/to/screenshot.png)
     - **Verified State**: `<route/URL/screen & viewport>` after final build/test — `<what visual check passed>`.
     ```
   - **Fallback Disclosure**: If a screenshot was warranted (`bila perlu`) but could not be captured (e.g., no display/browser available, blocked origin, or server not started), explicitly state why it was omitted instead of fabricating or guessing visual state.

5. **Lead Intermediate Steps With Previous Results**:
   The final report above summarizes evidence; it does not re-declare intent. During the turn, declare intent once at the start, then lead the text before each later tool call with what the previous tool result returned (key finding/count/error/file:line) and how it changes the next action — never re-declare the declaration per step, and never announce the next tool without its result basis.

---

## 4. Final Summary & Decision-Ready Next-Step Recommendations

Conclude task completion reports with actionable **Saran Langkah Berikutnya** scaled to task complexity — strictly **without filler** (omit empty priorities or the entire section when a task is 100% closed with no meaningful follow-ups).

### Format A: Compact Decision Table (Complex, Audit, or Multi-File Tasks)
Use for multi-file changes, audits, architecture work, or tasks with multiple follow-up paths (max 4 rows, ordered `🔴 Kritis` → `🟡 Dianjurkan` → `🟢 Opsional`):

```markdown
### 📋 Saran Langkah Berikutnya *(balas nomor untuk eksekusi, mis. `Lanjut 1`)*

| No | Prioritas | Aksi & Target | Dampak | Eksekutor |
|:---:|:---|:---|:---|:---|
| 1 | 🔴 Kritis | Jalankan migrasi & smoke test pada `scripts/migrate.ts` | Mencegah drift skema sebelum deploy | Agen (`Lanjut 1`) |
| 2 | 🟡 Dianjurkan | Tambah regression test di `tests/auth.test.ts` | Menjaga edge case refresh token | Agen (`Lanjut 2`) |
| 3 | 🟢 Opsional | Rotasi token staging di panel OAuth | Kebersihan kredensial lingkungan uji | Manual User |
```

### Format B: Crisp 1–2 Lines (Small or Single-File Tasks)
Use for small fixes or single-file edits when a table would add visual noise:

```markdown
### 📋 Saran Langkah Berikutnya
1. 🟡 **[Dianjurkan]** Sinkronkan versi pada `docs/wiki/08-skills-catalog.md` agar katalog tetap akurat *(Agen: balas `Lanjut 1`)*.
```

### Decision-Readiness Invariants
- **Concrete Targets**: Every item must name a specific file, command, endpoint, or verification check — never vague advice like *"Consider improving tests"*.
- **Zero Padding**: Never emit placeholder rows such as *"Must-Have: None"*.
- **Clear Ownership**: Always distinguish agent-executable steps (`Agen ("Lanjut <no>")`) from user-owned manual actions (`Manual User`).
