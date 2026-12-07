import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WEBHOOK_AUDIT_MAX_BYTES,
  logWebhookRequest,
  readWebhookAudit,
  webhookAuditPath,
} from "../../src/core/plugins/webhookAudit.js";

let originalCwd: string;
let originalConfigDir: string | undefined;
let configDir: string;
let workspaceDir: string;
let auditFile: string;

/** Compare paths case-insensitively on Windows (mkdtemp drive-letter casing). */
function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function rotatedFile(): string {
  return `${auditFile}.1`;
}

/** The legacy location: `<cwd>/plugins/webhooks.log`, which must stay untouched. */
function legacyCwdAuditFile(): string {
  return path.join(workspaceDir, "plugins", "webhooks.log");
}

function readLines(): string[] {
  return fs.readFileSync(auditFile, "utf-8").split(/\r?\n/).filter(Boolean);
}

function logDelivery(pluginId: string, routeId: string, overrides: Record<string, unknown> = {}): void {
  logWebhookRequest({
    pluginId,
    routeId,
    mode: "core",
    method: "POST",
    status: 202,
    outcome: "delivered",
    ...overrides,
  } as Parameters<typeof logWebhookRequest>[0]);
}

describe("plugin webhook audit log", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    originalConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-webhook-audit-config-"));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-webhook-audit-workspace-"));
    process.env.SUPERAGENT_CONFIG_DIR = configDir;
    // A throwaway cwd proves the trail no longer follows the working directory.
    process.chdir(workspaceDir);
    auditFile = path.join(configDir, "logs", "plugin-webhooks.log");
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = originalConfigDir;
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("resolves the log path under the config root, not the cwd", () => {
    expect(pathKey(webhookAuditPath())).toBe(pathKey(auditFile));
    expect(pathKey(path.dirname(webhookAuditPath()))).toBe(pathKey(path.join(configDir, "logs")));
    expect(pathKey(path.dirname(webhookAuditPath()))).not.toBe(pathKey(path.join(workspaceDir, "plugins")));
  });

  it("appends one JSON line per request, with the documented fields", () => {
    logDelivery("demo-plugin", "POST:/api/plugin/demo-plugin/hook", { bytes: 42, remoteAddress: "203.0.113.9" });
    logDelivery("demo-plugin", "POST:/api/plugin/demo-plugin/other");

    const lines = readLines();
    expect(lines).toHaveLength(2);

    const first = JSON.parse(lines[0]);
    expect(first.plugin).toBe("demo-plugin");
    expect(first.route).toBe("POST:/api/plugin/demo-plugin/hook");
    expect(first.mode).toBe("core");
    expect(first.method).toBe("POST");
    expect(first.status).toBe(202);
    expect(first.outcome).toBe("delivered");
    expect(first.bytes).toBe(42);
    expect(first.remote).toBe("203.0.113.9");
    expect(Number.isNaN(Date.parse(first.ts))).toBe(false);

    // Optional fields are omitted, not serialized as null/undefined.
    const second = JSON.parse(lines[1]);
    expect(second.remote).toBe("unknown");
    expect(second).not.toHaveProperty("bytes");
    expect(second).not.toHaveProperty("reason");
  });

  it("records refusals with their reason and status", () => {
    logWebhookRequest({
      pluginId: "demo-plugin",
      routeId: "POST:/hook",
      mode: "plugin",
      method: "POST",
      status: 401,
      outcome: "rejected",
      reason: "bad_signature",
      remoteAddress: "198.51.100.7",
    });

    const [entry] = readLines().map((line) => JSON.parse(line));
    expect(entry.mode).toBe("plugin");
    expect(entry.status).toBe(401);
    expect(entry.outcome).toBe("rejected");
    expect(entry.reason).toBe("bad_signature");
    expect(entry.remote).toBe("198.51.100.7");
  });

  it("filters by plugin id and reports whether anything matched", () => {
    logDelivery("demo-plugin", "POST:/one");
    logDelivery("demo-plugin", "POST:/two");
    logDelivery("other-plugin", "POST:/three");

    const all = readWebhookAudit();
    expect(all.lines).toHaveLength(3);
    expect(all.matched).toBe(true);
    expect(pathKey(all.path)).toBe(pathKey(auditFile));

    const mine = readWebhookAudit("demo-plugin");
    expect(mine.lines).toHaveLength(2);
    expect(mine.matched).toBe(true);
    for (const line of mine.lines) expect(JSON.parse(line).plugin).toBe("demo-plugin");

    const missing = readWebhookAudit("absent-plugin");
    expect(missing.lines).toEqual([]);
    expect(missing.matched).toBe(false);
  });

  it("tails the newest lines and honours maxLines", () => {
    for (let index = 1; index <= 6; index += 1) logDelivery("demo-plugin", `POST:/route-${index}`);

    const tail = readWebhookAudit(undefined, 2);
    expect(tail.lines.map((line) => JSON.parse(line).route)).toEqual(["POST:/route-5", "POST:/route-6"]);

    const filteredTail = readWebhookAudit("demo-plugin", 1);
    expect(filteredTail.lines.map((line) => JSON.parse(line).route)).toEqual(["POST:/route-6"]);

    // maxLines lower than one clamps to a single newest line rather than an empty tail.
    expect(readWebhookAudit(undefined, 0).lines).toHaveLength(1);
  });

  it("defaults to the last 80 lines", () => {
    for (let index = 1; index <= 85; index += 1) logDelivery("demo-plugin", `POST:/route-${index}`);

    const result = readWebhookAudit();
    expect(result.lines).toHaveLength(80);
    expect(JSON.parse(result.lines[0]).route).toBe("POST:/route-6");
    expect(JSON.parse(result.lines[79]).route).toBe("POST:/route-85");
  });

  it("returns an empty result when no log exists yet", () => {
    expect(fs.existsSync(auditFile)).toBe(false);
    expect(readWebhookAudit()).toEqual({ path: webhookAuditPath(), lines: [], matched: false });
    expect(readWebhookAudit("demo-plugin")).toEqual({ path: webhookAuditPath(), lines: [], matched: false });
    // Reading never creates the file.
    expect(fs.existsSync(auditFile)).toBe(false);
  });

  it("never writes to the legacy <cwd>/plugins/webhooks.log location", () => {
    logDelivery("demo-plugin", "POST:/hook");
    logDelivery("demo-plugin", "POST:/other");

    expect(fs.existsSync(legacyCwdAuditFile())).toBe(false);
    expect(fs.existsSync(path.join(workspaceDir, "plugins"))).toBe(false);
    // The working directory is untouched; the entry is under the config root.
    expect(pathKey(process.cwd())).toBe(pathKey(workspaceDir));
    expect(readLines()).toHaveLength(2);
  });

  it("rotates an oversized log to a single .1 generation before appending", () => {
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    const oversized = Buffer.alloc(WEBHOOK_AUDIT_MAX_BYTES + 1024, 0x61);
    fs.writeFileSync(auditFile, oversized);
    // A previous rotation is replaced, not preserved alongside the new one.
    fs.writeFileSync(rotatedFile(), "stale rotated generation", "utf-8");

    logDelivery("demo-plugin", "POST:/after-rotation");

    expect(fs.existsSync(rotatedFile())).toBe(true);
    expect(fs.statSync(rotatedFile()).size).toBe(oversized.length);
    expect(fs.readFileSync(rotatedFile(), "utf-8").startsWith("aaa")).toBe(true);
    expect(readLines()).toHaveLength(1);
    expect(JSON.parse(readLines()[0]).route).toBe("POST:/after-rotation");
    expect(fs.existsSync(`${auditFile}.2`)).toBe(false);

    // Rotating twice keeps exactly one generation: .1 is replaced again.
    fs.appendFileSync(auditFile, "\n", "utf-8");
    fs.appendFileSync(auditFile, Buffer.alloc(WEBHOOK_AUDIT_MAX_BYTES + 2048, 0x62));
    logDelivery("demo-plugin", "POST:/second-rotation");

    const rotated = fs.readFileSync(rotatedFile(), "utf-8");
    expect(rotated).toContain('"route":"POST:/after-rotation"');
    expect(rotated).toContain("b".repeat(64));
    expect(fs.existsSync(`${auditFile}.2`)).toBe(false);
    expect(readLines()).toHaveLength(1);
    expect(JSON.parse(readLines()[0]).route).toBe("POST:/second-rotation");
  });

  it("does not rotate while the log is at or below the size limit", () => {
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    const atLimit = Buffer.alloc(WEBHOOK_AUDIT_MAX_BYTES, 0x63);
    fs.writeFileSync(auditFile, atLimit);

    logDelivery("demo-plugin", "POST:/at-limit");

    expect(fs.existsSync(rotatedFile())).toBe(false);
    // The new line is appended to the existing content instead of rotating it away.
    const content = fs.readFileSync(auditFile, "utf-8");
    expect(content.startsWith("ccc")).toBe(true);
    expect(content).toContain('"route":"POST:/at-limit"');
    expect(content.endsWith("\n")).toBe(true);
    expect(content.length).toBeGreaterThan(WEBHOOK_AUDIT_MAX_BYTES);
  });

  it("never throws when rotation cannot replace the previous generation", () => {
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    fs.writeFileSync(auditFile, Buffer.alloc(WEBHOOK_AUDIT_MAX_BYTES + 1, 0x64));
    // A directory at the rotated path blocks both the unlink and the rename.
    fs.mkdirSync(rotatedFile(), { recursive: true });

    expect(() => logDelivery("demo-plugin", "POST:/rotation-blocked")).not.toThrow();
    expect(fs.statSync(rotatedFile()).isDirectory()).toBe(true);
    // The oversized live file still receives the new entry.
    expect(fs.statSync(auditFile).size).toBeGreaterThan(WEBHOOK_AUDIT_MAX_BYTES + 1);
  });

  it("never throws when the logs directory cannot be created", () => {
    // A regular file where the `logs` directory belongs makes mkdirSync fail.
    fs.writeFileSync(path.join(configDir, "logs"), "not a directory", "utf-8");

    expect(() => logDelivery("demo-plugin", "POST:/hook")).not.toThrow();
    expect(fs.existsSync(auditFile)).toBe(false);

    const result = readWebhookAudit();
    expect(result.lines).toEqual([]);
    expect(result.matched).toBe(false);
    expect(pathKey(result.path)).toBe(pathKey(auditFile));
    // The blocking file is left untouched.
    expect(fs.readFileSync(path.join(configDir, "logs"), "utf-8")).toBe("not a directory");
  });

  it("never throws when the log file cannot be appended or read", () => {
    // A directory at the log path makes appendFileSync and readFileSync fail.
    fs.mkdirSync(auditFile, { recursive: true });

    expect(() => logDelivery("demo-plugin", "POST:/hook")).not.toThrow();

    const result = readWebhookAudit();
    expect(result.lines).toEqual([]);
    expect(result.matched).toBe(false);
    expect(pathKey(result.path)).toBe(pathKey(auditFile));
  });
});
