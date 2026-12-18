# SuperAgent

**A terminal-native AI assistant for research, writing, automation, software development, and supervised workflows.**

<p align="center">
  <a href="https://github.com/RudyCity/superagent/releases"><img alt="GitHub releases" src="https://img.shields.io/github/v/release/RudyCity/superagent?style=flat-square"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/RudyCity/superagent?style=flat-square"></a>
  <a href="https://ko-fi.com/rudycity"><img alt="Support on Ko-fi" src="https://img.shields.io/badge/Support-Ko--fi-ff5e5b?style=flat-square"></a>
  <a href="https://www.rust-lang.org"><img alt="Rust Core host" src="https://img.shields.io/badge/core-Rust%202021-dea584?style=flat-square&logo=rust&logoColor=black"></a>
  <a href="https://github.com/rune-rs/rune"><img alt="Rune application logic" src="https://img.shields.io/badge/logic-Rune%200.14-6D4AFF?style=flat-square"></a>
  <a href="https://bun.sh"><img alt="Bun CLI shell" src="https://img.shields.io/badge/TUI%20shell-Bun%201.4.2-black?style=flat-square"></a>
  <a href="https://github.com/RudyCity/t-line"><img alt="Desktop companion" src="https://img.shields.io/badge/desktop-t--line-00D1B2?style=flat-square"></a>
</p>

<p align="center">
  <img src="assets/Video_SuperAgent.gif" alt="SuperAgent terminal interface demonstration">
</p>

SuperAgent combines a local CLI/Core runtime with authorized tools, multi-project MCP integration, Chrome CDP/Delegate coordination, plugin extensions, shared team coordination, optional desktop companions, and consent-based local-network support. Some features are experimental, available only in source, and not yet included in published installers.

