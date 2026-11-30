import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * Release-parity guard for the Tray manifests.
 *
 * A merge once left two `version` keys in the `superagent-tray` block of
 * `Cargo.lock` (a version bump landing on top of another bump). The JSON and
 * TOML parsers used elsewhere never read the lock file, so only a release job
 * would have caught it. This test parses the manifests directly and fails on a
 * duplicated or mismatched version.
 */

const trayDir = path.join("apps", "superagent-tray", "src-tauri");

function readJsonVersion(relPath: string): string {
  const parsed = JSON.parse(fs.readFileSync(relPath, "utf8"));
  expect(typeof parsed.version).toBe("string");
  return parsed.version;
}

function readCargoPackageVersion(relPath: string): { version: string; count: number } {
  const lines = fs.readFileSync(relPath, "utf8").split(/\r?\n/);
  const versionLines: string[] = [];
  let inPackageSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inPackageSection = trimmed === "[package]";
      continue;
    }
    if (inPackageSection && /^version\s*=/.test(trimmed)) {
      versionLines.push(trimmed.replace(/^version\s*=\s*"/, "").replace(/"$/, ""));
    }
  }
  return { version: versionLines[0] ?? "", count: versionLines.length };
}

function cargoLockTrayBlock(relPath: string): string {
  const text = fs.readFileSync(relPath, "utf8");
  const blocks = text.split("[[package]]");
  const block = blocks.find((candidate) => /name\s*=\s*"superagent-tray"/.test(candidate));
  if (!block) throw new Error("superagent-tray package block not found in Cargo.lock");
  return block;
}

describe("Tray manifest parity (package.json / Cargo.toml / tauri.conf.json / Cargo.lock)", () => {
  it("keeps one version per manifest and the same version everywhere", () => {
    const packageVersion = readJsonVersion("package.json");
    const cargo = readCargoPackageVersion(path.join(trayDir, "Cargo.toml"));
    const tauriVersion = readJsonVersion(path.join(trayDir, "tauri.conf.json"));

    expect(cargo.count).toBe(1);
    expect(cargo.version).toBe(packageVersion);
    expect(tauriVersion).toBe(packageVersion);
  });

  it("declares the Tray version exactly once in Cargo.lock", () => {
    const packageVersion = readJsonVersion("package.json");
    const block = cargoLockTrayBlock(path.join(trayDir, "Cargo.lock"));
    const versionLines = block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^version\s*=/.test(line));

    // A duplicated key makes the lock file invalid for Cargo and hides a
    // half-applied version bump.
    expect(versionLines).toHaveLength(1);
    const lockVersion = versionLines[0].replace(/^version\s*=\s*"/, "").replace(/"$/, "");
    expect(lockVersion).toBe(packageVersion);
  });

  it("never repeats a key inside a single Cargo.lock package block", () => {
    const text = fs.readFileSync(path.join(trayDir, "Cargo.lock"), "utf8");
    const offenders: string[] = [];
    for (const block of text.split("[[package]]")) {
      const keys = block
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^[a-z_]+\s*=/.test(line) && !line.startsWith("dependencies"))
        .map((line) => line.split("=")[0].trim());
      const seen = new Set<string>();
      for (const key of keys) {
        if (seen.has(key)) offenders.push(key);
        seen.add(key);
      }
    }
    expect([...new Set(offenders)]).toEqual([]);
  });
});
