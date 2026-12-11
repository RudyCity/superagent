# r-rewrite

Force bigger, measurably better changes instead of timid incremental patches.

When the root cause of a problem is structural — duplicated implementations,
god-modules, legacy paths kept alive by inertia, the same bug class recurring
because the design invites it — `r-rewrite` forbids the comfortable small
patch and mandates a clean-slate replacement with quantitative proof:

- **Rewrite-Justification Gate** — rewrites must be earned by structural
  evidence; unjustified churn and localized bugfixes are rejected.
- **8 Laws of Forced Betterment** — baseline before "better", first-principles
  design, delete-before-add with an explicit Kill List, exactly one
  implementation after a bounded migration, sacred external contract,
  prove-it-or-revert-it, finish the replacement.
- **6-phase workflow** — Baseline → Characterization Lock → Clean-Slate
  Design → Build → Parity + Improvement Proof → Cutover & Deletion.
- **Blast-Radius Dial + migration strategies** — Parallel Build, Strangler,
  Vacuum, Big-Bang, chosen by evidence and capped by user scope consent.

## Layout

| Path | Purpose |
|:---|:---|
| `SKILL.md` | Doctrine, laws, gate, workflow, modes, checklist (v3.11.0) |
| `references/rewrite-playbook.md` | Templates (baseline sheet, Kill List, targets, proof table), metric catalog, sweep commands |
| `references/strategy-matrix.md` | Migration strategy selection, blast-radius dial, failure-mode playbook F1–F5 |
| `references/worked-example.md` | Miniature end-to-end run (3 date formatters → 1) |
| `scripts/baseline.ps1` | Deterministic before/after metric capture (files, LOC, largest files, duplicate-basename signal) |
| `evals/evals.json` | 3 trigger prompts with gradeable assertions for with-skill vs baseline regression checks |

## Trigger examples

- "Rewrite this module from scratch, don't patch it"
- "Rombak total subsystem X, bongkar pasang"
- "This is the third workaround in this file — replace the design"
- "Should we rewrite X or keep patching?" (audit mode)
