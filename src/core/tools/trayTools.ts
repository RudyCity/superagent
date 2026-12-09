import { Tool } from "./types.js";

export const controlSuperagentTrayTool: Tool = {
  name: "control_superagent_tray",
  description:
    "Inspect or start the SuperAgent Tray companion app (Windows only). 'status' reports the resolved executable, installed release count, live tray owner and whether autostart is gated. 'start' launches the tray now as an explicit request, which ignores the saved autostart preference. The tray is a GUI companion: it owns no agent, Core, or MCP runtime, and a successful call only proves the launch was requested, not that the OS kept the process alive.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["status", "start"],
        description: "status: read-only report. start: request an immediate tray launch.",
      },
    },
    required: ["action"],
  },
  async execute(args) {
    const action = String(args?.action ?? "status").toLowerCase();
    const { launchSuperAgentTray, getTrayRuntimeStatus } = await import("../runtime/trayAutoLauncher.js");

    if (action === "start" || action === "launch" || action === "open") {
      const result = launchSuperAgentTray({ manual: true });
      return JSON.stringify({ action: "start", ...result }, null, 2);
    }
    if (action === "status") {
      return JSON.stringify({ action: "status", ...getTrayRuntimeStatus() }, null, 2);
    }
    return JSON.stringify({
      error: "Unsupported action. Use 'status' or 'start'.",
      action,
    }, null, 2);
  },
};
