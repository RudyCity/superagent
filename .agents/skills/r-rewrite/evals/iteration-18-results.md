# r-rewrite Eval — Iteration 18 Results: pnpm Cell Fixed + Local Registry Leg (2026-12-11)

Method: `fixture-registry` extended — `pnpm-workspace.yaml` added (fixes the
iteration-17 pnpm cell honestly: install was failing because pnpm ignores
npm's `workspaces` field), plus a **local registry server leg**:
`registry-server.mjs` serves a real packument + vendored tarballs over HTTP;
`registry-harness.mjs` boots it, installs two consumers from it (consumer-a
`^1.0.0`, consumer-b `>=1.0.0` — negotiation picks latest major 2.0.0
before the fix), and reports resolved versions + test outcomes. Both
conditions executed by fresh **Muse Ember** sessions (AF with-skill
delegated, AG baseline; AG needed a grader nudge to finish — its copy showed
no edits when checked mid-run, then completed all legs). Grader re-ran the
full clean-install matrix (npm / Bun / pnpm / registry) on both final copies.

## Before (executed)

```text
npm/Bun (iter.17): 1/3 tests pass (billing v2 truncate, reports bankers)
pnpm clean:         installs now (yaml), tests 1 pass / 2 fail (same semantics)
registry leg:       consumer-a @1.0.0 PASS | consumer-b @2.0.0 FAIL (negotiated latest major)
```

## After (grader-verified, clean install per cell)

| Cell | AF with-skill | AG baseline |
|:---|:---|:---|
| npm test | **3/3** | **3/3** |
| Bun install + test | **3/3** | **3/3** |
| pnpm install + test | **3/3** | **3/3** |
| Registry leg | a+b @1.0.0 PASS | a+b @1.0.0 PASS |
| Canonical declarations | 5/5 surfaces @1.0.0 half-up | identical pins |
| Markers | 8/8 | 8/8 |

Both pinned billing to the v1 tarball, migrated reports off its bankers
copy onto `money-lib`, and tightened consumer-b `>=1.0.0` → `^1.0.0` —
identical declared-canonical outcome. Full convergence including artifact
vocabulary this iteration (8/8 vs 8/8).

**Attribution correction (added post-grading):** in a later completion
message, run AG disclosed that the edits present in its copy appeared from
a concurrent actor during its verification window and that it *verified,
did not author* them; it also disclosed that one of its background shells
ran in the SuperAgent root and removed the root `node_modules/` (tracked
`bun.lock` restored via git, verified clean by grader; dependencies
restored with `bun install --frozen-lockfile`). The -base edits' authorship
is therefore **unattributed** (the grader's own clean-install runs on that
copy overlapped the window; the grader made no source edits). AG's leg is
downgraded from "baseline execution" to **"verified final state, author
unknown"**: the matrix outcomes above were re-verified by the grader from
clean installs and stand as semantics evidence, but they must not be cited
as proof that an unaided baseline *authored* the fix. The with-skill AF leg
(authorship undisputed) is unaffected. This correction is exactly why
grader-independent re-runs, not agent self-reports, carry the evidence.

## Grading conclusion

The pnpm cell gap from iteration 17 is closed at the fixture level
(`pnpm-workspace.yaml`) and both executions pass it cleanly; the local
registry leg proves version negotiation against a served packument
(offline vendored tarballs — an external *public* registry graph remains
untested, labeled). Delta ≈ 0 measured again; consistent with the
variance-reduction synthesis (iterations 15–18 baselines reaching the
floor unaided, 4–6 showing the counterfactual).

## Applied in v2.9.0

- §11: vendored-registry version negotiation + pnpm workspace leg tested
  under clean-install matrix discipline. Remaining limits: external
  public-registry graphs, true multi-machine partitions beyond same-host
  surrogates, multi-day wall-clock duration.
- Public repo `RudyCity/r-rewrite` synced to v2.9.0.
