/**
 * Copy the reviewed native SuperAgent Tray executable into a stable per-user
 * path and stage/promote it to tray-release-state.json so global SuperAgent CLI
 * and background daemons immediately launch the latest Tray build.
 *
 * Usage:
 *   bun scripts/install-superagent-tray.ts           # install & promote existing build
 *   bun scripts/install-superagent-tray.ts --build   # build via cargo then install & promote
 *   bun scripts/install-superagent-tray.ts --auto    # install if build exists, silent skip if absent
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dir, "..");
const configRoot = process.env.SUPERAGENT_CONFIG_DIR?.trim()
  ? path.resolve(process.env.SUPERAGENT_CONFIG_DIR)
  : path.join(os.homedir(), ".superagent-r");
const binDir = path.join(configRoot, "bin");

const isAuto = process.argv.includes("--auto");
const shouldBuild = process.argv.includes("--build");

if (process.platform !== "win32") {
  if (isAuto) {
    // postbuild runs on every supported host. Tray auto-promotion is Windows-only,
    // so non-Windows builds must skip it without failing TypeScript/package CI.
    process.exit(0);
  }
  console.error("SuperAgent Tray installation currently supports Windows executables.");
  process.exit(2);
}

if (shouldBuild) {
  const cargoBin = path.join(os.homedir(), ".cargo", "bin");
  const env = { ...process.env };
  const currentPath = env.PATH || "";
  if (!currentPath.includes(cargoBin)) {
    env.PATH = `${cargoBin};${currentPath}`;
  }
  const cargoExe = fs.existsSync(path.join(cargoBin, "cargo.exe"))
    ? path.join(cargoBin, "cargo.exe")
    : "cargo";

  console.log("[SuperAgent Tray] Building native release binary with Cargo...");
  const manifest = path.join(root, "apps", "superagent-tray", "src-tauri", "Cargo.toml");
  const res = spawnSync(cargoExe, [
    "build", "--release", "--bin", "superagent-tray",
    "--manifest-path", manifest,
  ], { stdio: "inherit", env });

  if (res.status !== 0) {
    console.error("[SuperAgent Tray] Cargo build failed with exit code: " + (res.status ?? 1));
    process.exit(res.status ?? 1);
  }

  // Production flip: an explicit --build also builds the native
  // Rune+Rust Core so the staged sibling binary matches this tray.
  console.log("[SuperAgent Tray] Building native SuperAgent Core (release) with Cargo...");
  const coreManifest = path.join(root, "apps", "superagent-core", "Cargo.toml");
  const coreRes = spawnSync(cargoExe, [
    "build", "--release",
    "--manifest-path", coreManifest,
  ], { stdio: "inherit", env });

  if (coreRes.status !== 0) {
    console.error("[SuperAgent Tray] Native Core build failed with exit code: " + (coreRes.status ?? 1));
    process.exit(coreRes.status ?? 1);
  }

  console.log("[SuperAgent Tray] Building native attach client (release) with Cargo...");
  const attachManifest = path.join(root, "apps", "superagent-attach", "Cargo.toml");
  const attachRes = spawnSync(cargoExe, [
    "build", "--release",
    "--manifest-path", attachManifest,
  ], { stdio: "inherit", env });

  if (attachRes.status !== 0) {
    console.error("[SuperAgent Tray] Native attach build failed with exit code: " + (attachRes.status ?? 1));
    process.exit(attachRes.status ?? 1);
  }
}

const sourcePaths = [
  path.join(root, "apps", "superagent-tray", "src-tauri", "target", "release", "superagent-tray.exe"),
  path.join(root, "apps", "superagent-tray", "src-tauri", "target", "debug", "superagent-tray.exe"),
];

const explicitIndex = process.argv.indexOf("--from");
const explicitSource = explicitIndex < 0 ? undefined : process.argv[explicitIndex + 1];
if (explicitIndex >= 0 && (!explicitSource || !path.isAbsolute(explicitSource))) {
  console.error("--from requires an absolute path to a verified .exe file.");
  process.exit(2);
}

const source = (explicitSource ? [explicitSource] : sourcePaths).find(candidate => {
  try {
    const stat = fs.lstatSync(candidate);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size > 100_000 &&
      path.extname(candidate).toLowerCase() === ".exe";
  } catch { return false; }
});

if (!source) {
  if (isAuto) {
    // In postbuild automation, if no compiled tray binary exists, exit cleanly
    process.exit(0);
  }
  console.error("No locally built Tray executable found. For ordinary Windows PCs without Rust/MSVC, run: bun run tray:prebuilt:check");
  console.error("Then use the verified prebuilt installer via: bun run tray:prebuilt:install (see README for version compatibility).");
  console.error("Developers who need a custom build can use: bun run tray:build or bun run tray:release");
  process.exit(1);
}

const destination = path.join(binDir, "superagent-tray.exe");
const binary = fs.readFileSync(source);
if (binary.subarray(0, 2).toString("ascii") !== "MZ") {
  throw new Error("Refusing to install a file without the expected Windows PE header");
}
const hash = crypto.createHash("sha256").update(binary).digest("hex");
fs.mkdirSync(binDir, { recursive: true });

// 1. Install to ~/.superagent-r/bin/superagent-tray.exe (or warn if process is locking the file)
const temporary = destination + "." + process.pid + ".tmp";
try {
  fs.writeFileSync(temporary, binary, { flag: "w" });
  fs.renameSync(temporary, destination);
  console.log("[SuperAgent Tray] Installed to " + destination);
} catch (err: any) {
  try { fs.rmSync(temporary, { force: true }); } catch {}
  console.warn("[SuperAgent Tray] Active binary is locked by a running process: " + destination);
}

// 2. Stage the native Rune+Rust Core next to the tray (production flip).
// The tray resolves a sibling superagent-core.exe before every legacy
// TS path; absence keeps the TS fallback, so a missing core binary is a
// warning, not an install failure (postbuild --auto must stay cheap).
try {
  const coreSource = path.join(root, "apps", "superagent-core", "target", "release", "superagent-core.exe");
  if (fs.existsSync(coreSource)) {
    const coreBinary = fs.readFileSync(coreSource);
    if (coreBinary.subarray(0, 2).toString("ascii") === "MZ" && coreBinary.length > 100_000) {
      const coreDestination = path.join(binDir, "superagent-core.exe");
      const coreTemporary = coreDestination + "." + process.pid + ".tmp";
      try {
        fs.writeFileSync(coreTemporary, coreBinary, { flag: "w" });
        fs.renameSync(coreTemporary, coreDestination);
        console.log("[SuperAgent Tray] Installed native Core to " + coreDestination);
      } catch (err: any) {
        try { fs.rmSync(coreTemporary, { force: true }); } catch {}
        console.warn("[SuperAgent Tray] Native Core binary is locked by a running process: " + coreDestination);
      }
    }
  } else if (!isAuto) {
    console.warn("[SuperAgent Tray] No native Core build found (apps/superagent-core/target/release/superagent-core.exe); TS fallback remains active. Run with --build to build and stage it.");
  }
} catch (err: any) {
  console.warn("[SuperAgent Tray] Native Core staging notice: " + (err?.message || err));
}

// 2b. Stage the native attach client next to the tray (production flip).
// The TS CLI resolves ~/.superagent-r/bin/superagent-attach.exe for
// --attach; absence is a warning (postbuild --auto stays cheap).
try {
  const attachSource = path.join(root, "apps", "superagent-attach", "target", "release", "superagent-attach.exe");
  if (fs.existsSync(attachSource)) {
    const attachBinary = fs.readFileSync(attachSource);
    if (attachBinary.subarray(0, 2).toString("ascii") === "MZ" && attachBinary.length > 100_000) {
      const attachDestination = path.join(binDir, "superagent-attach.exe");
      const attachTemporary = attachDestination + "." + process.pid + ".tmp";
      try {
        fs.writeFileSync(attachTemporary, attachBinary, { flag: "w" });
        fs.renameSync(attachTemporary, attachDestination);
        console.log("[SuperAgent Tray] Installed native attach client to " + attachDestination);
      } catch (err: any) {
        try { fs.rmSync(attachTemporary, { force: true }); } catch {}
        console.warn("[SuperAgent Tray] Native attach binary is locked by a running process: " + attachDestination);
      }
    }
  } else if (!isAuto) {
    console.warn("[SuperAgent Tray] No native attach build found (apps/superagent-attach/target/release/superagent-attach.exe). Run with --build to build and stage it.");
  }
} catch (err: any) {
  console.warn("[SuperAgent Tray] Native attach staging notice: " + (err?.message || err));
}

// 2c. Stage the native ACP server next to the tray (slice 148).
// The TS CLI resolves ~/.superagent-r/bin/superagent-acp.exe for --acp
// (SUPERAGENT_ACP_BIN first); absence keeps the TS ACP fallback.
try {
  const acpSource = path.join(root, "apps", "superagent-core", "target", "release", "superagent-acp.exe");
  if (fs.existsSync(acpSource)) {
    const acpBinary = fs.readFileSync(acpSource);
    if (acpBinary.subarray(0, 2).toString("ascii") === "MZ" && acpBinary.length > 100_000) {
      const acpDestination = path.join(binDir, "superagent-acp.exe");
      const acpTemporary = acpDestination + "." + process.pid + ".tmp";
      try {
        fs.writeFileSync(acpTemporary, acpBinary, { flag: "w" });
        fs.renameSync(acpTemporary, acpDestination);
        console.log("[SuperAgent Tray] Installed native ACP server to " + acpDestination);
      } catch (err: any) {
        try { fs.rmSync(acpTemporary, { force: true }); } catch {}
        console.warn("[SuperAgent Tray] Native ACP binary is locked by a running process: " + acpDestination);
      }
    }
  } else if (!isAuto) {
    console.warn("[SuperAgent Tray] No native ACP build found (apps/superagent-core/target/release/superagent-acp.exe). Run with --build to build and stage it.");
  }
} catch (err: any) {
  console.warn("[SuperAgent Tray] Native ACP staging notice: " + (err?.message || err));
}

// 2d. Stage the native daemon CLI next to the tray (slice 149).
// The TS CLI resolves ~/.superagent-r/bin/superagent-daemon.exe for the
// job-management subcommands (SUPERAGENT_DAEMON_BIN first); absence
// keeps the TS daemonCli fallback.
try {
  const daemonSource = path.join(root, "apps", "superagent-core", "target", "release", "superagent-daemon.exe");
  if (fs.existsSync(daemonSource)) {
    const daemonBinary = fs.readFileSync(daemonSource);
    if (daemonBinary.subarray(0, 2).toString("ascii") === "MZ" && daemonBinary.length > 100_000) {
      const daemonDestination = path.join(binDir, "superagent-daemon.exe");
      const daemonTemporary = daemonDestination + "." + process.pid + ".tmp";
      try {
        fs.writeFileSync(daemonTemporary, daemonBinary, { flag: "w" });
        fs.renameSync(daemonTemporary, daemonDestination);
        console.log("[SuperAgent Tray] Installed native daemon CLI to " + daemonDestination);
      } catch (err: any) {
        try { fs.rmSync(daemonTemporary, { force: true }); } catch {}
        console.warn("[SuperAgent Tray] Native daemon binary is locked by a running process: " + daemonDestination);
      }
    }
  } else if (!isAuto) {
    console.warn("[SuperAgent Tray] No native daemon build found (apps/superagent-core/target/release/superagent-daemon.exe). Run with --build to build and stage it.");
  }
} catch (err: any) {
  console.warn("[SuperAgent Tray] Native daemon staging notice: " + (err?.message || err));
}

// 2e. Stage the native MCP stdio server next to the tray (slice 151).
// The TS CLI resolves ~/.superagent-r/bin/superagent-mcp.exe for --mcp
// (SUPERAGENT_MCP_BIN first); absence keeps the TS MCP fallback.
try {
  const mcpSource = path.join(root, "apps", "superagent-core", "target", "release", "superagent-mcp.exe");
  if (fs.existsSync(mcpSource)) {
    const mcpBinary = fs.readFileSync(mcpSource);
    if (mcpBinary.subarray(0, 2).toString("ascii") === "MZ" && mcpBinary.length > 100_000) {
      const mcpDestination = path.join(binDir, "superagent-mcp.exe");
      const mcpTemporary = mcpDestination + "." + process.pid + ".tmp";
      try {
        fs.writeFileSync(mcpTemporary, mcpBinary, { flag: "w" });
        fs.renameSync(mcpTemporary, mcpDestination);
        console.log("[SuperAgent Tray] Installed native MCP server to " + mcpDestination);
      } catch (err: any) {
        try { fs.rmSync(mcpTemporary, { force: true }); } catch {}
        console.warn("[SuperAgent Tray] Native MCP binary is locked by a running process: " + mcpDestination);
      }
    }
  } else if (!isAuto) {
    console.warn("[SuperAgent Tray] No native MCP build found (apps/superagent-core/target/release/superagent-mcp.exe). Run with --build to build and stage it.");
  }
} catch (err: any) {
  console.warn("[SuperAgent Tray] Native MCP staging notice: " + (err?.message || err));
}

// 2f. Stage the native setup wizard next to the tray (slice 171).
// The TS CLI resolves ~/.superagent-r/bin/superagent-wizard.exe for
// setup launches (SUPERAGENT_WIZARD_BIN first); absence keeps Ink.
try {
  const wizardSource = path.join(root, "apps", "superagent-core", "target", "release", "superagent-wizard.exe");
  if (fs.existsSync(wizardSource)) {
    const wizardBinary = fs.readFileSync(wizardSource);
    if (wizardBinary.subarray(0, 2).toString("ascii") === "MZ" && wizardBinary.length > 100_000) {
      const wizardDestination = path.join(binDir, "superagent-wizard.exe");
      const wizardTemporary = wizardDestination + "." + process.pid + ".tmp";
      try {
        fs.writeFileSync(wizardTemporary, wizardBinary, { flag: "w" });
        fs.renameSync(wizardTemporary, wizardDestination);
        console.log("[SuperAgent Tray] Installed native setup wizard to " + wizardDestination);
      } catch (err: any) {
        try { fs.rmSync(wizardTemporary, { force: true }); } catch {}
        console.warn("[SuperAgent Tray] Native wizard binary is locked by a running process: " + wizardDestination);
      }
    }
  } else if (!isAuto) {
    console.warn("[SuperAgent Tray] No native wizard build found (apps/superagent-core/target/release/superagent-wizard.exe). Run with --build to build and stage it.");
  }
} catch (err: any) {
  console.warn("[SuperAgent Tray] Native wizard staging notice: " + (err?.message || err));
}

// 3. Stage into immutable slot and promote activeDigest in tray-release-state.json
try {
  const { stageTrustedTrayRelease, promoteTrayRelease, readTrayReleaseState } =
    await import("../src/core/runtime/trayReleaseStore.js");
  const state = readTrayReleaseState(configRoot);
  stageTrustedTrayRelease(source, hash, configRoot);
  promoteTrayRelease(hash, state.revision, configRoot);
  console.log("[SuperAgent Tray] Promoted active global release: " + hash);
} catch (err: any) {
  console.warn("[SuperAgent Tray] Release state promotion notice: " + (err?.message || err));
}

console.log("[SuperAgent Tray] SHA-256: " + hash);
console.log("[SuperAgent Tray] Global update complete. CLI and background services will launch this build.");
