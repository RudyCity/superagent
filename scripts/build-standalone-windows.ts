#!/usr/bin/env bun
/** Windows packaging wrapper which normalizes GitHub/terminal CI env to a Tauri boolean. */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
const root = path.resolve(import.meta.dir, "..");
// Force Tauri to resolve the primary Tray, not another app in apps/.
const trayRoot = path.join(root, "apps", "superagent-tray");
if (process.platform !== "win32") throw new Error("Use the normal tray build on non-Windows platforms");

// Slice 154: the standalone NSIS bundle embeds the native Rune+Rust
// binaries as resources next to the tray exe (see
// tauri.standalone.conf.json). Build them in release mode first so a
// packaged install always ships current native binaries.
const cargoExe = fs.existsSync(path.join(os.homedir(), ".cargo", "bin", "cargo.exe"))
  ? path.join(os.homedir(), ".cargo", "bin", "cargo.exe")
  : "cargo";
for (const manifest of [
  path.join(root, "apps", "superagent-core", "Cargo.toml"),
  path.join(root, "apps", "superagent-attach", "Cargo.toml"),
]) {
  const built = spawnSync(cargoExe, ["build", "--release", "--manifest-path", manifest], {
    cwd: root, stdio: "inherit", timeout: 1_800_000, windowsHide: false,
  });
  if (built.error || built.status !== 0) {
    console.error("Native binary prebuild failed:", built.error ?? `exit ${built.status}`);
    process.exit(1);
  }
}
const cli = process.execPath;
const run = spawnSync(cli, ["x", "@tauri-apps/cli@2.13.0", "build", "--config",
  "src-tauri/tauri.conf.json", "--config",
  "src-tauri/tauri.standalone.conf.json", "--ci",
  "--bundles", "nsis"], {
  cwd: trayRoot, stdio: "inherit", env: { ...process.env, CI: "true" },
  timeout: 1_200_000, windowsHide: false,
});
if (run.error || run.status !== 0) {
  console.error("Installer build failed:", run.error ?? `exit ${run.status}`);
  process.exit(1);
}