**Runtime, 1.30.x line:** the Core that serves every session is **native** — a Rust host executing request logic written in [Rune](https://github.com/rune-rs/rune). Bun/TypeScript no longer serves traffic; it now ships the Ink TUI/CLI shell, the build and release tooling, and the Chrome extensions. The split, the binaries and the measured footprint are in [Rust + Rune runtime](#rust--rune-runtime).

**Release status (3 December 2026):** The latest published GitHub Release is **[v1.15.39-rc.1](https://github.com/RudyCity/superagent/releases/tag/v1.15.39-rc.1)**, a unified prerelease with multi-OS standalone installers, Chrome extensions, and portable LAN companion assets. All independent build jobs and the publication gate enforce SHA-256 checksum integrity; 15 assets include Windows, macOS, Linux, Chrome Delegate & SidePanel, Android, Windows LAN GUI/CLI (setup + portable), the Windows x64 MCP backend bundle, and `SHA256SUMS.txt`. Older prereleases remain available. **Downloading or installing this release does not automatically deploy, restart, or assume ownership of an existing Core, MCP, or Delegate session.**

**Navigate:** [Runtime](#rust--rune-runtime) · [Downloads](#downloads-and-release-status) · [Quick start](#quick-start-from-source) · [Capabilities](#capabilities) · [Plugins & team](#plugins-and-team-coordination) · [Managed Chrome CDP](#managed-chrome-cdp-and-human-supervision) · [Security](#security-model) · [Development](#development-and-verification) · [Documentation](#documentation)

## Rust + Rune runtime

The serving Core is a Rust binary with its application logic in Rune. Rust owns everything that touches the operating system; the Rune script owns the request decisions that used to live in `server.ts`/`serverRoutes.ts`.

| Piece | Language | Owns |
| --- | --- | --- |
| `apps/superagent-core/crates/sa-core` | Rust 2021 | HTTP/SSE sockets, SQLite (`rusqlite`, bundled), TLS (`rustls`), WebSocket (`tungstenite`), AES-GCM secrets, ZIP/PDF handling, provider transports, tool executors, process spawning — 58 modules |
| `apps/superagent-core/crates/sa-core/src/core.rn` | Rune | Routing, token/auth decisions, request validation, response shaping, session binding (409 `SESSION_BOUND_ELSEWHERE`), capabilities descriptor, prompt assembly, turn accept/dispatch |
| `sa_*` natives (`rune_natives.rs`) | Rust → Rune | The bridge: each host capability is one native the script resolves at load |
| `apps/superagent-mcp`, `-acp`, `-wizard` | Rust + Rune | MCP stdio/gateway, ACP server and setup wizard, each embedding its own script (`mcp.rn`, `acp.rn`, `wizard.rn`) |
| `superagent-daemon` (`daemon_jobs.rs`, `daemon_exec.rs`) | Rust | Cron/job store, scheduled execution, skill gates and notify adapters |
| `apps/superagent-tray` | Rust (Tauri) | Desktop tray, verified update manager, service lifecycle, LAN devices |
| `src/` (TypeScript) | Bun | Ink TUI/CLI shell — a client of the native Core over HTTP/SSE — plus build/release scripts, plugins and Chrome extensions |

`cargo build --release --manifest-path apps/superagent-core/Cargo.toml` produces `superagent-core`, `superagent-mcp`, `superagent-acp`, `superagent-daemon`, `superagent-wizard`, `mcp-tunnel-anchor` and `mcp-named-owner` (measured 21.4, 20.5, 20.2, 5.5, 20.0, 2.1 and 1.9 MB on Windows x64). The Windows installer embeds all seven; `bun scripts/install-superagent-tray.ts --build` stages Core/MCP/ACP/daemon/wizard into `~/.superagent-r/bin`, and the tunnel launchers are emitted with the pinned bundle manifest by `bun scripts/build-mcp-named-launchers.ts`.

**Why the rewrite, in measured numbers.** The TypeScript Core paid a JSC startup floor before doing any work: 331k LOC across 1,138 files, 136.1 MB idle Working Set, a 1.43 GB `node_modules` tree, and per-module lazy-import patches on the attach path that only treated the symptom. Comparing like for like during the migration, the native Core measured 12.5 MB idle Working Set and 2,874 ms startup against 136.6 MB and 3,527 ms, stayed at 21–25 MB Working Set across a 60-turn release-binary soak and ~22 MB across six concurrent sessions, and the release profile is trimmed to a ≤50 MB binary gate. The native suite recorded 86 tests green. Every contract (C1–C80+), parity diff and slice evidence is in the [migration ledger](docs/plans/2026-12-12-core-rune-rust-rewrite.md) and the [native Core README](apps/superagent-core/README.md).

TypeScript remains as an explicit fallback, not the default: the deprecated `SUPERAGENT_TUI_BACKEND=ts` opt-in and the Core-unavailable path can still run the old in-process agent, and the wizard's OAuth browser flow is still TypeScript. The separate Rune TUI from the earlier branch is archived at `archive/superagent-attach/`; the default terminal UI is Ink speaking to the native Core.

**Published installers predate this.** The latest published tag recorded above (v1.15.39-rc.1, 3 December 2026) packages the Bun/TypeScript Core; the Rust+Rune binaries are built from source on `main` (1.30.7). A checksum-verified download is not automatically the native runtime described here — check which Core an installer bundles before assuming it.

## Downloads and release status

The [GitHub Releases page](https://github.com/RudyCity/superagent/releases) contains this latest unified prerelease and earlier versions. GitHub's `/releases/latest` endpoint only selects stable releases, so use the explicit versioned link below. A Git commit or tag by itself is not a published installer.

| Release channel | Status | What is available |
| --- | --- | --- |
| **[SuperAgent v1.15.39-rc.1](https://github.com/RudyCity/superagent/releases/tag/v1.15.39-rc.1)** | **Latest published unified prerelease** | Windows x64 NSIS (v1.15.39), macOS ARM64 DMG (v1.15.39), Linux x64 DEB + AppImage (v1.15.39), Chrome Delegate 1.10.2 + SidePanel 2.0.0 ZIPs and receipts, Windows LAN receiver GUI 0.2.2 (setup + portable), Android LAN 0.10.6 Device QR APK/metadata, Windows x64 MCP backend bundle (v1.15.39), and SHA-256 checksums (15 assets). |
| **Source on `main`** | **Development only** | Subsequent source work and tests may not be in the published tag. Builds are not auto-installed, deployed, or promoted into production. |

**[Browse published GitHub Releases](https://github.com/RudyCity/superagent/releases)**. Generated files under `artifacts/` are intentionally Git-ignored; build output alone is not a published release.

### Direct downloads — v1.15.39-rc.1

| Platform / component | Published file |
| --- | --- |
| Windows 10/11 x64 · standalone Tray/Core/CLI/Bun | [SuperAgent_1.15.39_x64-setup.exe](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/SuperAgent_1.15.39_x64-setup.exe) |
| macOS Apple Silicon | [SuperAgent_1.15.39_aarch64.dmg](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/SuperAgent_1.15.39_aarch64.dmg) |
| Linux x64 · Debian/Ubuntu | [SuperAgent_1.15.39_amd64.deb](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/SuperAgent_1.15.39_amd64.deb) |
| Linux x64 · portable | [SuperAgent_1.15.39_amd64.AppImage](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/SuperAgent_1.15.39_amd64.AppImage) |
| Chrome Delegate 1.10.2 | [superagent-delegate-1.10.2.zip](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/superagent-delegate-1.10.2.zip) |
| Chrome SidePanel 2.0.0 | [superagent-sidepanel-2.0.0.zip](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/superagent-sidepanel-2.0.0.zip) |
| Android LAN Device QR · debug preview | [SuperAgent-LAN-Android-0.10.6-device-qr-debug.apk](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/SuperAgent-LAN-Android-0.10.6-device-qr-debug.apk) |
| Windows LAN receiver GUI · unsigned preview installer | [SuperAgent-LAN-Client-0.2.2-Windows-x64-setup.exe](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/SuperAgent-LAN-Client-0.2.2-Windows-x64-setup.exe) |
| Windows LAN GUI Portable · standalone companion | [superagent-lan-windows-portable-x64.zip](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/superagent-lan-windows-portable-x64.zip) |
| Windows LAN CLI Portable · receiver | [superagent-lan-client-windows-x64.zip](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/superagent-lan-client-windows-x64.zip) |
| Windows x64 MCP backend bundle | [SuperAgent-MCP-Backend-1.15.39-windows-x64.tgz](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/SuperAgent-MCP-Backend-1.15.39-windows-x64.tgz) |
| Checksum manifest | [SHA256SUMS.txt](https://github.com/RudyCity/superagent/releases/download/v1.15.39-rc.1/SHA256SUMS.txt) |

The release also contains Chrome ZIP receipts and Android Gradle metadata. Verify each downloaded file against `SHA256SUMS.txt` **before installation**. These are prerelease packages, not production R0–R7 certification.

### Unified Update Manager — all release components (shipped in v1.15.39-rc.1)

Open **Updates & Releases** in the desktop Tray (or **Check for Updates** in its native menu). This now supports **independent, per-component verified downloads**, not just the SuperAgent main installer.

| Component | Version checked | Action |
| --- | --- | --- |
| SuperAgent Tray + Core + CLI | Compares the **running Tray** with the official release | Verified installer for current Windows x64, macOS ARM64 or Linux x64 |
| Windows installer, macOS DMG, Linux DEB and AppImage | Release version for each OS | Download for a different computer, without attempting local installation |
| Chrome Delegate and Chrome SidePanel | Each ZIP has its **own extension version** | Download separately; unpack and load/reload through `chrome://extensions` after sessions finish |
| Android LAN Client | Independently versioned APK | Download, transfer to Android and approve in the phone's package installer |
| Windows LAN Receiver GUI | Independently versioned Windows installer | Download; install manually on a standard Windows user session after transfers finish |

The manager selects **only approved filenames** from `RudyCity/superagent`, checks the official release's `SHA256SUMS.txt`, and **revalidates the tag, exact filename and hash on every download**. Files go to `~/Downloads/SuperAgent/updates/` (Windows: `%USERPROFILE%\\Downloads\\SuperAgent\\updates\\`), using a verified partial file and an atomic, no-overwrite finish. Unrecognized components, corrupted existing downloads, duplicate versions and mismatched checksums are rejected.

**Installation is an independent, user-approved step.** Unpacked Chrome extensions cannot be silently replaced from the Tray; Android APK installation requires approval on the phone; native installers are not launched automatically. Core, MCP, OAuth, Delegate, Tray and active LAN transfers are never stopped as a side effect of checking or downloading. Where a companion app's installed version cannot be reliably queried, the UI says **Installed version unknown**, rather than inventing an update status. Tagged native builds embed their release-candidate tag, so a newer `rc` correctly appears as an update even when the base version number has not changed; development builds without tag provenance are explicitly marked **unverified build**.

**Shipping status:** The verified per-component download manager ships in the native **v1.15.39-rc.1** Tray. Existing older installations do **not** acquire it until manually updated. Checking or downloading does not start an installer, replace Chrome extension source, install the APK, or restart active Core/MCP/Delegate sessions. See [Unified Update Manager](docs/guides/verified-update-system.md) for integrity controls and guidance.

### Windows installer: verify before running

Download `SuperAgent_1.15.39_x64-setup.exe` and `SHA256SUMS.txt` from the [unified v1.15.39-rc.1 prerelease](https://github.com/RudyCity/superagent/releases/tag/v1.15.39-rc.1). Verify the installer:

```powershell
Get-FileHash .\SuperAgent_1.15.39_x64-setup.exe -Algorithm SHA256
```

Expected SHA-256 of the published Windows x64 installer:

Match the calculated hash against the entry in `SHA256SUMS.txt`.

Run the installer on **Windows 10/11 x64**, then launch SuperAgent from the Start menu or a new terminal. The standalone installer bundles Core, the CLI, Bun, and its production packages; users do not need global Bun or Node.js for this package. Optional tools/models may require separate dependencies.

This is an unsigned release candidate: Windows SmartScreen may warn. **Verify the source and checksum; do not blindly bypass security warnings.** See the [Windows standalone guide](docs/guides/windows-standalone-installer.md).

### macOS ARM64 and Linux x64: verified standalone prerelease

Download the DMG, DEB or AppImage and `SHA256SUMS.txt` from [v1.15.39-rc.1](https://github.com/RudyCity/superagent/releases/tag/v1.15.39-rc.1). Match the checksum entry for your file. On macOS use `shasum -a 256 SuperAgent_1.15.39_aarch64.dmg`; on Linux use `sha256sum SuperAgent_1.15.39_amd64.AppImage` or `sha256sum SuperAgent_1.15.39_amd64.deb`. Do not install files with mismatched checksums.

The Linux DEB is for Debian/Ubuntu-compatible x64 distributions; the AppImage is a portable x64 alternative (make it executable before running). The macOS DMG is for Apple Silicon only. macOS is not notarized, so Gatekeeper may warn. Both Chrome extension ZIPs are separate Developer-mode packages, not Chrome Web Store publications. These are **prereleases**, not a production runtime cutover.

### LAN previews: separate downloads, not production-certified

The [unified v1.15.39-rc.1 release](https://github.com/RudyCity/superagent/releases/tag/v1.15.39-rc.1) includes a **Windows LAN receiver GUI 0.2.2** installer and standalone portable zip packages (`superagent-lan-windows-portable-x64.zip`, `superagent-lan-client-windows-x64.zip`), plus an **Android LAN 0.10.6-device-qr debug APK** with matching Gradle metadata. The Android client supports camera-free QR pairing and background connection; pairing, screen sharing and remote input still require device-side consent and permissions. These are standalone preview packages, not included in the main Windows NSIS installer and not yet Google Play / production deployment artifacts. The APK is debug-signed; physical-device interoperability, release signing, and operator acceptance are separate gates.

Pairing requires a network-segment name for discovery, TLS fingerprint verification, short-lived pairing, and explicit device-owner approval. The segment is only a discovery filter, **not authentication**. Follow the [LAN client guide](docs/guides/superagent-lan-client.md).

## Quick start from source

Requirements: [Bun](https://bun.sh) **1.4.2 or newer** for the TUI/CLI shell and build scripts, a **Rust toolchain** (stable, edition 2021) plus a C toolchain for the native Core — `rusqlite` compiles its bundled SQLite, so Windows needs the MSVC C++ Build Tools — Git, and a supported operating system.

```bash
git clone https://github.com/RudyCity/superagent.git
cd superagent
bun install --frozen-lockfile
cargo build --release --manifest-path apps/superagent-core/Cargo.toml   # native Core + MCP/ACP/daemon/wizard
bun run build                                                          # Ink TUI / CLI shell
bun run runtime:smoke
bun run start
```

`bun run start` serves nothing by itself. It resolves the native Core binary — `SUPERAGENT_CORE_BIN`, then `~/.superagent-r/bin/superagent-core(.exe)`, then `apps/superagent-core/target/release/` — boots it, and waits for `/api/ping`; with no binary present it stops and prints the exact `cargo build` command instead of quietly running an old in-process server. No TypeScript HTTP Core exists to fall back to any more.

**Tray source is included in a fresh clone**, but the compiled Windows Tray executable is not tracked in Git. Installing Bun dependencies, building the CLI shell or building the native Core does **not** compile the Tauri desktop app. Normal Windows users need **neither Rust nor MSVC**: install a prebuilt standalone release from [GitHub Releases](https://github.com/RudyCity/superagent/releases), which includes Tray, Core, Bun and the CLI.

On a Windows PC that has already cloned the source and installed Bun, the verified prebuilt-install workflow is:

```powershell
bun run tray:prebuilt:check
bun run tray:prebuilt:download
# Or, to explicitly launch the verified installer:
bun run tray:prebuilt:install
```

The commands select an official published Windows release, read its SHA256SUMS.txt and check the installer hash/size. They do **not** compile native code. The check command never downloads or installs anything; download alone does not execute the installer. If the published release is older than the checked-out source, download/install **refuses** instead of silently downgrading. You can intentionally use that older release with `bun scripts/install-prebuilt-windows.ts --install --allow-version-mismatch` after reviewing the version shown by the check. A clean clone cannot produce an unpublished latest Tray build without a builder: fresh standalone binaries are produced on GitHub Actions runners and published only after the relevant release gates pass.

For development or running the CLI from a source checkout:

```powershell
# In the SuperAgent repository root:
git pull --ff-only origin main
bun install --frozen-lockfile
cargo build --release --manifest-path apps/superagent-core/Cargo.toml
bun run build
bun dist/cli.js --version
bun run start
# Or, during active development:
bun run dev
```

These commands run from the source directory without installing a global package, but the native Core build compiles bundled SQLite, so `cargo build` needs a working C toolchain (MSVC C++ Build Tools on Windows) — a prebuilt installer needs neither. If you need `superagent` available **from any directory on Windows**, use the **verified standalone installer** above; it includes the Tray, Core, Bun runtime and launcher. Avoid `bun install -g .` for this local checkout: Bun versions can treat `.` as an invalid global package name or resolve dependencies independently of the checked-in lockfile. Use `bun run start` for source development rather than relying on a global package registration. Docker is **not required**. If a legacy launcher invokes Node unexpectedly, check `bun run doctor:launcher`.

**Windows / `better-sqlite3` troubleshooting:** On older checkouts, the `r-memory` dependency could pull native `better-sqlite3` and run `node-gyp rebuild`, which fails if a matching prebuilt binary or MSVC is absent (especially on newer Node versions). Current SuperAgent pins the Bun-native `r-memory` SQLite adapter; `better-sqlite3` is an **optional Node-only peer** and is absent from the root `bun.lock`. First update the checkout safely with `git pull --ff-only origin main` (do not overwrite local changes), then run `bun install --frozen-lockfile` and the source commands above. You should not need to install Visual Studio C++ Build Tools or delete the global Bun directory. For ordinary Windows usage, install the published `.exe` instead.

**Native dependency setup on first interactive startup:** SuperAgent's existing startup checker prepares ripgrep, Python, uv, Android/Office tools and optional services. It now also checks **FFmpeg + ffprobe**, needed for managed Chrome CDP video archives. If missing, interactive startup (including `superagent setup`) offers to install via the available OS package manager **only after your explicit confirmation**; normal server/MCP startup, headless workflows and `--quick` never silently install system packages. On Windows the installer uses `winget` with the reviewed FFmpeg package, on macOS `brew`, and on Linux an already-root apt/dnf session. If unsupported, SuperAgent shows manual steps and continues without video capture. It does not auto-download unverified binaries or elevate privileges.

```bash
superagent deps check             # Read-only FFmpeg/ffprobe verification
superagent deps install           # Ask before installing missing native tools
superagent deps install --yes     # Explicit approval for scripts/non-interactive use
```

When a system package manager changes `PATH`, open a fresh terminal and rerun `superagent deps check`.

## Capabilities

| Area | What SuperAgent does | Important boundary |
| --- | --- | --- |
| **General AI assistant** | Research, writing, planning, coding and authorized tool execution | Provider setup and tool approvals are required. |
| **CLI / automation** | Interactive prompts, background daemon and cron jobs | A running owner process and permissions are required. |
| **MCP / projects** | Authenticated tools, registered local or SSH projects, independent workspace scopes | Grants and admin/write operations are permission-gated. |
| **Chrome automation** | Managed CDP control for concurrent browser agents, agent cursor presence, explicit iframe operations, and separate paired Delegate transport | Per-tab ownership is enforced; managed-only features are not automatically available through Delegate. |
| **Browser supervision (source)** | Native Tray activity feed, Follow Agent filter, owner pause/resume, local human hold, and consented tab preview | Requires authenticated Core, registered target, and matching session identity; not remote VNC by default. |
| **Replay (source)** | Opt-in redacted action recording; ordered cursor steps and one-time recorded clicks with local operator approval | No unattended replay of typing, navigation, drag, payment, or uncertain side effects. |
| **Desktop** | [T-Line](https://github.com/RudyCity/t-line) integration and SuperAgent Tray | Some native controls depend on platform and installed build. |
| **Desktop Live (source, local only)** | Explicitly approved exact-window native preview with adaptive bounded JPEG compression, unchanged-frame suppression and native OS confirmation | One window, 5-minute TTL, local read-only, no remote control; accelerated platform-native capture and macOS/Linux physical acceptance pending. |
| **Muse / channels** | Remote AI task coordination via supported transports and tunnels | Remote exposure and side effects require explicit configuration. |
| **Media / documents** | Conversion, image/media processing and document operations | Some formats need local binaries, models or optional packages. |
| **LAN preview** | Consented diagnostics, device pairing, file/folder exchange and Android Internet tunnel | Android 0.10.1 and Windows LAN 0.2.0 ship as separate debug/unsigned previews; physical-device certification is pending. |
| **Plugins (source)** | `plugin.json` v2 contributions — tools, slash commands, event hooks, prompt-slot guidance and skills — with tier containment and trust staging | Plugin code runs with your OS privileges; staged and agent-authored plugins never load until `/plugin enable`. |
| **Team coordination (source)** | One shared goal and claimable task board for the lead and its subagents, exposed to MCP and T-Line | The board is app-owned SQLite; only the lead mutates tasks, and no goal amendment is exposed over MCP. |

These describe the evolving source project, **not a promise that every capability appears in a specific published installer**. Check release notes and runtime tool availability.

**Chrome extension cleanup (11 November 2026):** `chrome-extension-delegate/` is the maintained paired ChatGPT/opt-in CDP extension. The old standalone Remote Bridge and ChatGPT Optimizer extension packages have been retired from the source tree. The separate full sidepanel extension (`chrome-extension/`) is preserved. Legacy port 9223 bridge backend code remains for compatibility, but is not the Delegate transport and no retired extension should be installed from this repository.

### Universal Desktop Live source milestone (14 November 2026)

The source Tray now contains a separate **Desktop Live** page for native applications, not only Chrome. It enumerates eligible windows and asks the user to approve the exact application in a **native OS dialog**; a JavaScript consent boolean alone cannot authorize the Tray command. Core pins PID, native ID, application, title and bounds across approval and every capture. Its 256-bit ephemeral viewing token expires after five minutes. The preview pipeline uses bounded, resized JPEG (up to 512 KiB/frame), SHA-256 unchanged-frame suppression, and adaptive polling with only one native capture in flight. The app hides and revokes the viewer on page exit, hidden Tray or failed verification. No remote input is authorized by preview consent. Windows currently uses exact-HWND PrintWindow; macOS uses CoreGraphics window-ID screenshot with OS privacy grants; Linux uses its scoped AT-SPI active-window backend. Physical Windows fixture capture/encoding and a protected identity-change revocation test have passed. Windows Desktop Live now reuses one scoped PowerShell capture worker per consented session, revalidating the exact HWND, PID and process birth, title, bounds, DWM state and capture affinity around every frame. This avoids repeated whole-desktop enumeration in the Windows preview fast path and uses no screenshot temp files; it is still Win32 PrintWindow, not WGC. The worker now also blocks minimized windows and unexpected or locked Windows input desktops; the JPEG preview rejects entirely black/transparent captures and dimensions inconsistent with the approved window. Windows secure-desktop behavior is not physically tested, and an intentionally all-black app can be rejected. **This remains local compatibility preview, not accelerated WebRTC video or remote desktop control**; macOS/Linux native host certification remains pending. See [the secure implementation ledger](docs/plans/2026-11-14-universal-desktop-live-control.md).

Desktop Live source now includes three bounded JPEG presets in the local Tray: Save data (768 px, up to one request/second), Balanced (1280 px, up to two requests/second), and Detail (1920 px, up to four requests/second). The actual delivered frame rate is shown separately; the source encodes only the selected application window, never a fallback full-screen image. A new session still requires native approval. Core validates PNG dimensions and ties unchanged-frame reuse to JPEG quality/resolution, while the Windows capture worker clears cancelled response timers. A 10-frame disposable Windows-host acceptance test passed. These targets are **not** a guaranteed video FPS or a published release capability.

**Native Windows Graphics Capture (source-only opt-in):** A separate C++/WinRT/Direct3D11 WGC helper now captures only a verified application HWND. Build it with `scripts/build-desktop-live-wgc.ps1` on a Windows development host with MSVC and Windows SDK. The helper is located at a fixed `dist/native/desktop-live-wgc/` path with a SHA-256 receipt; Core rejects an incomplete, modified, non-x64 or unverified binary. An operator can explicitly select it at local Core startup using `SUPERAGENT_DESKTOP_LIVE_WGC=1`. Without that opt-in, the verified exact-window PrintWindow backend remains unchanged. WGC failure, protection or window identity changes revoke the preview and do **not** silently trigger a full-desktop or PrintWindow fallback. Native WinForms host tests pass for repeated frames, JPEG delivery, window renaming, minimizing and closing. This **does not** make an installed Tray, a public tunnel, or remote-control release production-ready; macOS/Linux acceleration and installed native consent acceptance remain pending.

**Windows standalone packaging (source, not yet published):** The WGC binary is built using the installed MSVC toolchain during Windows CI packaging, then checksum-verified before and after staging into `standalone/dist/native/desktop-live-wgc/`. Runtime helper discovery uses the actual source, built, or installed Core layout; it no longer assumes all three share the same parent directory. This is still an **opt-in local backend**, and these pipeline changes need a genuine Windows installer/clean-install CI run before distribution can be certified. No automatic changes to the running Core, Tray, MCP or tunnel occur.

**Windows installed WGC integrity gate (development source):** The disposable Windows clean-install verifier now runs the **installed Bun runtime and installed compiled Core verifier** against the WGC helper actually installed in `standalone/dist/native/desktop-live-wgc/`; a missing or tampered binary/receipt fails the gate. A Windows-host fixture has tested this with a separate temporary installed layout, including the real PowerShell checker and corruption cases. The GitHub Windows workflows also run this test before creating NSIS packages. This is **not yet proof of an actual new NSIS clean-install**; release and production approval gates remain unchanged.

**NSIS archive verification (local development evidence):** A standalone Windows 1.14.91 NSIS setup was built, its 21,115 archive members passed 7-Zip integrity verification, and the embedded exact-window WGC executable plus SHA-256 receipt were extracted and verified against standalone staging. `scripts/verify-wgc-windows-nsis.ps1` reproduces this check and is now a Windows CI gate between packaging and disposable clean-install. The installer is an **unpublished local diagnostic artifact**: other ongoing work advanced the checkout to 1.14.92, and a clean-source CI build plus real installed-desktop consent tests remain required. No installer was run on the active Windows host.

**macOS and Linux local native preview (B9 development source):** macOS 14+ ARM64 now has an opt-in, exact-CGWindowID ScreenCaptureKit helper (`SUPERAGENT_DESKTOP_LIVE_SCK=1`) built with `scripts/build-desktop-live-sck.sh`; Linux x64/X11 has an opt-in, active-XID-only Python/ImageMagick worker (`SUPERAGENT_DESKTOP_LIVE_X11=1`) built with `scripts/build-desktop-live-x11.sh`. Both paths require the same native user approval as Desktop Live, pin the chosen window, validate frames before/after capture, and have SHA-256-pinned artifacts verified in portable DMG/DEB/AppImage staging. They do not enable input or remote desktop sharing. **Neither native path has yet passed physical macOS/Linux host acceptance**: Swift is compiled only on the macOS CI runner, while Linux X11 needs Python 3, `wmctrl`, `xprop` and ImageMagick `import` installed. On Wayland, the ScreenCast/PipeWire capability probe is read-only and capture fails closed: standard portal streams do not prove the selected AT-SPI PID/native window identity, so no monitor/screenshot fallback is permitted. PipeWire streaming, release certification and signed installers are still pending.

**Desktop Live native approval attestation (B10 source-only):** Preview initiation now requires a one-time 30-second challenge from the authenticated loopback Core plus an HMAC-SHA256 proof generated **inside the native Tray after the OS approval dialog**, tied to exact PID, window ID, application, title and bounds. `consent:true` and the Core bearer alone cannot start a preview; forged/replayed proofs are rejected and burned. The signing secret is stored separately from the Core HTTP token, never returned over HTTP or exposed to WebView JavaScript. This is a **local-user file-key boundary**, not proof against hostile same-account processes; Windows ACL/OS-keystore attestation and installed Tray testing remain mandatory for remote access. No internet desktop endpoint or remote input is enabled. WSL2 Ubuntu x64 passed the Linux X11 helper script's build/checksum verification, but not physical X11 capture.

**Desktop Live Unix hardening and remote policy foundation (B11 development source):** The six independently scoped parallel implementation tracks have been integrated in commit `c0415613`. Native macOS SCK and Linux X11 window verification are strengthened; a separate one-window Wayland portal consent helper is checksum-pinned but does **not** expose PipeWire frames or authorize AT-SPI capture. New `remoteSessionPolicy`, `remoteViewerFrames`, `remoteControlAuthority`, and `remoteInputGuard` modules enforce short-lived viewer and control scopes, one active viewer/controller, bounded frames, semantic-only inputs and immediate human takeover revocation. These modules are **not connected to a remote socket or OS input dispatch** and cannot be used to start internet desktop access. The Unix package/CI paths now check native helper integrity. Windows integration checks passed (238 tests, 12 skipped; 5 additional real WGC tests pass; Core build and Tauri `cargo check` pass), and Ubuntu WSL2 verified the X11 helper build. **macOS/Wayland/X11 physical host capture, trusted private remote transport, installed package certification, signing and R0–R7 remain blocked**; no production activation, push, release or service restart has occurred. See [the B11 verification ledger](docs/plans/2026-11-14-universal-desktop-live-control.md).

## Plugins and team coordination

**Shipped in v1.15.39-rc.1:** both features below are part of the current unified prerelease — the plugin system from 1.15.0 and the team board from 1.14.159 onward. The published Windows installer, macOS DMG and Linux DEB/AppImage are built from that same source tag.

### Plugins

Plugins replaced the prototype `internal-hooks/` layer. One folder under `plugins/<id>/` declares every contribution through `plugin.json` (`superagent.plugin/2`); the legacy `hook.json` shape is still read and converts with `/plugin migrate`, and `internal-hooks/` plus `/ih` remain legacy aliases.

| Contribution | What it registers |
| --- | --- |
| `tools` | Agent tools with a tier — `primary` by default, `subagent` or `both` only on explicit opt-in |
| `commands` | Slash commands and their aliases |
| `events` | `tool.pre`/`tool.post`, `command.pre`/`command.post`, `session.start`, `turn.start`, `turn.end`, `subagent.spawn` and `prompt.build` |
| `prompts` | Prompt-slot fragments (`task.guidance`, `domain.scope`, `tools.hints`, `subagent.<type>`) gated by `when`, ordered by priority and capped by `budgetTokens` |
| `skills` | Packaged `SKILL.md` skill folders |

Each rendered prompt fragment carries a `[plugin:<id>/<prompt>]` provenance fence, and with no active prompt plugin the base prompt is byte-identical to a plugin-free run. Same-precedence duplicate tool names quarantine **both** plugins instead of letting the last writer win, and a plugin tool never reaches a subagent toolset unless the manifest declares it. A hook may return `{decision:"deny"}` or `{patch}`; a deny from a `canDeny` event stops the tool before it executes, and hooks time out after 3 seconds without blocking the turn.

A minimal manifest with a tool, a deny/patch-capable `tool.pre` hook and a gated prompt slot (`prompts/hello.md` must exist for the slot to render):

```json
{
  "$schema": "superagent.plugin/2",
  "id": "hello-plugin",
  "name": "Hello Plugin",
  "version": "1.0.0",
  "description": "Greet the workspace, guard shell calls and add task guidance.",
  "kind": ["tool", "event", "prompt"],
  "engine": { "superagent": ">=1.15.0", "runtime": "bun", "entry": "index.js" },
  "permissions": { "fs": { "read": ["workspace"], "write": [] }, "net": false, "exec": [], "env": { "read": [] } },
  "contributes": {
    "tools": [
      {
        "name": "hello_greet",
        "description": "Print a greeting for the given name.",
        "parameters": {
          "type": "object",
          "properties": { "name": { "type": "string" } },
          "required": ["name"]
        },
        "tier": "primary",
        "risk": "read",
        "run": { "exec": "bun index.js --tool hello_greet", "timeoutMs": 10000 }
      }
    ],
    "events": [
      {
        "event": "tool.pre",
        "onTools": ["bash"],
        "canDeny": true,
        "canPatch": true,
        "run": { "exec": "bun index.js --event tool.pre", "timeoutMs": 3000 }
      }
    ],
    "prompts": [
      {
        "id": "hello.guidance",
        "slot": "task.guidance",
        "when": { "regex": "greet|hello" },
        "path": "prompts/hello.md",
        "priority": 50,
        "budgetTokens": 200
      }
    ]
  }
}
```

**Trust and staging.** `plugins/.staging/<id>/` is never loaded; `/plugin enable <id>` promotes it after human review. Agent-authored plugins (`author: "agent"`) cannot request network access or register veto-capable events, and v2 child processes receive a restricted environment holding only the variables declared in `permissions.env.read`. Plugin code runs with your OS privileges — there is no sandbox — so review a plugin before enabling it.

The lifecycle is covered by `/plugin list`, `info <id>`, `doctor`, `logs [id] [lines]`, `enable`, `disable`, `discard`, `reload`, `migrate`, `init`, `dev` and `active`, backed by `GET /api/plugins`, `GET /api/plugins/:id`, `GET /api/plugins/:id/logs?lines=N`, `POST /api/plugins/active` and `POST /api/plugins/:id/action`. The primary agent can author plugins with `plugin_scaffold`, `plugin_validate`, `plugin_test` and `plugin_diff`; all four write to `.staging/` and none of them enables a plugin.

See the [plugin guide](docs/guides/plugins.md) for the manifest contract and the [plugin authoring skill](.agents/skills/plugin-authoring/SKILL.md).

### Team coordination

The team layer gives one lead and its workers a durable shared goal, a claimable task board and an append-only event log on `~/.superagent-r/teams.db` (SQLite, WAL, separate from `history.db`). It adds coordination to the existing single execution mode; it is not a new agent tier.

- **The topology stays a star.** The primary agent is the lead and ephemeral subagents are workers — no Master layer and no per-agent worktree.
- **The invariants live in the store, not in a prompt.** A goal amends only against the revision the writer last read, a claim is a conditional `UPDATE` so a lost race returns the winner, a dependent task cannot be claimed until its dependencies are `done`, an expired lease returns a task to `pending`, and a worker that leaves or is killed releases every claim it holds.
- **Eight `team_*` tools** — `team_create`, `team_goal`, `team_task`, `team_status`, `team_message`, `team_inbox`, `team_leave`, `team_close`. Only the lead creates a team, amends the goal, adds or removes tasks and closes the board; a worker claims, updates and releases its own task. `team_task(update, status:"done")` refuses a task with no evidence, and no team tool blocks waiting.
- **`invoke_subagent` is team-first.** A spawn claims a board task or does not happen: a named `taskId` claims as before, and without one the first pending task in creation order is claimed automatically, so workers spawned in a single turn split the board instead of colliding. An empty board refuses the spawn with an actionable message and leaves no ghost member behind.
- **Cancellation releases the board synchronously.** `Esc` and `Ctrl+C` abort the worker, return its task to `pending`, mark the member `left` and persist the transcript, and a late report cannot flip a cancelled worker to `completed`. Claims renew at every step and after each tool batch, so a long build does not lose its lease.
- **Boards are workspace-scoped.** Write and match share one normalizer, so `D:/proj/`, `d:\proj` and `D:\proj\` resolve to one board; a `teamId` from another workspace is rejected, while boards created before the column existed stay profile-wide.
- **Chat boards are also session-scoped.** A board created with `team_create` records the creating chat session (`session_id`); bare `team_*` calls resolve explicit id → the board this agent instance created or was spawned into → the newest open board of that same session, so two terminals on one workspace but different chats never share an active board by accident. Boards from before the column (and MCP-created boards, whose actor is the transport) carry no session and stay reachable by explicit id and by session-less listings. The T-Line panel (`GET /api/team/state`) resolves by the Core session behind the request — the same id its chat agent runs under — with those session-less boards as a read-only fallback, so it never shows another chat's board on the same workspace.

Coordination is on by default (`settings.teamCoordination`); `/setting-team-coordination off` filters every team tool out and stops team context injection.

A lead hands work out without copying its context:

```text
team_create({ objective: "Harden the auth middleware", acceptance: ["auth tests green"] })  → teamId
team_task({ action: "add", title: "Audit the auth middleware" })                            → t1
invoke_subagent({ typeName: "reviewer", role: "reviewer", teamId, taskId: "t1" })           → t1 claimed
team_task({ action: "update", taskId: "t1", status: "done", evidence: ["src/auth.ts:42"] })
team_message({ kind: "handoff", to: "broadcast", message: "Auth audit finished; see t1." })
team_close({ outcome: "completed" })
```

The same board from an MCP client — the four reads are safe, the four mutations need `--allow-dangerous`:

```text
superagent_team_status({ detail: "board" })                                  # safe: goal, members, tasks, counts
superagent_team_inbox({ since: 0, all: true })                               # safe: board events, advances own cursor
superagent_team_create({ objective: "Harden the auth middleware" })          # dangerous: caller becomes lead
superagent_team_task({ action: "add", title: "Audit the auth middleware" })  # dangerous: lead-only
superagent_team_task({ action: "update", taskId: "t1", status: "done", evidence: ["src/auth.ts:42"] })
superagent_team_close({ outcome: "completed" })                              # dangerous: lead-only
```

Omit `teamId` to target the newest open team, and start with `superagent_team_status` — it reports the goal, members, task rows, per-status counts and any leases reclaimed by that call without mutating the board.

**MCP and T-Line exposure.** Eight `superagent_team_*` tools: `_status`, `_inbox`, `_goal_get` and `_task_list` are **safe** reads, while `_create`, `_task`, `_message` and `_close` are **dangerous** writes that need `--allow-dangerous` plus write scope. The actor is derived from the verified transport identity (`mcp:<hash>`), so the client recorded in `team.createdBy` is the lead and every other client is a worker; there is deliberately no goal-amendment tool, so a remote client can never rewrite the shared objective. The T-Line desktop reads one board snapshot from `GET /api/team/state` behind the `team_state` capability; the panel itself lives in the T-Line repository.

### The retired `--multi` mode

The former three-tier `--multi` orchestration is removed: there is no `--multi` flag, no Master Agent layer, no per-Superagent worktree lifecycle and no legacy superagent registry. SuperAgent has exactly one execution mode, and the team board coordinates that single mode instead of restoring a hierarchy. This is separate from the [multi-tab Delegate orchestrator](docs/guides/superagent-delegate-multitab-orchestrator.md), which coordinates browser tabs, not agent tiers. Documentation that still describes a master/superagent tier is historical.

## Managed Chrome CDP and human supervision

The following capabilities are implemented in the **development source**. They require an authorized, running Core and the relevant managed Chrome and native Tray setup; they do not establish feature parity for a separately connected Delegate Chrome profile.

- **Agent cursor presence:** independently labeled and colored overlays with avatar initials, cursor position tracking, and navigation continuity. Each agent cursor **fades out after 4 seconds of inactivity**, reappears on new agent input, and remains hidden after document navigation until activity resumes. The overlay mirrors native CSS pointer/text/crosshair shapes and never intercepts real input. Chrome has one effective CDP pointer per tab even when several agent overlays exist.
- **Genuine browser hover and native click:** `control_chrome_cdp` supports `hover_cursor` with `selector` or `x/y` and optional `dwell_ms` (default 450 ms), `click_cursor` for one trusted native mouse press/release, and `show_cursor` that synchronizes Chrome's hit-test position. These fire browser mouse/pointer handlers and CSS `:hover` rather than only moving an overlay. The older `click` command still supports DOM-click mode for backward compatibility; use `click_cursor` (or `click` with `nativeClick:true`) when real mouse events are required. **CDP does not move the Windows/macOS hardware cursor.**
- **Live activity:** authenticated native Tray display of claimed tabs, participants, queue/paused state, latest sanitized actions and per-agent cursor positions. Updates use bounded **long-polling**, not a video/WebSocket stream. The **Follow Agent** filter is read-only.
- **Owner coordination and local takeover:** owner-token pause/resume uses the existing serialized target queue and requires fresh revision/document verification. For a registered managed tab, the operator can explicitly **Take over locally** or **Return control to agent** in Tray. Human hold blocks agent writes; returning control does **not** automatically resume an owner-paused agent.
- **Private tab preview:** clicking **Watch private preview** requests operator consent for the exact registered tab. Core returns bounded JPEG frames at **at most one frame per second**, without writing screenshots to disk. Preview stops on disconnect/hidden Tray, and navigation requires a fresh consent ID. This is local viewing, **not** open remote screen sharing.
- **Qualified frames and target checks:** explicit frame IDs support read, highlight, click, snapshot, field update and frame-local scroll, including supported out-of-process cross-origin iframes. Optional pre-click highlighting rejects covered, disabled, or moved targets. Open Shadow DOM is supported where accessible; inaccessible frames/closed roots fail closed rather than falling back to the parent page.
- **Consent-gated replay:** short-lived, opt-in action metadata supports **ordered workflows**. Cursor movement can be replayed explicitly; a recorded click additionally needs a one-time local operator approval tied to the original selector/URL hashes, target, generation and revision. Approval is consumed before dispatch; ambiguous actions are never retried. Typing, navigation, drag and transactions remain manual-only.
- **Project-local session recording:** `record_session_start` starts an owner-authorized, explicitly consented MP4 recording of the exact managed Chrome tab plus structured action transcript, redacted console/errors and network metadata. Video is included by default when `confirmSensitiveVideo:true` is provided. `record_session_status` and `record_session_stop` inspect/finalize the archive under **`<active-project>/.superagent/recordings/cdp/<uuid>/`**, never the SuperAgent installation or global config. Requires local FFmpeg; 5 FPS, 960×540, no audio, 10-minute maximum. See the [recording guide](docs/guides/cdp-session-recording.md).

**Current deployment limits:** source and focused Windows/Chrome tests have passed, but the installed native Tray and primary Core have not been verified running this build. The previously checked Core lifecycle lacked an authenticated supervisor, and the GPT-5.6 High Delegate forwarding bridge reported `DELEGATE_FORWARD_BRIDGE_NOT_PROVISIONED`. Do not assume live Delegate forwarding, cross-device takeover, signed installers, or full streaming is available. See the [1.14.70 implementation evidence](docs/reports/2026-11-11-cdp-visual-preview-workflow-release-evidence.md) and [1.14.69 CDP security/e2e evidence](docs/reports/2026-11-11-cdp-live-iframe-human-approved-replay-evidence.md).

## Vision to code for models without image input

`vision_to_code` lets a model without image input work on a design: it turns a screenshot into a measured textual UI spec plus a React + Tailwind scaffold. UI-DETR-1 supplies element boxes, pinned PP-OCRv6 reads the visible copy, and local Pillow sampling derives the palette and per-region ink. Nothing is uploaded, and no image bytes ever reach the model.

- **Call:** `vision_to_code imagePath=design.png [outputPath=src/screen.tsx] [threshold=0.3] [skipOcr=false]` or `superagent vision-to-code design.png --out ./design --json`. The report contains sections, rows, geometry, colours, copy, tokens, an accessibility audit and the scaffold, so the model can edit code from text alone. The same pipeline is exposed read-only to MCP clients as the safe `superagent_vision_to_code` tool.
- **Prerequisites:** detection needs the vision venv and weights (`bun scripts/setup-vision-venv.ts --download-model`); text needs the pinned `~/.superagent-r/models/pdf-ocr-v6` models and the `pdf-ocr-rapid` venv. Missing detection still returns OCR text boxes, and every degraded source is reported as a warning instead of invented content.
- **Measured, not guessed:** every control is re-measured from its uniform fill with a border-bounded flood fill, so an input the detector reported only as placeholder text still becomes `<input>` and a filled button keeps its real rectangle. Corner radii come from a circle fit, line pitch from adjacent glyph rows, and glyph height from the tight ink box. Cards and panels use the recovered bounds, overlapping panel seeds merge into one surface, and controls inside a panel are attached to it.
- **Design tokens, assets and variants:** the report and `theme.css` carry named `@theme` tokens (background, surface, border, text, muted, accent, radius and spacing scales) instead of only hex values, and the scaffold uses role classes such as `bg-surface`/`text-muted`. Detected bitmaps are cropped into `assets/asset-N.png` and referenced as real `<img>` elements, with unused crops pruned. Extra screenshots (`imagePaths`) add light/dark style variants as `[data-theme="…"]` token overrides.
- **Accessibility audit:** every run checks WCAG contrast per element, touch-target sizes below 24 px, unlabeled buttons/images and overlapping surfaces, and writes the findings into the report and `ui-spec.md`.
- **Agent prompt guidance:** the base system prompt always carries a short `VISION_TO_CODE` rule, and a task-scoped `VISION-TO-CODE` module is injected only when the request pairs a design image with a code action (English or Indonesian). That module gates the workflow: prefer real HTML/Figma source, call once per image set and never loop on `image_missing`/`no_evidence`, ship `theme.css` with role-token scaffolds, do not invent assets when `outputPath` was not used, wire `[data-theme]` before claiming variants, fix audit errors before calling the result accessible, and render/compare rather than claiming "pixel-perfect". Subagents do not receive the module because `vision_to_code` is a primary-agent tool.
- **Limits:** detection labels are coarse, so roles still depend on fill chroma and glyph proportions; a bitmap the detector never boxed cannot be cropped, and sampled ink can be dimmer than the real design colour, so treat audit findings as leads. Shadows, hover states and breakpoints stay a design decision. Treat the scaffold as a starting point, not pixel parity.

## Security model

- **Consent and authorization:** privileged tools and device sessions require appropriate identity, workspace permission and owner approval. Dangerous-tool mode is not an operating-system sandbox.
- **Browser control:** CDP/Delegate operations must respect claimed tab ownership, session tokens, and other active agent sessions. Native operator control is limited to registered, verified targets; returning control does not bypass a paused agent's owner lease.
- **Browser privacy and replay:** private JPEG preview requires per-tab consent and never persists image frames; document changes revoke existing preview consent. The new *explicit session recorder* is separate: only after owner authorization and video consent does it save MP4 and redacted logs **inside the active project**, with auto-ignored recordings. MP4 pixels can still expose sensitive text, so review before sharing. Replay metadata omits typed values and raw URLs/selectors, while a recorded click requires fresh verification and a one-time operator approval. These controls do not authorize irreversible transactions.
- **Network boundaries:** API/MCP tunnels are opt-in. LAN segment names do not replace TLS verification or pairing.
- **Secrets:** keep tokens out of commits, screenshots, logs and public issues. GitHub Secret Scanning and Push Protection are enabled for this repository.
- **Distribution:** generated APKs, EXEs and ZIPs belong in verified GitHub Releases, not the Git tree. Release promotion requires matching source, checksums, tests and platform acceptance.

Report vulnerabilities without publishing credentials or private logs.

## Development and verification

Run the relevant checks from the repository root:

```bash
bun install --frozen-lockfile
cargo build --release --manifest-path apps/superagent-core/Cargo.toml  # Native Core + companion binaries
cargo test  --manifest-path apps/superagent-core/Cargo.toml           # Rust/Rune contract suite
bun run build                # Build/type-check the TypeScript shell
bun run verify:extension-js  # Validate Chrome extension scripts
bun run test                 # Vitest suite for the shell, extensions and scripts
bun run verify:delegate      # Delegate source/extension and forwarding checks
bun run tray:check           # Rust/Tauri type-check
bun run tray:test            # Rust/Tauri tests
```

The Core is verified with `cargo test` plus the live parity scripts; the migration ledger records 86 native tests green. `bun run test` still covers the parts that remain TypeScript — the Ink shell, the plugin/extension surface, the LAN companions and the release scripts — but it no longer exercises an HTTP server, because the TypeScript server is deleted.

For focused managed-CDP changes, run the cursor, control, frame, replay and operator-endpoint suites as appropriate—for example: `bun --bun x vitest run tests/chromeCdpCursor.test.ts tests/chromeCdpTools.test.ts tests/chromeCdpVisualPreview.test.ts tests/chromeCdpWorkflowReplay.test.ts`. A headed Chrome smoke test validates overlays and cross-navigation behavior more directly than unit tests alone.

On Windows with the native build toolchain, `bun run installer:build` stages, verifies and packages the standalone installer. A **debug Tray executable** can also be built from `apps/superagent-tray` using `cargo tauri build --no-bundle --debug --ci`; that does not install or activate it. Release workflows must pass their platform-specific gates before publishing; local success does not replace CI approval.

## Documentation

| Guide | Contents |
| --- | --- |
| [Detailed technical README (preserved)](README_FULL.md) | Full pre-cleanup README: commands, architecture, experimental features, and historical evidence. This is a reference snapshot, **not** a release guarantee. |
| [Native Core (Rust + Rune)](apps/superagent-core/README.md) | Crate layout, Rune/host split, served routes and per-slice evidence for the native Core |
| [Core rewrite ledger](docs/plans/2026-12-12-core-rune-rust-rewrite.md) | Gate verdict, C1–C80+ parity contracts and the slice-by-slice migration record |
| [Windows standalone installer](docs/guides/windows-standalone-installer.md) | Windows build, install, verification and caveats |
| [Verified Update Manager](docs/guides/verified-update-system.md) | Per-component checksums, safe downloads and manual installation |
| [Unified Release CI](https://github.com/RudyCity/superagent/actions/workflows/release-windows-standalone.yml) | Multi-OS package builds and publication gate |
| [SuperAgent Tray](apps/superagent-tray/README.md) | Tray UX, scheduler, service lifecycle and LAN Devices |
| [Chrome CDP Delegate](docs/guides/delegate-cdp.md) | Paired Chrome/browser tooling |
| [Multi-orchestrator Delegate](docs/guides/superagent-delegate-multitab-orchestrator.md) | Shared session ownership and coordination |
| [Managed CDP 1.14.70 evidence](docs/reports/2026-11-11-cdp-visual-preview-workflow-release-evidence.md) | Private preview, navigation consent, replay workflow, Windows build and release gates |
| [Managed CDP 1.14.69 evidence](docs/reports/2026-11-11-cdp-live-iframe-human-approved-replay-evidence.md) | Live state, local hold, iframe/OOPIF, operator approval and E2E boundaries |
| [Independent MCP projects](docs/mcp/independent-projects.md) | Project registry, scopes and owner grants |
| [Plugin system](docs/guides/plugins.md) | Manifest v2, contributions, prompt slots, trust/staging, commands and HTTP routes |
| [Team coordination](docs/plans/2026-12-01-subagent-team-coordination-layer-master-plan.md) | Board invariants, the lead/worker split, and the MCP/T-Line exposure plan |
| [Team ADR-008](docs/wiki/07-adrs-and-decisions.md) | Why the team layer is a board on the single runtime, not a restored 3-tier hierarchy |
| [LAN client development preview](docs/guides/superagent-lan-client.md) | Windows/Android pairing, transfers and limitations |
| [Android LAN companion](apps/superagent-lan-android/README.md) | Android permissions and physical-device release gates |
| [Project documentation](docs/) | Design plans, audits and implementation notes |

## Support development

SuperAgent is developed and maintained as an open-source project. If it helps your workflow, you can [support independent development on Ko-fi](https://ko-fi.com/rudycity). Contributions help with maintenance, testing and infrastructure.

**Donations are completely optional.** No SuperAgent feature, security update or support access is conditional on donating.

## License

Developed by [RudyCity](https://github.com/RudyCity) and released under the [MIT License](LICENSE).
