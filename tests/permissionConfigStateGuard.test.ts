import { describe, it, expect } from "vitest";
import os from "os";
import path from "path";
import { getRootConfigDir } from "../src/core/config.js";
import {
  isProtectedConfigStatePath,
  isToolCallOutOfBounds,
} from "../src/core/permissions.js";

const rootConfig = getRootConfigDir();
const workspace = path.resolve(os.tmpdir(), "superagent-audit-workspace");

describe("protected config state", () => {
  it("protects the YOLO state file as well as the model config", () => {
    expect(isProtectedConfigStatePath(path.join(rootConfig, "model-config.json"))).toBe(true);
    expect(isProtectedConfigStatePath(path.join(rootConfig, "yolo-mode.json"))).toBe(true);
  });

  it("does not protect unrelated config-directory files", () => {
    expect(isProtectedConfigStatePath(path.join(rootConfig, "server-info.json"))).toBe(false);
    expect(isProtectedConfigStatePath(path.join(rootConfig, "history", "x.json"))).toBe(false);
  });

  it("blocks a write tool call that targets yolo-mode.json", () => {
    const toolCall = {
      name: "write",
      args: { filePath: path.join(rootConfig, "yolo-mode.json"), content: '{"mode":"full"}' },
    };
    expect(isToolCallOutOfBounds(toolCall, workspace)).toBe(true);
  });

  it("still allows ordinary files under the config directory", () => {
    const toolCall = {
      name: "write",
      args: { filePath: path.join(rootConfig, "browser-macros.json"), content: "{}" },
    };
    expect(isToolCallOutOfBounds(toolCall, workspace)).toBe(false);
  });
});

describe.runIf(process.platform === "win32")("Windows path escapes", () => {
  it("detects forward-slash absolute paths in shell commands", () => {
    const toolCall = {
      name: "run_command",
      args: { command: "type C:/Users/someone/.ssh/id_rsa" },
    };
    expect(isToolCallOutOfBounds(toolCall, workspace)).toBe(true);
  });

  it("detects UNC share paths in shell commands", () => {
    const toolCall = {
      name: "run_command",
      args: { command: "type \\\\server\\share\\secret.txt" },
    };
    expect(isToolCallOutOfBounds(toolCall, workspace)).toBe(true);
  });

  it("keeps backslash paths inside the workspace allowed", () => {
    const toolCall = {
      name: "run_command",
      args: { command: `type "${path.join(workspace, "notes.txt")}"` },
    };
    expect(isToolCallOutOfBounds(toolCall, workspace)).toBe(false);
  });
});
