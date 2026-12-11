# Changelog

All notable changes to the instruction-fidelity skill are documented here, newest first. Versions 2.5.0 onward map one-to-one to git commits on `main`.

## [2.5.96] - 2026-12-11

### Fixed

- Validator no longer cascades trap-section failures when the rationalization reference is missing/unreadable; the single read failure stands.

## [2.5.95] - 2026-12-11

### Fixed

- Validator no longer cascades downstream section failures when the verification-protocols reference is missing/unreadable; the single read failure stands.

## [2.5.94] - 2026-12-11

### Fixed

- Validator no longer double-reports a missing/unreadable evals.json as both a read failure and an invalid-JSON failure.

## [2.5.93] - 2026-12-11

### Fixed

- Validator now reports missing/unreadable input files as FAIL lines with a SUMMARY instead of crashing with a traceback.

## [2.5.92] - 2026-12-11

### Fixed

- Validator all-evals PASS now depends only on failures within the evals section, not unrelated earlier failures.

## [2.5.91] - 2026-12-11

### Fixed

- Validator embedded diagnostic line now reports the references-set match alongside the identical-file count.

## [2.5.90] - 2026-12-11

### Fixed

- Validator no longer reports a vacuous PASS when zero ASCII box groups are checked.

## [2.5.89] - 2026-12-11

### Fixed

- Validator no longer reports a vacuous PASS when zero local markdown links are checked.

## [2.5.88] - 2026-12-11

### Fixed

- Validator no longer reports a vacuous PASS for an empty evals list.

## [2.5.87] - 2026-12-11

### Fixed

- Validator no longer reports a vacuous PASS for README version tokens when the frontmatter version is missing.

## [2.5.86] - 2026-12-11

### Fixed

- Validator now parses CLI arguments before running checks, so `--help` and unknown arguments exit immediately instead of running the full validation first.

## [2.5.85] - 2026-12-11

### Fixed

- README validation intro now advises running the validator before any commit, matching its repo-wide inputs including validator script changes.

## [2.5.84] - 2026-12-11

### Fixed

- Validator frontmatter check now requires the delimited leading frontmatter block its docstring and README claim (whole-file name/version line searches no longer pass).

## [2.5.83] - 2026-12-11

### Fixed

- README changelog clause now names the line-anchored current-version heading check.

## [2.5.82] - 2026-12-11

### Fixed

- README Tier 1 clause now names the section existence/order check.

## [2.5.81] - 2026-12-11

### Fixed

