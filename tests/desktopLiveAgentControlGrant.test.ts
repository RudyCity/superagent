import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_CONTROL_GRANT_FILENAME,
  AgentControlError,
  MAX_AGENT_CONTROL_TTL_MS,
  authorizeAgentControl,
  createAgentControlGrant,
  grantPath,
  listAgentControlGrants,
  readAgentControlStore,
  revokeAgentControlGrant,
  revokeAgentControlGrantsForTarget,
  revokeAllAgentControlGrants,
} from "../src/core/desktopUi/agentControlGrant.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-control-grant-"));
}

const nativeTarget = { kind: "native" as const, pid: 4242, nativeId: "hwnd-4242" };
const androidTarget = {
  kind: "android" as const,
  deviceId: "123e4567-e89b-12d3-a456-426614174000",
  fingerprint: "ab".repeat(32),
};

describe("agent control grant store", () => {
  it("creates a bounded grant and authorizes a covered action exactly once per request", () => {
    const dir = tempDir();
    const now = 1_000_000;
    const grant = createAgentControlGrant(dir, {
      target: nativeTarget,
      actions: ["drag", "paste"],
      ttlMs: 5 * 60_000,
      createdBy: "operator",
      now,
    });
    expect(grant.version).toBe(1);
    expect(grant.actions).toEqual(["drag", "paste"]);
    expect(grant.expiresAt).toBe(now + 5 * 60_000);

    const allowed = authorizeAgentControl(dir, { target: nativeTarget, action: "drag", now: now + 1_000 });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.grantId).toBe(grant.id);
      expect(allowed.remainingSeconds).toBeGreaterThan(0);
      expect(allowed.projectDirectory).toBeNull();
    }

    const denied = authorizeAgentControl(dir, { target: nativeTarget, action: "click", now: now + 2_000 });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("AGENT_CONTROL_ACTION_NOT_GRANTED");

    const store = readAgentControlStore(dir);
    expect(store.grants).toHaveLength(1);
    expect(store.audit.map((entry) => entry.outcome)).toEqual(["allowed", "denied"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("denies a different target, an expired grant, and a revoked grant", () => {
    const dir = tempDir();
    const now = 2_000_000;
    const grant = createAgentControlGrant(dir, {
      target: nativeTarget,
      actions: ["right_click"],
      ttlMs: 60_000,
      createdBy: "operator",
      now,
    });
    expect(authorizeAgentControl(dir, {
      target: { kind: "native", pid: 4243, nativeId: "hwnd-4242" }, action: "right_click", now,
    }).ok).toBe(false);
    expect(authorizeAgentControl(dir, { target: nativeTarget, action: "right_click", now: now + 60_000 }).ok).toBe(false);
    revokeAgentControlGrant(dir, grant.id);
    const missing = authorizeAgentControl(dir, { target: nativeTarget, action: "right_click", now });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("AGENT_CONTROL_GRANT_MISSING");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps native and android grants independent and revokes by exact target", () => {
    const dir = tempDir();
    const now = 3_000_000;
    createAgentControlGrant(dir, { target: nativeTarget, actions: ["drag"], ttlMs: 120_000, createdBy: "operator", now });
    const android = createAgentControlGrant(dir, {
      target: androidTarget,
      actions: ["tap", "swipe", "text"],
      ttlMs: 120_000,
      createdBy: "operator",
      now,
    });
    expect(listAgentControlGrants(dir, now)).toHaveLength(2);

    revokeAgentControlGrantsForTarget(dir, androidTarget);
    expect(listAgentControlGrants(dir, now)).toHaveLength(1);
    expect(authorizeAgentControl(dir, { target: nativeTarget, action: "drag", now }).ok).toBe(true);

    expect(authorizeAgentControl(dir, { target: androidTarget, action: "tap", now }).ok).toBe(false);
    expect(android.actions).toContain("tap");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rejects invalid actions, out-of-range TTLs, and cross-kind actions", () => {
    const dir = tempDir();
    expect(() => createAgentControlGrant(dir, {
      target: nativeTarget, actions: ["tap"], ttlMs: 60_000, createdBy: "operator",
    })).toThrow(AgentControlError);
    expect(() => createAgentControlGrant(dir, {
      target: nativeTarget, actions: ["drag"], ttlMs: 59_000, createdBy: "operator",
    })).toThrow(/1 and 60 minutes/);
    expect(() => createAgentControlGrant(dir, {
      target: nativeTarget, actions: ["drag"], ttlMs: MAX_AGENT_CONTROL_TTL_MS + 1, createdBy: "operator",
    })).toThrow(/1 and 60 minutes/);
    expect(() => createAgentControlGrant(dir, {
      target: { kind: "native", pid: 0, nativeId: "x" }, actions: ["drag"], ttlMs: 60_000, createdBy: "operator",
    })).toThrow(/exact native window/);
    expect(() => createAgentControlGrant(dir, {
      target: nativeTarget, actions: [], ttlMs: 60_000, createdBy: "operator",
    })).toThrow(/at least one action/);
    expect(fs.existsSync(grantPath(dir))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("bounds the number of active grants and caps the audit log", () => {
    const dir = tempDir();
    const now = 4_000_000;
    for (let index = 0; index < 8; index += 1) {
      createAgentControlGrant(dir, {
        target: { kind: "native", pid: 100 + index, nativeId: "hwnd-" + index },
        actions: ["drag"], ttlMs: 60_000, createdBy: "operator", now,
      });
    }
    expect(() => createAgentControlGrant(dir, {
      target: { kind: "native", pid: 999, nativeId: "hwnd-999" },
      actions: ["drag"], ttlMs: 60_000, createdBy: "operator", now,
    })).toThrow(/Too many active agent control grants/);

    for (let index = 0; index < 260; index += 1) {
      authorizeAgentControl(dir, { target: nativeTarget, action: "drag", now: now + index });
    }
    const store = readAgentControlStore(dir);
    expect(store.audit.length).toBeLessThanOrEqual(200);
    expect(store.audit.at(-1)?.outcome).toBe("denied");
    revokeAllAgentControlGrants(dir);
    expect(listAgentControlGrants(dir, now)).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fails closed on a malformed store and never treats it as an empty grant list", () => {
    const dir = tempDir();
    fs.writeFileSync(grantPath(dir), "{not json");
    expect(() => readAgentControlStore(dir)).toThrow(/JSON is invalid/);
    const decision = authorizeAgentControl(dir, { target: nativeTarget, action: "drag" });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.code).toBe("AGENT_CONTROL_GRANT_MISSING");

    fs.rmSync(grantPath(dir));
    fs.writeFileSync(grantPath(dir), JSON.stringify({ version: 1, grants: [{ id: "nope" }] }));
    expect(() => readAgentControlStore(dir)).toThrow(AgentControlError);
    expect(fs.existsSync(path.join(dir, AGENT_CONTROL_GRANT_FILENAME))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rejects a non-regular grant destination", () => {
    const dir = tempDir();
    fs.mkdirSync(grantPath(dir));
    expect(() => readAgentControlStore(dir)).toThrow(/bounded regular file/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
