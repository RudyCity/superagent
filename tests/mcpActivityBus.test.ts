import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import {
  formatMcpActivityForChat,
  formatMcpTimestamp,
  emitMcpActivity,
  subscribeToMcpActivity,
  onMcpActivity,
  type McpActivityEvent,
} from "../src/core/mcp/mcpActivityBus.js";

describe("mcpActivityBus", () => {
  it("formats successful tool_call event with arguments and output preview", () => {
    const event: McpActivityEvent = {
      type: "tool_call",
      tool: "superagent_read_file",
      args: { path: "package.json" },
      ok: true,
      durationMs: 42,
      output: '{"name": "superagent"}',
      timestamp: Date.now(),
    };
    const formatted = formatMcpActivityForChat(event);
    expect(formatted).toContain("[MCP] ⚡ Tool Call: superagent_read_file [✓ Success (42ms)]");
    expect(formatted).toContain('Arguments: {"path":"package.json"}');
    expect(formatted).toContain('Output: {"name": "superagent"}');
  });

  it("formats failed tool_call event with error message", () => {
    const event: McpActivityEvent = {
      type: "tool_call",
      tool: "superagent_exec_command",
      args: { command: "exit 1" },
      ok: false,
      durationMs: 15,
      error: "Command failed with exit code 1",
      timestamp: Date.now(),
    };
    const formatted = formatMcpActivityForChat(event);
    expect(formatted).toContain("[MCP] ❌ Tool Call: superagent_exec_command [✗ Failed (15ms)]");
    expect(formatted).toContain('Arguments: {"command":"exit 1"}');
    expect(formatted).toContain("Error: Command failed with exit code 1");
  });

  it("formats client_connect and client_disconnect events", () => {
    const connectEvt: McpActivityEvent = {
      type: "client_connect",
      sessionId: "session-12345678",
      clientId: "chatgpt",
      timestamp: Date.now(),
    };
    const formattedConnect = formatMcpActivityForChat(connectEvt);
    expect(formattedConnect).toContain("[MCP] 🔗 Client Connected (Session: session-...)");
    expect(formattedConnect).toContain("Identity: chatgpt");

    const disconnectEvt: McpActivityEvent = {
      type: "client_disconnect",
      sessionId: "session-12345678",
      timestamp: Date.now(),
    };
    const formattedDisconnect = formatMcpActivityForChat(disconnectEvt);
    expect(formattedDisconnect).toContain("[MCP] 🔌 Client Disconnected (Session: session-...)");
  });

  it("formats access time when timestamp is provided", () => {
    const testDate = new Date(2026, 10, 20, 15, 31, 5);
    const pad = (n: number) => n.toString().padStart(2, "0");
    const expectedTime = `${pad(testDate.getHours())}:${pad(testDate.getMinutes())}:${pad(testDate.getSeconds())}`;

    const event: McpActivityEvent = {
      type: "tool_call",
      tool: "superagent_tool_search",
      ok: true,
      durationMs: 0,
      timestamp: testDate.getTime(),
    };
    const formatted = formatMcpActivityForChat(event);
    expect(formatted.startsWith(`[${expectedTime}] [MCP] ⚡ Tool Call: superagent_tool_search`)).toBe(true);
  });

  it("omits timestamp prefix when timestamp is missing or zero", () => {
    const event: McpActivityEvent = {
      type: "tool_call",
      tool: "superagent_tool_search",
      ok: true,
      durationMs: 0,
      timestamp: 0,
    };
    const formatted = formatMcpActivityForChat(event);
    expect(formatted.startsWith("[MCP] ⚡ Tool Call: superagent_tool_search")).toBe(true);
    expect(formatMcpTimestamp(undefined)).toBe("");
    expect(formatMcpTimestamp(0)).toBe("");
  });

  it("broadcasts event to in-memory listeners and cleans up on unsubscribe", () => {
    const received: string[] = [];
    const unsubscribe = subscribeToMcpActivity((line) => {
      received.push(line);
    });

    emitMcpActivity({
      type: "tool_call",
      tool: "superagent_list_files",
      args: { directory: "." },
      ok: true,
      durationMs: 10,
      output: "10 files found",
      timestamp: Date.now(),
    });

    expect(received.length).toBe(1);
    expect(received[0]).toContain("superagent_list_files");

    unsubscribe();

    emitMcpActivity({
      type: "tool_call",
      tool: "superagent_get_status",
      ok: true,
      timestamp: Date.now(),
    });

    // Should not receive any more events after unsubscribe
    expect(received.length).toBe(1);
  });

  it("keeps activity out of the chat when disabled, while still journaling it", async () => {
    const { getActivityJournal } = await import("../src/core/mcp/mcpActivityJournal.js");
    const journalPath = getActivityJournal().journalPath;

    const received: string[] = [];
    const unsubscribe = subscribeToMcpActivity((line) => received.push(line), { enabled: false });
    const toolName = `superagent_hidden_probe_${Date.now()}`;

    try {
      emitMcpActivity({
        type: "tool_call",
        tool: toolName,
        args: { directory: "." },
        ok: true,
        durationMs: 3,
        output: "3 files found",
        timestamp: Date.now(),
      });

      // Nothing is printed into the chat...
      expect(received).toHaveLength(0);
      // ...but the append-only journal still records the event.
      expect(fs.readFileSync(journalPath, "utf8")).toContain(toolName);
    } finally {
      unsubscribe();
    }
  });

  it("filters in-memory activity by workspace so only matching terminal receives it", () => {
    const wsA = path.resolve("D:/projects/alpha");
    const wsB = path.resolve("D:/projects/beta");

    const receivedA: string[] = [];
    const receivedB: string[] = [];

    const unsubA = subscribeToMcpActivity((line) => receivedA.push(line), { workspace: wsA });
    const unsubB = subscribeToMcpActivity((line) => receivedB.push(line), { workspace: wsB });

    try {
      emitMcpActivity({
        type: "tool_call",
        tool: "superagent_read_files",
        args: { paths: ["alpha.ts"] },
        ok: true,
        workspace: wsA,
        timestamp: Date.now(),
      });

      emitMcpActivity({
        type: "tool_call",
        tool: "superagent_write_files",
        args: { files: [{ path: "beta.ts" }] },
        ok: true,
        workspace: wsB,
        timestamp: Date.now(),
      });

      expect(receivedA.length).toBe(1);
      expect(receivedA[0]).toContain("superagent_read_files");
      expect(receivedA[0]).not.toContain("superagent_write_files");

      expect(receivedB.length).toBe(1);
      expect(receivedB[0]).toContain("superagent_write_files");
      expect(receivedB[0]).not.toContain("superagent_read_files");
    } finally {
      unsubA();
      unsubB();
    }
  });

  it("correctly identifies matching and non-matching workspaces with isWorkspaceMatch", async () => {
    const { isWorkspaceMatch } = await import("../src/core/mcp/mcpActivityBus.js");

    // Exact match
    expect(isWorkspaceMatch("D:/proj/alpha", "D:/proj/alpha")).toBe(true);

    // Case insensitivity
    if (process.platform === "win32") {
      expect(isWorkspaceMatch("d:/proj/alpha", "D:/PROJ/ALPHA")).toBe(true);
    }

    // Worktree / subfolder
    expect(isWorkspaceMatch("D:/proj/alpha/packages/core", "D:/proj/alpha")).toBe(true);
    expect(isWorkspaceMatch("D:/proj/alpha", "D:/proj/alpha/packages/core")).toBe(true);

    // Different workspaces
    expect(isWorkspaceMatch("D:/proj/alpha", "D:/proj/beta")).toBe(false);
    expect(isWorkspaceMatch("D:/proj/superagent", "D:/proj/t-line")).toBe(false);
  });
});


