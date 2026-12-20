import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tempHome = vi.hoisted(() => {
  const p = require("node:path") as typeof import("node:path");
  const o = require("node:os") as typeof import("node:os");
  return p.join(o.tmpdir(), `superagent-remember-setup-${process.pid}`);
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => tempHome, default: { ...actual, homedir: () => tempHome } };
});

import {
  clearRememberCache,
  ensureRememberInstalled,
  getLocalRememberPath,
  getRememberAssetName,
  resolveExistingRememberPath,
} from "../src/core/setup/rememberSetup.js";

function fakeExecutableBuffer(seed = "remember-test-bin"): Buffer {
  const buf = Buffer.alloc(120_000, 0x41);
  if (process.platform === "win32") {
    buf[0] = 0x4d; // 'M'
    buf[1] = 0x5a; // 'Z'
  }
  buf.write(seed, 4, "utf8");
  return buf;
}

describe("rememberSetup", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedEnv.REMEMBER_BIN = process.env.REMEMBER_BIN;
    savedEnv.SUPERAGENT_REMEMBER_BIN = process.env.SUPERAGENT_REMEMBER_BIN;
    savedEnv.USERPROFILE = process.env.USERPROFILE;
    savedEnv.HOME = process.env.HOME;
    savedEnv.SUPERAGENT_CONFIG_DIR = process.env.SUPERAGENT_CONFIG_DIR;
    delete process.env.REMEMBER_BIN;
    delete process.env.SUPERAGENT_REMEMBER_BIN;
    process.env.SUPERAGENT_CONFIG_DIR = path.join(tempHome, ".superagent-r");
    process.env.USERPROFILE = tempHome;
    process.env.HOME = tempHome;
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.mkdirSync(tempHome, { recursive: true });
    clearRememberCache();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("maps supported platforms to release asset names", () => {
    expect(getRememberAssetName("win32", "x64")).toBe("remember-windows-x64.exe");
    expect(getRememberAssetName("linux", "x64")).toBe("remember-linux-x64");
    expect(getRememberAssetName("darwin", "arm64")).toBe("remember-darwin-arm64");
    expect(getRememberAssetName("freebsd", "x64")).toBeNull();
  });

  it("prefers REMEMBER_BIN over default local paths", () => {
    const customBin = path.join(tempHome, "custom-remember.exe");
    fs.writeFileSync(customBin, fakeExecutableBuffer("custom"));
    process.env.REMEMBER_BIN = customBin;
    expect(resolveExistingRememberPath()).toBe(customBin);
  });

  it("stages a sibling local build into ~/.superagent-r/bin", async () => {
    const fakeWorkspaceParent = path.join(tempHome, "dev");
    const fakeSuperagent = path.join(fakeWorkspaceParent, "superagent");
    const fakeRememberBin = path.join(
      fakeWorkspaceParent,
      "remember",
      "target",
      "release",
      process.platform === "win32" ? "remember.exe" : "remember",
    );
    fs.mkdirSync(fakeSuperagent, { recursive: true });
    fs.mkdirSync(path.dirname(fakeRememberBin), { recursive: true });
    fs.writeFileSync(fakeRememberBin, fakeExecutableBuffer("local-sibling"));

    const result = await ensureRememberInstalled(undefined, { repoRoot: fakeSuperagent });
    expect(result.status).toBe("staged-local");
    expect(result.path).toBe(getLocalRememberPath());
    expect(fs.existsSync(getLocalRememberPath())).toBe(true);
  });

  it("downloads and verifies SHA256SUMS.txt when no local build exists", async () => {
    const assetName = getRememberAssetName()!;
    const bin = fakeExecutableBuffer("release-download");
    const sha = crypto.createHash("sha256").update(bin).digest("hex");
    const emptyRepo = path.join(tempHome, "isolated", "superagent");
    fs.mkdirSync(emptyRepo, { recursive: true });

    const fakeFetch: typeof fetch = async (url) => {
      const s = String(url);
      if (s.includes("/releases/latest")) {
        return new Response(
          JSON.stringify({
            assets: [
              { name: assetName, browser_download_url: `https://example.test/${assetName}` },
              { name: "SHA256SUMS.txt", browser_download_url: "https://example.test/SHA256SUMS.txt" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (s.endsWith("SHA256SUMS.txt")) {
        return new Response(`${sha}  ${assetName}\n`, { status: 200 });
      }
      return new Response(bin, { status: 200, headers: { "content-length": String(bin.length) } });
    };

    const result = await ensureRememberInstalled(undefined, {
      repoRoot: emptyRepo,
      fetchImpl: fakeFetch,
      assetName,
    });
    expect(result.status).toBe("downloaded");
    expect(fs.existsSync(getLocalRememberPath())).toBe(true);
  });

  it("rejects downloads whose SHA-256 does not match SHA256SUMS.txt", async () => {
    const assetName = getRememberAssetName()!;
    const bin = fakeExecutableBuffer("tampered");
    const wrongSha = "0".repeat(64);
    const emptyRepo = path.join(tempHome, "isolated-bad", "superagent");
    fs.mkdirSync(emptyRepo, { recursive: true });

    const fakeFetch: typeof fetch = async (url) => {
      const s = String(url);
      if (s.includes("/releases/latest")) {
        return new Response(
          JSON.stringify({
            assets: [
              { name: assetName, browser_download_url: `https://example.test/${assetName}` },
              { name: "SHA256SUMS.txt", browser_download_url: "https://example.test/SHA256SUMS.txt" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (s.endsWith("SHA256SUMS.txt")) {
        return new Response(`${wrongSha}  ${assetName}\n`, { status: 200 });
      }
      return new Response(bin, { status: 200 });
    };

    await expect(
      ensureRememberInstalled(undefined, {
        repoRoot: emptyRepo,
        fetchImpl: fakeFetch,
        assetName,
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(fs.existsSync(getLocalRememberPath())).toBe(false);
  });
});
