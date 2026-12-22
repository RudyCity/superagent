/**
 * serverAuth.test.ts
 *
 * Security regression tests for the pure server-security helpers that are
 * still load-bearing after the TS HTTP server was replaced by the native
 * Rust Core:
 *   - Per-process auth token generation (supervisor-issued tokens)
 *   - Origin-restricted CORS policy (`resolveCorsOrigin`)
 *   - Workspace root validation (isPathInside / isPathInsideOrEqual)
 *   - API key masking helpers
 *
 * Wire-level auth/CORS behavior of the native listener is covered by
 * scripts/bun-server-smoke.ts (401 without token, 200 with Bearer) and the
 * sa-core host contract tests.
 */

import { describe, it, expect } from "vitest";
import os from "os";
import path from "path";
import {
  ensureServerAuthToken,
  resolveCorsOrigin,
  isPathInside,
  isPathInsideOrEqual,
} from "../src/core/utils/serverSecurity.js";
import { maskApiKey, isMaskedApiKey } from "../src/core/config/providers.js";

// ─── Pure helper: token generation ────────────────────────────────────────────
describe("ensureServerAuthToken", () => {
  it("returns a stable 48-char hex token", () => {
    const t1 = ensureServerAuthToken();
    const t2 = ensureServerAuthToken();
    expect(t1).toBe(t2);
    expect(t1).toMatch(/^[0-9a-f]{48}$/);
  });
});

// ─── Pure helpers: CORS origin policy ────────────────────────────────────────
describe("resolveCorsOrigin", () => {
  it("echoes localhost origins", () => {
    expect(resolveCorsOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(resolveCorsOrigin("http://127.0.0.1")).toBe("http://127.0.0.1");
    expect(resolveCorsOrigin("https://localhost:9222")).toBe("https://localhost:9222");
  });

  it("rejects non-localhost origins", () => {
    expect(resolveCorsOrigin("https://evil.example.com")).toBeUndefined();
    expect(resolveCorsOrigin("ftp://localhost")).toBeUndefined();
    expect(resolveCorsOrigin(undefined)).toBeUndefined();
  });
});

// ─── Pure helpers: workspace containment ─────────────────────────────────────
describe("isPathInside / isPathInsideOrEqual", () => {
  const base = path.resolve(os.tmpdir(), "sa-guard-base");

  it("accepts paths strictly inside the base", () => {
    expect(isPathInside(base, path.join(base, "sub", "file.txt"))).toBe(true);
    expect(isPathInsideOrEqual(base, path.join(base, "src", "a.ts"))).toBe(true);
  });

  it("rejects paths outside the base", () => {
    const outside = path.resolve(os.tmpdir(), "somewhere-else");
    expect(isPathInside(base, outside)).toBe(false);
    expect(isPathInside(base, path.resolve(base, "..", "escape.txt"))).toBe(false);
  });

  it("rejects sibling directories that merely share a string prefix", () => {
    const sibling = `${base}-evil`;
    expect(isPathInside(base, path.join(sibling, "file.txt"))).toBe(false);
    expect(isPathInsideOrEqual(base, sibling)).toBe(false);
  });

  it("treats target === base as inside-only for the OrEqual variant", () => {
    expect(isPathInside(base, base)).toBe(false);
    expect(isPathInsideOrEqual(base, base)).toBe(true);
  });
});

// ─── Pure helpers: API key masking ───────────────────────────────────────────
describe("API key masking", () => {
  it("masks keys and detects masked sentinels", () => {
    expect(maskApiKey("sk-abcdef123456wxyz")).toBe("sk-abc...wxyz");
    expect(isMaskedApiKey("sk-abc...wxyz")).toBe(true);
    expect(isMaskedApiKey("sk-abcdef123456wxyz")).toBe(false);
    expect(isMaskedApiKey("short")).toBe(false);
    expect(maskApiKey("short")).toBe("*".repeat(5));
  });
});