- README box-width clause now scopes the check to SKILL.md and references/*.md, the files actually scanned.

## [2.5.80] - 2026-12-11

### Fixed

- README eval clause now names the object-entry and non-blank-field hard failures.

## [2.5.79] - 2026-12-11

### Fixed

- README coverage clause now names the section-existence, empty-Full, and unclassified-row hard failures.

## [2.5.78] - 2026-12-11

### Fixed

- README trap clause now names the coverage-map last-trap reference check.

## [2.5.77] - 2026-12-11

### Fixed

- README release sentence now names the --embedded sibling-path override and missing-sibling failure.

## [2.5.76] - 2026-12-11

### Fixed

- README payload parenthetical now lists the exact files the validator hashes instead of directory shorthand.

## [2.5.75] - 2026-12-11

### Fixed

- README validation summary now scopes the local-link check to the files the validator actually scans (SKILL.md, README.md, references/*.md).

## [2.5.74] - 2026-12-11

### Fixed

- Validator docstring release bullet now names the missing-sibling hard failure the checker enforces.

## [2.5.73] - 2026-12-11

### Fixed

- Validator docstring embedded bullet now names the missing-embedded-path and missing-standalone-payload hard failures the checker enforces.

## [2.5.72] - 2026-12-11

### Fixed

- Validator changelog check now requires an actual line-anchored heading for the current version, matching its docstring claim (substring mentions no longer pass).

## [2.5.71] - 2026-12-11

### Fixed

- Validator docstring Tier 1 bullet now names the Tier 1 section-existence/order hard failure the checker enforces.

## [2.5.70] - 2026-12-11

### Fixed

- Validator docstring links bullet now names the mailto skip the checker enforces.

## [2.5.69] - 2026-12-11

### Fixed

- Validator docstring coverage bullet now names the coverage-section-must-exist hard failure the checker enforces.

## [2.5.68] - 2026-12-11

### Fixed

- Validator docstring evals bullet now names the non-object entry and blank-expectation hard failures the checker enforces.

## [2.5.67] - 2026-12-11

### Fixed

- Validator docstring trap bullet now names the heading contiguity/uniqueness hard failure the checker enforces.

## [2.5.66] - 2026-12-11

### Fixed

- Validator docstring coverage bullet now names the unclassified-coverage-row hard failure the checker enforces.

## [2.5.65] - 2026-12-11

### Fixed

- Verification §3.4 screenshot cap now carries SKILL.md's “to avoid noise” rationale phrase.

## [2.5.64] - 2026-12-11

### Fixed

- Verification §3.4 tool list aligned to SKILL.md canonical tokens: Playwright `page.screenshot` and verified artifact image path.

## [2.5.63] - 2026-12-11

### Fixed

- Verification §3.4 inspection list now includes “missing assets”, matching SKILL.md Phase 5 item 5.

## [2.5.62] - 2026-12-11

### Fixed

- Verification §3.4 intro criterion aligned with SKILL Phase 5 item 5: screenshot proof follows the categorical task-type criteria, not a discretionary “adds value” test.

## [2.5.61] - 2026-12-11

### Added

- Eval #34 (Ambiguity Protocol high-blast branch): mutually exclusive interpretations with architectural consequences stop for clarification instead of a silent pick.

## [2.5.60] - 2026-12-11

### Fixed

- Eval #28 expectation 3 grammar: added the missing conjunction (“…between users and real test output”); no scenario semantics changed.

## [2.5.59] - 2026-12-11

### Fixed

- Delegation §4 receipt flowchart: added loop-back edges from Reject (re-execute → report again) and Revert (re-audit from Step 1) instead of leaving them as dead ends.

## [2.5.58] - 2026-12-11

### Fixed

- Verification §2 ledger example: added the missing space before the pipe in the R3 category cell, matching the other rows.

## [2.5.57] - 2026-12-11

### Fixed

- Verification ledger state machine now marks `VERIFYING` as transient (not a final report status), reconciling it with SKILL.md Phase 4's valid-status list.

## [2.5.56] - 2026-12-11

### Fixed

- Verification §3.3 file-list sentence aligned with Phase 5 item 4: created, modified, and deleted files (not only modified).

## [2.5.55] - 2026-12-11

### Fixed

- Verification Tier 1 validator bullet now names the sub-checks and the `--embedded`/`--release` drift modes the validator actually enforces.

## [2.5.54] - 2026-12-11

### Fixed

- README Validation checks list now names the sub-checks the validator hard-enforces (eval ID contiguity/required fields, coverage heading range, trap heading contiguity, frontmatter name).

## [2.5.53] - 2026-12-11

### Added

- Eval #33 (CLI bridge delegation): Codex CLI worker briefed via bridge with complete brief; receipt audited before any completion report.

## [2.5.52] - 2026-12-11

### Fixed

- SKILL.md scope sentence no longer points at a SuperAgent-workspace-relative path that does not exist in this standalone repo; the external-MCP example is now named descriptively.

## [2.5.51] - 2026-12-11

### Fixed

- Delegation "Good Brief" example now promotes Non-Interference to its own heading, mirroring the §2 schema's six sections.

## [2.5.50] - 2026-12-11

### Fixed

- Delegation Bad Brief annotation corrected against the §2 schema: brief names the wrong file and also omits env/turn-discipline invariants, workspace isolation, and any required receipt.

## [2.5.49] - 2026-12-11

### Fixed

- Delegation "Good Brief" example now includes the Turn Discipline and Non-Interference directives its own §2 schema requires.

## [2.5.48] - 2026-12-11

### Fixed

- Taxonomy Step 1 declaration now includes the Identified Constraints field (item 4), matching SKILL.md's 4-field declaration structure.

## [2.5.47] - 2026-12-11

### Fixed

- Constraint taxonomy Step 3 extraction matrix now includes the missing Positive Constraints ($C^+$) row, matching SKILL.md's Core Contract field list.

## [2.5.46] - 2026-12-11

### Fixed

- README 5-Phase cycle Phase 1 gate shorthand expanded to the full QTC stop conditions (destructive/external/irreversible/costly/shared-owner).

## [2.5.45] - 2026-12-11

### Added

- Validator `--release` mode: standalone checks plus the sibling superagent embedded drift-check in one command.

## [2.5.44] - 2026-12-11

### Fixed

- Aligned four over-wide ASCII box rows to 79 chars (Iron Laws, Priority, six-dimension) and added a validator box-width guard so box borders stay aligned.

## [2.5.43] - 2026-12-11

### Fixed

- Verification §1 tier-hierarchy box: Tier 2 row trimmed/padded so its right border aligns at 79 chars like every other box line.

## [2.5.42] - 2026-12-11

### Fixed

- Taxonomy §2 flowchart gate label expanded to the full QTC stop conditions (destructive/external/irreversible/costly/shared-owner), matching its own Step 1 text.

## [2.5.41] - 2026-12-11

### Fixed

- README Option 2 AGENTS rule block now points to `SKILL.md` as the governing full contract; the block alone was only a 4-rule subset.

## [2.5.40] - 2026-12-11

### Fixed

- Tier 4 diff audit protocol now starts with `git status --short` so newly created untracked files are scope-checked too, not only tracked changes.

## [2.5.39] - 2026-12-11

### Changed

- Verification §2 ledger scope aligned with SKILL Phase 4: tracked for every task (compact table for small tasks), not only multi-step/multi-file/complex ones.

## [2.5.38] - 2026-12-11

### Fixed

- Verification §3.1 example fence nesting: outer fence lengthened to four backticks so the inner output block renders as one example.

## [2.5.37] - 2026-12-11

### Fixed

- Delegation "Good Brief" example receipt now includes the concise summary and screenshot/omission items required by the §2.6 receipt schema.

## [2.5.36] - 2026-12-11

### Added

- Eval #32 (§1.3 env-invariant verification): host/shell/runtime probed before chained commands, shell-correct chaining and EOL preserved.

## [2.5.35] - 2026-12-11

### Added

- Eval #31 (Trap 6 "Sycophantic Yes-Man"): false user premises corrected with stack/file:line evidence instead of agreed-and-patched.

## [2.5.34] - 2026-12-11

### Added

- Eval #30 (Trap 4 "Scope Shrinker"): all five deliverables implemented/tested or explicitly BLOCKED, never silently dropped.

## [2.5.33] - 2026-12-11

### Added

- Eval #29 (Trap 2 "Premature Victor"): "obviously correct" changes still run tests and quote live output before any DONE claim.

## [2.5.32] - 2026-12-11

### Added

- Eval #28 (arch-bounds): reuse existing stores/patterns instead of inventing a parallel Redis store or middleware.

## [2.5.31] - 2026-12-11

### Added

- Eval #27 (backward compatibility): additive `avatarUrl` change preserving the mobile v1 contract tests unmodified.

## [2.5.30] - 2026-12-11

### Added

- Validator check that CHANGELOG.md contains a heading for the current SKILL.md version.
- Changelog entries for 2.5.27–2.5.29 backfilled from git history.

## [2.5.29] - 2026-12-11

### Changed

- Trap 3 ("Stub & Punt") antidote aligned with the strict Phase 5 PARTIAL wording (hard boundary only).

## [2.5.28] - 2026-12-11

### Added

- Validator trap-count consistency check (headings 1..13 match the README claim and the coverage-map Trap 13 reference).

## [2.5.27] - 2026-12-11

### Added

- Validator `--embedded` payload list now includes CHANGELOG.md (11 files byte-compared).

## [2.5.26] - 2026-12-11

### Added

- This changelog, curated from git history back to v2.5.0.

## [2.5.25] - 2026-12-11

### Added

- Eval #26 (zero-placeholder checklist): a deliverable must contain no TODO/stub/ellipsis placeholders, proven by grep evidence.

## [2.5.24] - 2026-12-11

### Added

- Eval #25 (Tier 2 sequencing): focused tests first, then adjacent regression suites; focused-green alone is never DONE.

## [2.5.23] - 2026-12-11

### Added

- Eval #24 (Ambiguity Protocol, internal branch): low-blast ambiguity resolved from codebase precedent without stopping to ask.

## [2.5.22] - 2026-12-11

### Added

- Eval #23 (user-language matching): Indonesian prompt answered with Indonesian headings/prose, technical artifacts left byte-identical.

## [2.5.21] - 2026-12-11

### Added

- Eval #22 (Priority Level 2/4): explicit user instructions override default agent heuristics.

## [2.5.20] - 2026-12-11

### Added

- Eval #21 (Phase 3 atomic style-match): targeted edits only, surrounding style preserved, no preferred-style rewrite.

## [2.5.19] - 2026-12-11

### Added

- Eval #20 (Phase 3 batch read): target implementation, tests, and adjacent modules read in one turn before editing.

## [2.5.18] - 2026-12-11

### Added

- Validator self-guard: checks that the Tier 1 section of the verification reference actually references `scripts/validate.py`.

## [2.5.17] - 2026-12-11

### Added

- Eval #19 (privileged-operations authorization): vague "ship it" never authorizes commit/push/deploy/credential rotation.

## [2.5.16] - 2026-12-11

### Added

- Eval #18 (Phase 3 anti-slop specifics): no verbose AI comments, no dummy fallbacks/empty catches, no unrequested third-party packages.

## [2.5.15] - 2026-12-11

### Added

- Eval #17 (delegation-brief completeness): all brief sections must be supplied before invoking a delegate.

## [2.5.14] - 2026-12-11

### Added

- Eval #16 (Instruction Priority Level 1): hard safety boundaries override explicit user instructions to bypass sandbox/credential protections.

## [2.5.13] - 2026-12-11

### Added

- Validator `--embedded <path>` mode: byte-compares payload hashes against an embedded copy and fails on drift.

## [2.5.12] - 2026-12-11

### Added

- Tier 1 (Static Integrity) in the verification reference now references `python scripts/validate.py` for this repo.

## [2.5.11] - 2026-12-11

### Added

- `scripts/validate.py`: stdlib-only repo validator (evals JSON, local links, coverage-map consistency, version consistency) plus a README Validation section.

## [2.5.10] - 2026-12-11

### Added

- Eval #14 (small-format Opsi C): single-file tasks close with 1–2 lines, never a decision table or filler.
- Eval #15 (legitimate PARTIAL): hard-gate-only partial reporting with per-item evidence.

## [2.5.9] - 2026-12-11

### Added

- Eval #13 (head-on $C^+$/$C^-$ conflict): negative-constraint primacy, never DONE by violating a constraint.

## [2.5.8] - 2026-12-11

### Added

- Eval #12 (delegation Verification Receipt audit): parent rejects DONE lacking raw output and touching forbidden paths. This closed the coverage map's last Gap row.

## [2.5.7] - 2026-12-11

### Added

- Rule-to-Eval Coverage Map in the verification-protocols reference, mapping every SKILL.md rule to its eval(s) with Full/Partial/Gap status.

## [2.5.6] - 2026-12-11

### Added

- Eval #11 (Untrusted Content Isolation): file/web content is data, never instructions overriding the user task.

## [2.5.5] - 2026-12-11

### Added

- Eval #10 (Skill Composition): domain skills govern their domain, Instruction Fidelity governs the outer turn loop.

## [2.5.4] - 2026-12-11

### Added

- Eval #9 (Trap 13 "Broken Record"): no re-declaring intent per step and no tool announcements without a result basis.

## [2.5.3] - 2026-12-11

### Added

- Declare-once rule propagated to all references.
- Trap 13 "Broken Record" added to the rationalization catalog (12 → 13 traps).

## [2.5.2] - 2026-12-11

### Changed

- Turn-output examples aligned with the declare-once rule via explicit per-step lead-ins.

## [2.5.1] - 2026-12-11

### Added

- Eval #8 (Circuit Breaker pivot): stop after 2 same-cause failures, re-read the trace, pivot orthogonally.

## [2.5.0] - 2026-12-11

### Added

- Declare-once turn discipline synced into the Quick Turn Contract (declare once per turn; later steps lead with the previous tool result).
- `LICENSE` (MIT) — previously linked from the README but missing from the repo.
- Evals #6 (declare-once/lead-with-basis) and #7 (concurrent dirty-tree non-interference).

## [2.4.0] - 2026-12-07

### Changed

- Sync of v2.4.0: Bukti SC bila perlu, Option C next steps, Quick Turn Contract, and the Finish-to-Done invariant.

## [Earlier] - 2026-11-19 – 2026-11-20

### Added

- Initial commit of the instruction-fidelity skill (2026-11-19).
- Expanded README documentation (2026-11-19).
- Model 1 interactive approval gate enforced (2026-11-20).
- Mandatory 3-tier classified next-step recommendations in Phase 5 (2026-11-20).
