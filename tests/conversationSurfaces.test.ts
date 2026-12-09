import { describe, expect, it } from "vitest";
import {
  CONVERSATION_CAPABILITY_VERSION,
  describeClientSurface,
  describeConversationCapabilities,
  describeHostSurfaceProfile,
  resolveHostSurface,
} from "../src/core/surfaces/index.js";
import { buildTlineCapabilityManifest } from "../src/core/channels/tlineCapabilities.js";
import { CONVERSATION_EVENT_TYPES, CHAT_TURN_STATES } from "../src/core/conversation/events.js";

describe("surface profile", () => {
  it("maps every host to exactly one surface", () => {
    expect(resolveHostSurface("chrome-extension")).toBe("chrome");
    expect(resolveHostSurface("tline")).toBe("tline");
    expect(resolveHostSurface("cli")).toBe("cli");
    expect(resolveHostSurface("mcp")).toBe("mcp");
    expect(resolveHostSurface("tline", "studio")).toBe("studio");
    // An unknown transport is the desktop surface, never a privileged one.
    expect(resolveHostSurface(undefined)).toBe("tline");
  });

  it("states one prompt authority and delivery per surface", () => {
    expect(describeHostSurfaceProfile("chrome")).toMatchObject({
      promptAuthority: "dedicated", toolset: "extension", delivery: "sse",
    });
    expect(describeHostSurfaceProfile("tline")).toMatchObject({
      promptAuthority: "default", toolset: "core", delivery: "sse",
    });
    expect(describeHostSurfaceProfile("cli")).toMatchObject({
      promptAuthority: "default", delivery: "in-process",
    });
    expect(describeHostSurfaceProfile("studio")).toMatchObject({
      promptAuthority: "dedicated", activeModeOverride: "implement",
    });
    // MCP is a tool gateway: no chat surface, no toolset of its own.
    expect(describeHostSurfaceProfile("mcp")).toMatchObject({
      toolset: "none", delivery: "tools-only",
    });
  });
});

describe("conversation capability advert", () => {
  it("is one descriptor shared by the T-Line manifest and every surface", () => {
    const desktop = describeConversationCapabilities();
    expect(desktop.version).toBe(CONVERSATION_CAPABILITY_VERSION);
    expect(desktop.sessionIdOwnership).toBe("server");
    expect(desktop.delivery).toBe("sse");

    // GET /api/tline/capabilities embeds the exact same object.
    const manifest = buildTlineCapabilityManifest("1.0.0");
    expect(manifest.capabilities).toEqual(desktop);
    // Chrome and CLI /api/init read it through the surface profile.
    expect(describeClientSurface("chrome-extension").capabilities).toEqual(desktop);
    expect(describeClientSurface("tline").capabilities).toEqual(desktop);
  });

  it("publishes the complete turn/prompt envelope and no phantom event", () => {
    const descriptor = describeConversationCapabilities();
    expect(descriptor.turnStates).toEqual([...CHAT_TURN_STATES]);
    for (const state of ["accepted", "queued", "running", "cancelled", "interrupted"]) {
      expect(descriptor.turnStates).toContain(state);
    }
    for (const type of [
      "chat_turn_status", "permission_required", "question_required", "plan_required",
      "permission_expired", "question_expired", "plan_expired", "session_lifecycle",
    ]) {
      expect(descriptor.events).toContain(type);
    }
    // `text_delta` had no producer; it must never be advertised again.
    expect(descriptor.events).not.toContain("text_delta");
    expect(CONVERSATION_EVENT_TYPES).not.toContain("text_delta");
    // The descriptor is append-only: no duplicated ids.
    expect(new Set(descriptor.events).size).toBe(descriptor.events.length);
  });
});
