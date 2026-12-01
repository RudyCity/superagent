# Release readiness — v1.14.157-rc.1 (Superagent)

- **Date**: 2026-12-01
- **Source**: `main` @ the commit tagged `v1.14.157-rc.1`
- **Version**: `package.json` 1.14.157; Tray `Cargo.toml`, `tauri.conf.json` and the `superagent-tray` `Cargo.lock` block all 1.14.157
- **Scope**: this is the first release after the `--multi` 3-tier retirement, so it also validates the single-agent runtime end to end.
- **Status**: **artifact build is ready to start; publication is NOT approved.** Tag push triggers the multi-OS build; the publish gate then requires the full 15-asset inventory and an explicit operator decision.

## Incident before this candidate: the v1.14.156-rc.1 run (46580915468)

The first attempt at the same source (tag `v1.14.156-rc.1`) built **5 of 6** artifacts and failed only on the Windows NSIS step: the pinned `@tauri-apps/cli@2.12.4` downloaded `nsis_tauri_utils v0.5.3` and rejected it (`hash mismatch of downloaded file`) because that upstream release asset changed after 2.12.4 recorded its SHA-256. Android APK, macOS ARM64 DMG, Linux DEB/AppImage, Chrome ZIPs and the Windows LAN GUI all succeeded. The tag is retained as a failed-build record; GitHub published no release.

The fix is toolchain-only: `@tauri-apps/cli@2.13.0`, which requests `nsis_tauri_utils v0.6.1` and verifies the hash the release publishes today (`83AEDE92…DB96`, re-downloaded and checked). No application code changed.
## What this candidate contains

- Retirement of the `--multi` 3-tier orchestration (Master/Superagent/subagent worktrees → single agent + ephemeral subagents), its MCP/HTTP contract changes, legacy-config tolerance and documentation (ADR-001 superseded, ADR-007, `docs/archive/2026-11-30-multi-3tier-retirement.md`).
- Audit follow-through: late-bound provider transport (fixes the model-fetch regression), removal of the dead master-tier write allowlist, CRLF-safe wiki validator, width-aware collapsed chat previews, and two new fast release guards (`test:guards` + `.github/workflows/quick-guards.yml`).
- Concurrent team work integrated: advisor delivery/panel/replay, transport retry, MCP activity journaling, UI header/layout changes.

## Local gate evidence (this host, Windows x64)

| Gate | Command | Result |
|---|---|---|
| Typecheck | `bun --bun x tsc --noEmit` | exit 0 |
| Build (emit + postbuild) | `bun run build` | exit 0; Core build manifest `78fb029b…`; named MCP launchers version 1.14.157 |
| Tray native compile | `cargo check --manifest-path apps/superagent-tray/src-tauri/Cargo.toml` | exit 0 (`superagent-tray v1.14.157`) |
| Delegate gate | `bun run verify:delegate` | exit 0 (16 files / 156 tests, discovery 2/2 PASS) |
| Extension JS | `bun run verify:extension-js` | exit 0 (20 files) |
| Fast release guards | `bun run test:guards` | 4/4 pass (script imports, manifest parity incl. single Cargo.lock version) |
| Wiki | `bun run wiki:sync` + `bun run wiki:validate` | exit 0, 46/46 links healthy (CRLF-safe now) |
| Manifest parity | `node scripts/verify-unified-release-assets.mjs <empty-dir>` | reaches the inventory assert (all manifest/version assertions passed; inventory is empty by design) |
| Full test suite | `bun run test` | 1141 files passed / 3 failed (environmental, see below); 8962 tests passed, 3 failed, 126 skipped |

Environmental failures that are **not** product regressions, and are expected to be green on CI after a real build:
- `tests/lanClientBuildIdentityUi.test.ts` — needs the LAN Android debug APK rebuilt with the Android SDK + Gradle (local metadata is stale: versionCode 22 vs 23).
- `tests/lanClientPortableBuild.test.ts` — needs the portable LAN Windows archives from the release matrix.
- `tests/motionReleaseSmoke.test.ts` — requires FFmpeg on `PATH` for the real encoder; the suite deliberately fails instead of skipping.

## What can NOT be produced on this host

The unified prerelease contract requires **15 public assets** (14 verified inputs + `SHA256SUMS.txt`) built on the matching native runner:

| Asset | Produced by | Local? |
|---|---|---|
| `SuperAgent_1.14.157_x64-setup.exe` | Windows CI (Tauri NSIS) | possible locally but not certified; must come from the tagged CI run |
| `SuperAgent_1.14.157_aarch64.dmg` | macOS ARM64 CI | no |
| `SuperAgent_1.14.157_amd64.deb`, `_amd64.AppImage` | Linux x64 CI | no |
| `SuperAgent-LAN-Client-<ver>-Windows-x64-setup.exe`, portable zips | Windows CI | no |
| `SuperAgent-LAN-Android-<ver>-debug.apk` + `-metadata.json` | Android CI | no |
| Delegate / SidePanel ZIPs + receipts | `stage-release-extensions.mjs` from tagged manifests | no (must be tagged) |
| `SuperAgent-MCP-Backend-1.14.157-windows-x64.tgz` | MCP backend packaging step | no (CI) |
| `SHA256SUMS.txt` | publish job | no |

## R0–R7 gate status (`docs/guides/runtime-r3-r7-release-gates.md`)

| Gate | Meaning | Status |
|---|---|---|
| R0–R2 | core/runtime remediation prerequisites | delivered in earlier releases; unchanged by this candidate |
| **R3** | independently owned MCP ingress on an isolated test profile | not re-certified in this run; the fast guards cover the registry/inventory contract, not live OAuth ingress |
| **R5** | Windows cold-recovery safety | unchanged; no runtime/owner changes were made by this candidate |
| **R6** | staged release evidence (real assets, checksums, receipts) | **BLOCKED until the tagged multi-OS CI run publishes its artifacts** |
| **R7** | live rollout blockers (signing/notarization, installed-desktop E2E, operator approval) | **BLOCKED**: unsigned/unnotarized prerelease; no installed-desktop certification; no production cutover approval |

Per `.agents/AGENTS.md`, an R0–R7 `blocked` state means **no automatic production cutover**. Building and publishing a prerelease is allowed only after the CI artifacts exist and are verified; promoting a prerelease to a production runtime is not part of this task.

## Exact next steps (operator)

```powershell
# 1. Push the prepared tag to trigger the multi-OS prerelease build (remote action).
git push origin v1.14.157-rc.1

# 2. Watch the tagged run.
gh run list --workflow "release-windows-standalone.yml" --limit 3
gh run watch <run-id> --repo RudyCity/superagent

# 3. The publish job itself normalizes and verifies the exact inventory.
#    It requires: Windows NSIS, macOS DMG, Linux DEB + AppImage, LAN Windows GUI,
#    Android APK + metadata, both extension ZIPs + receipts, MCP backend tgz,
#    both LAN portable zips, and SHA256SUMS.txt (15 assets).
#    Failure here is a publication/provenance failure, not a compile failure:
#    use .github/workflows/recover-unified-release.yml with the same tag/SHA.

# 4. Only after the assets are verified: decide (explicitly) whether to promote
#    the prerelease and whether any R5/R6/R7 evidence changes.
```

## Known residual risk

- The release is unsigned/unnotarized (documented behaviour for prereleases).
- The GitHub-hosted runners, not this workstation, are the only acceptable evidence for Linux DEB/AppImage, macOS DMG, Android APK and Windows NSIS artifacts.
- Three local suites need host tooling/artifacts (above); they are green on CI where those prerequisites exist.
