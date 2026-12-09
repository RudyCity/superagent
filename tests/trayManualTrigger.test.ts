import { describe, it, expect, afterEach, vi } from "vitest";
import {
  launchSuperAgentTray,
  getTrayRuntimeStatus,
  autostartBlockedBy,
  resolveTrayExecutable,
} from "../src/core/runtime/trayAutoLauncher.js";
import { controlSuperagentTrayTool } from "../src/core/tools/trayTools.js";
import { trayCommand } from "../src/core/commands/trayCommand.js";
import { registry } from "../src/core/commands/registry.js";

const originalPlatform = process.platform;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

describe("manual tray launch", () => {
  it("reports unsupported_platform off Windows without touching the filesystem", () => {
    setPlatform("linux");
    const result = launchSuperAgentTray({ manual: true });
    expect(result.launched).toBe(false);
    expect(result.manual).toBe(true);
    expect(result.reason).toBe("unsupported_platform");
  });

  it("fails with executable_missing when the explicit path is not a tray binary", () => {
    if (originalPlatform !== "win32") return;
    setPlatform("win32");
    // An installed release is a higher-priority candidate than the explicit
    // path, so the missing case only exists on a machine with no tray install.
    if (resolveTrayExecutable() !== null) return;
    const result = launchSuperAgentTray({
      manual: true,
      executablePath: "C:\\superagent-test-does-not-exist\\superagent-tray.exe",
    });
    expect(result.launched).toBe(false);
    expect(result.manual).toBe(true);
    expect(["executable_missing"]).toContain(result.reason);
  });

  it("keeps autostart gated by the environment while a manual request is allowed", () => {
    if (originalPlatform !== "win32") return;
    setPlatform("win32");
    const previous = process.env.SUPERAGENT_TRAY_AUTOSTART;
    process.env.SUPERAGENT_TRAY_AUTOSTART = "0";
    try {
      expect(autostartBlockedBy()).toBe("SUPERAGENT_TRAY_AUTOSTART=0");
      const automatic = launchSuperAgentTray();
      expect(automatic.launched).toBe(false);
      expect(automatic.reason).toBe("autostart_disabled");
    } finally {
      if (previous === undefined) delete process.env.SUPERAGENT_TRAY_AUTOSTART;
      else process.env.SUPERAGENT_TRAY_AUTOSTART = previous;
    }
  });
});

describe("tray runtime status", () => {
  it("returns a complete, read-only status shape", () => {
    const status = getTrayRuntimeStatus();
    expect(typeof status.supported).toBe("boolean");
    expect(typeof status.installedReleases).toBe("number");
    expect(status.installedReleases).toBeGreaterThanOrEqual(0);
    expect(status.autostart && typeof status.autostart.allowed).toBe("boolean");
    expect(status.owner === null || typeof status.owner.pid === "number").toBe(true);
  });
});

describe("control_superagent_tray tool", () => {
  it("returns JSON for status", async () => {
    const raw = await controlSuperagentTrayTool.execute({ action: "status" }, process.cwd());
    const parsed = JSON.parse(raw);
    expect(parsed.action).toBe("status");
    expect(typeof parsed.supported).toBe("boolean");
  });

  it("rejects unknown actions without launching anything", async () => {
    const raw = await controlSuperagentTrayTool.execute({ action: "explode" }, process.cwd());
    const parsed = JSON.parse(raw);
    expect(parsed.error).toBeTruthy();
    expect(parsed.action).toBe("explode");
  });
});

describe("/tray command", () => {
  function createContext() {
    const lines: { type: string; content: string }[] = [];
    return {
      lines,
      ctx: {
        addLine: (line: { type: string; content: string }) => lines.push(line),
        exit: () => {},
        agent: null,
      } as any,
    };
  }

  it("is registered under the tray name", () => {
    expect(registry.get("tray")).toBe(trayCommand);
  });

  it("prints a status report", async () => {
    const { lines, ctx } = createContext();
    await trayCommand.execute("status", ctx);
    expect(lines).toHaveLength(1);
    expect(lines[0].content).toContain("SUPERAGENT TRAY — STATUS");
    expect(lines[0].content).toContain("Autostart:");
  });

  it("prints usage for unknown subcommands instead of launching", async () => {
    const { lines, ctx } = createContext();
    await trayCommand.execute("bogus", ctx);
    expect(lines[0].type).toBe("error");
    expect(lines[0].content).toContain("Usage: /tray");
  });
});
