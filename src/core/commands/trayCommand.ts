import type { SlashCommand, SlashCommandContext } from "./types.js";
import { registry } from "./registry.js";

function emit(ctx: SlashCommandContext, type: "system" | "error", content: string): void {
  ctx.addLine({ type, content, timestamp: Date.now() });
}

const USAGE = [
  "Usage: /tray [status|start]",
  "  status  Show the tray executable, install count, live owner and autostart gate.",
  "  start   Launch the companion tray now (explicit request; ignores autostart preference).",
  "The tray is a Windows companion app and never owns the Core runtime.",
].join("\n");

export const trayCommand: SlashCommand = {
  name: "tray",
  description: "Show status or start the SuperAgent Tray companion app",
  async execute(args, ctx) {
    const action = (args.trim().split(/\s+/)[0] || "status").toLowerCase();
    // Loaded lazily so the CLI startup path never pulls the launcher in.
    const { launchSuperAgentTray, getTrayRuntimeStatus } = await import("../runtime/trayAutoLauncher.js");

    if (action === "start" || action === "launch" || action === "open") {
      const result = launchSuperAgentTray({ manual: true });
      const lines = result.launched
        ? [
            "SUPERAGENT TRAY — LAUNCH REQUESTED",
            `Executable: ${result.executable}`,
            result.pid ? `Spawned PID: ${result.pid} (detached; not verified by the OS)` : "Detached process requested.",
            "The tray owns no agent or server; it attaches to the running Core.",
          ]
        : [
            "SUPERAGENT TRAY — NOT LAUNCHED",
            `Reason: ${result.reason}`,
            result.detail,
          ];
      emit(ctx, result.launched ? "system" : "error", lines.join("\n"));
      return;
    }

    if (action === "status") {
      const status = getTrayRuntimeStatus();
      const owner = status.owner
        ? `PID ${status.owner.pid} (${status.owner.alive ? "ALIVE" : "NOT RUNNING"})`
        : "not running";
      emit(ctx, "system", [
        "SUPERAGENT TRAY — STATUS",
        `Platform: ${status.platform} (${status.supported ? "supported" : "unsupported"})`,
        `Executable: ${status.executable ?? "NOT INSTALLED"}`,
        `Installed releases: ${status.installedReleases}`,
        `Active digest: ${status.activeDigest ? status.activeDigest.slice(0, 12) : "unknown"}`,
        `Live tray owner: ${owner}`,
        `Autostart: ${status.autostart.allowed ? "ALLOWED" : `DISABLED (${status.autostart.blockedBy})`}`,
        "",
        "Use /tray start to launch the tray now.",
      ].join("\n"));
      return;
    }

    emit(ctx, "error", USAGE);
  },
};

registry.register(trayCommand);
