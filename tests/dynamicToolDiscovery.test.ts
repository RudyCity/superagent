import { describe, expect, it, vi } from "vitest";
import { Agent } from "../src/core/agent.js";
import type { Tool } from "../src/core/tools/types.js";
import { PRE_EXPOSED_TOOL_NAMES, ToolDiscoveryState } from "../src/core/tools/toolDiscoveryState.js";
import { listToolsTool, describeToolTool } from "../src/core/tools/toolDiscoveryTools.js";

function fixture(name: string, description = `Tool for ${name}`): Tool {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    async execute() {
      return `${name} executed`;
    },
  };
}

function catalog(...tools: Tool[]): Tool[] {
  return [
    { ...listToolsTool, execute: listToolsTool.execute },
    { ...describeToolTool, execute: describeToolTool.execute },
    ...tools,
  ];
}

describe("ToolDiscoveryState", () => {
  it("exposes discovery schemas plus pre-exposed core tools before any describe", () => {
    const state = new ToolDiscoveryState();
    const authorized = catalog(fixture("read"), fixture("write_to_file"));

    const visible = state.getModelVisibleTools(authorized);

    expect(visible.map((tool) => tool.name)).toEqual([
      "list_tools",
      "describe_tool",
      "read",
      "write_to_file",
    ]);
  });

  it("pre-exposes the core file/search/shell tool set by default", () => {
    const state = new ToolDiscoveryState();
    const authorized = catalog(
      fixture("read"),
      fixture("read_document"),
      fixture("write_to_file"),
      fixture("replace_file_content"),
      fixture("multi_replace_file_content"),
      fixture("apply_patch"),
      fixture("ripgrep_search"),
      fixture("grep"),
      fixture("glob"),
      fixture("git_action"),
      fixture("run_command"),
      fixture("bash"),
      fixture("fetch_url"),
    );

    const visible = state.getModelVisibleTools(authorized).map((tool) => tool.name);

    expect(visible).toEqual([
      "list_tools",
      "describe_tool",
      "read",
      "read_document",
      "write_to_file",
      "replace_file_content",
      "multi_replace_file_content",
      "apply_patch",
      "ripgrep_search",
      "grep",
      "glob",
      "git_action",
      "run_command",
      "bash",
    ]);
    expect(PRE_EXPOSED_TOOL_NAMES.has("fetch_url")).toBe(false);
  });

  it("pre-exposes the memory tool set by default", () => {
    const state = new ToolDiscoveryState();
    const memoryTools = [
      "rmemory_archive_recovery",
      "rmemory_conversation_add",
      "rmemory_conversation_search",
      "rmemory_delete",
      "rmemory_export",
      "rmemory_inspect",
      "rmemory_migrate_legacy",
      "rmemory_read_cos",
      "rmemory_retention_review",
      "rmemory_review",
      "rmemory_revise",
      "rmemory_save",
      "rmemory_search",
      "rmemory_status",
      "rmemory_suggest",
      "rmemory_task_summary",
      "save_shared_memory",
      "read_shared_memory",
    ];
    const authorized = catalog(...memoryTools.map((name) => fixture(name)));

    const visible = state.getModelVisibleTools(authorized).map((tool) => tool.name);

    expect(visible).toEqual(["list_tools", "describe_tool", ...memoryTools]);
    for (const name of memoryTools) {
      expect(PRE_EXPOSED_TOOL_NAMES.has(name)).toBe(true);
    }
  });

  it("pre-exposes the Chrome CDP/vision tool set by default", () => {
    const state = new ToolDiscoveryState();
    const cdpTools = [
      "control_chrome_cdp",
      "control_chrome_vision",
      "control_isolated_cdp",
    ];
    const authorized = catalog(...cdpTools.map((name) => fixture(name)));

    const visible = state.getModelVisibleTools(authorized).map((tool) => tool.name);

    expect(visible).toEqual(["list_tools", "describe_tool", ...cdpTools]);
    for (const name of cdpTools) {
      expect(PRE_EXPOSED_TOOL_NAMES.has(name)).toBe(true);
    }
  });

  it("listing a tool does not expose its full schema", async () => {
    const state = new ToolDiscoveryState();
    const authorized = catalog(fixture("read"), fixture("write_to_file"));
    const wrapped = state.wrapTools(authorized);
    const list = wrapped.find((tool) => tool.name === "list_tools")!;

    await list.execute({ query: "read" }, process.cwd());

    expect(state.getModelVisibleTools(wrapped).map((tool) => tool.name)).toEqual([
      "list_tools",
      "describe_tool",
      "read",
      "write_to_file",
    ]);
  });

  it("exposes only authorized tools successfully described by the model", async () => {
    const state = new ToolDiscoveryState();
    const authorized = catalog(fixture("read"), fixture("write_to_file"));
    const wrapped = state.wrapTools(authorized);
    const describe = wrapped.find((tool) => tool.name === "describe_tool")!;

    await describe.execute({ tool: "read" }, process.cwd());

    expect(state.getModelVisibleTools(wrapped).map((tool) => tool.name)).toEqual([
      "list_tools",
      "describe_tool",
      "read",
      "write_to_file",
    ]);
  });

  it("returns a compact already-described note instead of the full schema on re-describe", async () => {
    const state = new ToolDiscoveryState();
    const authorized = catalog(fixture("read"), fixture("write_to_file"));
    const wrapped = state.wrapTools(authorized);
    const describe = wrapped.find((tool) => tool.name === "describe_tool")!;

    const first = await describe.execute({ tool: "read" }, process.cwd());
    expect(String(first)).not.toContain("alreadyDescribed");

    const second = await describe.execute({ tool: "read" }, process.cwd());
    const parsed = JSON.parse(String(second));
    expect(parsed[0].alreadyDescribed).toBe(true);
    expect(parsed[0].name).toBe("read");
  });

  it("can reset discovered schemas between independent tasks", async () => {
    const state = new ToolDiscoveryState();
    const authorized = catalog(fixture("read"));
    const wrapped = state.wrapTools(authorized);
    await wrapped.find((tool) => tool.name === "describe_tool")!.execute(
      { tool: "read" },
      process.cwd(),
    );
    expect(state.getModelVisibleTools(wrapped).map((tool) => tool.name)).toContain("read");

    state.reset();

    expect(state.getModelVisibleTools(wrapped).map((tool) => tool.name)).toEqual([
      "list_tools",
      "describe_tool",
      "read",
    ]);
  });

  it("keeps discovered schemas visible across turns until an explicit reset", async () => {
    const state = new ToolDiscoveryState();
    const authorized = catalog(fixture("fetch_url"));
    const wrapped = state.wrapTools(authorized);

    await wrapped.find((tool) => tool.name === "describe_tool")!.execute(
      { tool: "fetch_url" },
      process.cwd(),
    );

    // A later turn reuses the same state without reset: the tool stays visible
    // and is reported as discovered, so the model need not describe it again.
    expect(state.getModelVisibleTools(wrapped).map((tool) => tool.name)).toContain("fetch_url");
    expect(state.getDiscoveredNames()).toEqual(["fetch_url"]);
    expect(state.hasDiscovered("fetch_url")).toBe(true);
  });

  it("does not activate tools outside the agent's authorized catalog", async () => {
    const state = new ToolDiscoveryState();
    const authorized = catalog(fixture("read"));
    const wrapped = state.wrapTools(authorized);
    const describe = wrapped.find((tool) => tool.name === "describe_tool")!;

    const result = await describe.execute({ tool: "run_command" }, process.cwd());

    expect(String(result)).toContain("Unknown tool");
    expect(state.getModelVisibleTools(wrapped).map((tool) => tool.name)).toEqual([
      "list_tools",
      "describe_tool",
      "read",
    ]);
  });

  it("clears discovered schemas when the authorized catalog changes", async () => {
    const state = new ToolDiscoveryState();
    const firstCatalog = state.wrapTools(catalog(fixture("read")));
    await firstCatalog.find((tool) => tool.name === "describe_tool")!.execute(
      { tool: "read" },
      process.cwd(),
    );
    expect(state.getModelVisibleTools(firstCatalog).map((tool) => tool.name)).toContain("read");

    const changedCatalog = state.wrapTools(catalog(fixture("fetch_url")));
    expect(state.getModelVisibleTools(changedCatalog).map((tool) => tool.name)).toEqual([
      "list_tools",
      "describe_tool",
    ]);
    // Pre-exposed tools stay visible even after the catalog changes.
    expect(state.getModelVisibleTools(state.wrapTools(catalog(fixture("read")))).map((tool) => tool.name)).toEqual([
      "list_tools",
      "describe_tool",
      "read",
    ]);
  });

  it("preserves discovery when the wrapped discovery-tool schemas differ from registry metadata", async () => {
    const state = new ToolDiscoveryState();
    const authorized: Tool[] = [
      { ...listToolsTool, description: "Registry's list-tools contract", parameters: { type: "object", properties: { search: { type: "string" } } } },
      { ...describeToolTool, description: "Registry's describe-tools contract", parameters: { type: "object", properties: { selected: { type: "string" } } } },
      fixture("read"),
    ];
    const wrapped = state.wrapTools(authorized);
    await wrapped.find((tool) => tool.name === "describe_tool")!.execute(
      { tool: "read" },
      process.cwd(),
    );

    expect(state.getModelVisibleTools(wrapped).map((tool) => tool.name)).toEqual([
      "list_tools",
      "describe_tool",
      "read",
    ]);
  });

  it("does not hide a custom toolset that has no discovery entry points", () => {
    const state = new ToolDiscoveryState();
    const customTools = [fixture("custom_action")];

    expect(state.getModelVisibleTools(customTools)).toEqual(customTools);
  });

  it("keeps the full authorized catalog for execution while staging Single Mode schemas", async () => {
    const authorized = catalog(fixture("read"), fixture("write_to_file"));
    const agent = new Agent(vi.fn(), vi.fn(async () => true), vi.fn(async () => "continue"), undefined, authorized, process.cwd());
    agent.tier = "single";

    try {
      const activeTools = await agent.getActiveTools();
      expect(activeTools.map((tool) => tool.name)).toEqual([
        "list_tools",
        "describe_tool",
        "read",
        "write_to_file",
      ]);
      expect((await agent.getModelVisibleTools(activeTools)).map((tool) => tool.name)).toEqual([
        "list_tools",
        "describe_tool",
        "read",
        "write_to_file",
      ]);

      await activeTools.find((tool) => tool.name === "describe_tool")!.execute(
        { tool: "read" },
        process.cwd(),
      );

      expect((await agent.getModelVisibleTools(await agent.getActiveTools())).map((tool) => tool.name)).toEqual([
        "list_tools",
        "describe_tool",
        "read",
        "write_to_file",
      ]);
      expect((await agent.getActiveTools()).map((tool) => tool.name)).toContain("write_to_file");
    } finally {
      agent.dispose();
    }
  });

  it("clears discovered schemas when the Agent changes operational mode", async () => {
    const authorized = catalog(fixture("read"));
    const agent = new Agent(vi.fn(), vi.fn(async () => true), vi.fn(async () => "continue"), undefined, authorized, process.cwd());
    agent.tier = "single";

    try {
      const activeTools = await agent.getActiveTools();
      await activeTools.find((tool) => tool.name === "describe_tool")!.execute(
        { tool: "read" },
        process.cwd(),
      );
      expect(agent.isToolDiscovered("read")).toBe(true);

      agent.setMode("debug");

      expect(agent.isToolDiscovered("read")).toBe(false);
      // read stays model-visible because it is pre-exposed, even though the
      // discovered-schema activation was cleared by the mode change.
      expect((await agent.getModelVisibleTools(await agent.getActiveTools())).map((tool) => tool.name)).toEqual([
        "list_tools",
        "describe_tool",
        "read",
      ]);
    } finally {
      agent.dispose();
    }
  });

});
