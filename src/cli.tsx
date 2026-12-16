#!/usr/bin/env bun


// SuperAgent is Bun-native. Do not silently start under Node, where the
// memory/worker pipeline may use incompatible SQLite and loader behavior.
const bunRuntimeVersion = (process.versions as any)?.bun;
const bunParts = (bunRuntimeVersion?.split(".").map(Number) ?? []) as number[];
const isAdequateBun = Boolean(
  bunRuntimeVersion &&
  (bunParts[0] > 1 || (bunParts[0] === 1 && (bunParts[1] > 4 || (bunParts[1] === 4 && bunParts[2] >= 2))))
);

if (!isAdequateBun) {
  console.error("SuperAgent requires Bun 1.4.2 or newer. Node.js launchers are unsupported. Start with: bun dist/cli.js");
  process.exit(1);
}

// Emergency terminal cleanup for uncaught crashes in the CLI
const emergencyRestoreTerminal = () => {
  try {
    if (process.stdout.isTTY) {
      process.stdout.write("\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?25h");
    }
  } catch {}
  try {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      process.stdin.setRawMode(false);
    }
    process.stdin.pause();
  } catch {}
};
// Prevent MaxListenersExceededWarning across CLI subsystems (mouse, SIGINT, bridges)
process.setMaxListeners(50);

// Suppress experimental warnings (e.g. node:sqlite) from cluttering user terminal
const originalEmitWarning = process.emitWarning;
process.emitWarning = (warning: any, ...args: any[]) => {
  if (typeof warning === "string" && warning.includes("SQLite")) return;
  if (warning && typeof warning === "object" && warning.name === "ExperimentalWarning" && String(warning.message).includes("SQLite")) return;
  return (originalEmitWarning as any).call(process, warning, ...args);
};

process.once("uncaughtException", (err) => {
  emergencyRestoreTerminal();
  // Print the stack as a string: passing the Error object loses it in log
  // mirrors that JSON-format arguments (non-enumerable props serialise to {}).
  console.error(`\n[FATAL ERROR]: ${err?.stack ?? String(err)}`);
  process.exit(1);
});
process.once("unhandledRejection", (reason) => {
  emergencyRestoreTerminal();
  console.error(`\n[FATAL REJECTION]: ${(reason as Error)?.stack ?? String(reason)}`);
  process.exit(1);
});

if (process.argv.includes("--sync-history-only")) {
  try {
    const { syncAllHistoryToRMemory } = await import("./core/historySearch.js");
    await syncAllHistoryToRMemory();
  } catch (err) {
    console.error("History sync background process failed:", err);
  }
  try {
    const { closeHistoryDb } = await import("./core/config.js");
    closeHistoryDb();
  } catch {}
  process.exit(0);
}

if (process.argv[2] === "studio" || process.argv[2] === "motion") {
  const { handleMotionCliCommand } = await import("./core/commands/motionCliHandler.js");
  process.exit(await handleMotionCliCommand(process.argv.slice(3)));
}

if (process.argv[2] === "vision-to-code") {
  const { handleVisionToCodeCliCommand } = await import("./core/vision/cli/visionCliCommand.js");
  process.exit(await handleVisionToCodeCliCommand(process.argv.slice(3), { cwd: process.cwd() }));
}

if (process.argv[2] === "memory") {
  const { handleMemorySweepCliCommand } = await import("./core/commands/memorySweepCliHandler.js");
  const exitCode = await handleMemorySweepCliCommand(process.argv.slice(3));
  process.exit(exitCode);
}

if (process.argv[2] === "channel-host") {
  try {
    const { handleChannelHostCliCommand } = await import("./core/runtime/channelHost.js");
    const serving = await handleChannelHostCliCommand(process.argv.slice(3));
    if (serving) {
      void import("./core/runtime/trayAutoLauncher.js")
        .then(({ autoLaunchSuperAgentTray }) => autoLaunchSuperAgentTray()).catch(() => {});
      await new Promise(() => {});
    }
    process.exit(0);
  } catch (error) {
    console.error("[Channel Host] " + String(error));
    process.exit(1);
  }
}

if (process.argv[2] === "transport") {
  try {
    const { handleTransportCliCommand } = await import("./core/runtime/transportHost.js");
    const running = await handleTransportCliCommand(process.argv.slice(3));
    if (running) {
      void import("./core/runtime/trayAutoLauncher.js")
        .then(({ autoLaunchSuperAgentTray }) => autoLaunchSuperAgentTray()).catch(() => {});
      await new Promise(() => {});
    }
    process.exit(0);
  } catch (error) {
    console.error("[Transport] " + String(error));
    process.exit(1);
  }
}

if (process.argv[2] === "senopati") {
  const {handleSenopatiCliCommand} =
    await import("./core/commands/senopatiCliHandler.js");
  process.exit(await handleSenopatiCliCommand(process.argv.slice(3)));
}

if (process.argv[2] === "core") {
  try {
    const { handleCoreCliCommand } = await import("./core/runtime/coreSupervisor.js");
    await handleCoreCliCommand(process.argv.slice(3));
    if (process.argv[3] === "start" || process.argv[3] === "recover") await new Promise(() => {});
    process.exit(0);
  } catch (error) {
    console.error("[Core] " + String(error));
    process.exit(1);
  }
}

if (process.argv[2] === "lifecycle") {
  try {
    const { handleLifecycleCliCommand } = await import("./core/commands/lifecycleCliHandler.js");
    await handleLifecycleCliCommand(process.argv.slice(3));
    process.exit(0);
  } catch (error) {
    console.error("[Lifecycle] " + String(error));
    process.exit(1);
  }
}

if (process.argv[2] === "delegate") {
  try {
    const { handleDelegateCliCommand } = await import("./core/commands/delegateCliHandler.js");
    await handleDelegateCliCommand(process.argv.slice(3));
    process.exit(0);
  } catch (error) {
    console.error("[Delegate] " + String(error));
    process.exit(1);
  }
}
if (process.argv[2] === "deps" || process.argv[2] === "dependencies") {
  const { handleDependenciesCli } = await import("./core/runtime/nativeDependencies.js");
  process.exit(await handleDependenciesCli(process.argv.slice(3)));
}

if (process.argv[2] === "login") {
  const { handleLoginCliCommand } = await import("./core/commands/loginCliHandler.js");
  await handleLoginCliCommand(process.argv.slice(3));
  process.exit(0);
}

if (process.argv[2] === "preset") {
  const { handlePresetCliCommand } = await import("./core/commands/presetCliHandler.js");
  await handlePresetCliCommand(process.argv.slice(3));
  process.exit(0);
}

if (process.argv[2] === "session") {
  const { handleSessionCliCommand } = await import("./core/commands/sessionCliHandler.js");
  await handleSessionCliCommand(process.argv.slice(3));
  process.exit(0);
}

if (process.argv[2] === "create" || process.argv[2] === "init-project" || process.argv[2] === "new-project") {
  const { handleCreateCliCommand } = await import("./core/commands/createCliHandler.js");
  await handleCreateCliCommand(process.argv.slice(3));
  process.exit(0);
}

if (process.argv[2] === "setup") {
  // Initial setup also checks native media prerequisites. Only an interactive
  // operator can approve a package-manager installation here.
  const { promptNativeDependencyInstall } = await import("./core/runtime/nativeDependencies.js");
  await promptNativeDependencyInstall();
  const { handleLoginCliCommand } = await import("./core/commands/loginCliHandler.js");
  // Launch login wizard in guided add mode
  const args = process.argv.slice(3);
  if (args.length === 0) {
    // Native setup wizard (slice 171): interactive guided flow in the
    // Rune wizard binary when it resolves; TS instructions remain fallback.
    const { resolveNativeWizardBinary } = await import("./core/runtime/nativeCoreSpawn.js");
    const nativeWizard = resolveNativeWizardBinary();
    if (nativeWizard) {
      const { spawn: spawnWizard } = await import("node:child_process");
      const child = spawnWizard(nativeWizard, [], { stdio: "inherit", windowsHide: true });
      const code = await new Promise<number>((resolve) => {
        child.once("error", () => resolve(1));
        child.once("exit", (c, signal) => resolve(typeof c === "number" ? c : signal ? 130 : 1));
      });
      process.exit(code);
    }
    // If no args, print guided setup instructions and redirect to login add
    console.log(`
Superagent Setup Wizard
=======================

To configure an AI provider, run one of the following:

  superagent login add openrouter   <api_key>
  superagent login add anthropic    <api_key>
  superagent login add openai       <api_key>
  superagent login add gemini       <api_key>
  superagent login add custom       <base_url> <api_key>

After adding a provider, use:
  superagent preset list            - list available model presets
  superagent preset use <name>      - activate a preset
  superagent                        - start the interactive terminal

For full login help:
  superagent login --help
`);
  } else {
    await handleLoginCliCommand(["add", ...args]);
  }
  process.exit(0);
}

if (process.argv[2] === "mcp") {
  const sub = process.argv[3]?.toLowerCase();
  if (sub === "ingress-stage") {
    try {
      const { runMcpIngressStage } = await import("./core/runtime/mcpIngressCli.js");
      await runMcpIngressStage(process.argv.slice(4));
      await new Promise(() => {});
    } catch (error) {
      console.error("[MCP ingress stage] "+String(error));
      process.exit(1);
    }
  }
  if (sub === "oauth-stage") {
    try {
      const { runIndependentOAuthStage } = await import("./core/runtime/mcpOAuthStage.js");
      await runIndependentOAuthStage(process.argv.slice(4));
      await new Promise(() => {});
    } catch (error) {
      console.error("[MCP OAuth stage] " + String(error));
      process.exit(1);
    }
    // The explicitly staged OAuth server lives until its owner closes it.
  }
  if (sub === "backend-worker") {
    try {
      const { runReloadableMcpBackendWorker } = await import("./core/runtime/mcpReloadableBackend.js");
      await runReloadableMcpBackendWorker();
    } catch (error) {
      console.error("[MCP private backend] " + String(error));
      process.exit(1);
    }
  }
  if (sub === "tunnel-launcher") {
    try {
      const { runManagedMcpTunnelLauncher } = await import("./core/runtime/mcpManagedTunnelOwner.js");
      await runManagedMcpTunnelLauncher(process.argv.slice(4));
    } catch (error) {
      if (typeof process.send === "function") {
        process.send({ type: "mcp-tunnel-owner-error", pid: process.pid,
          error: error instanceof Error ? error.message : String(error) });
      }
      console.error("[MCP tunnel launcher] " + String(error));
      process.exit(1);
    }
  }
  if (sub === "tunnel-owner") {
    try {
      const { runManagedMcpTunnelOwner } = await import("./core/runtime/mcpManagedTunnelOwner.js");
      await runManagedMcpTunnelOwner(process.argv.slice(4));
    } catch (error) {
      if (typeof process.send === "function") {
        process.send({ type: "mcp-tunnel-owner-error", pid: process.pid,
          error: error instanceof Error ? error.message : String(error) });
      }
      console.error("[MCP tunnel owner] " + String(error));
      process.exit(1);
    }
  }
  if (sub === "lifecycle") {
    try {
      const { handleMcpOwnerLifecycle } = await import("./core/runtime/mcpOwnerLifecycle.js");
      const result = await handleMcpOwnerLifecycle(
        process.argv.slice(4), process.argv[1] || "",
      );
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    } catch (error) {
      console.error("[MCP lifecycle] " + String(error));
      process.exit(1);
    }
  }
  if (sub === "owner-sandbox") {
    try {
      const { runIsolatedMcpOwner } = await import("./core/runtime/mcpOwnerSandbox.js");
      await runIsolatedMcpOwner(process.argv.slice(4));
      await new Promise(() => {});
    } catch (error) {
      console.error("[MCP owner sandbox] " + String(error));
      process.exit(1);
    }
  }
  if (sub === "register") {
    const { registerToAgyConfig } = await import("./core/mcp/mcpRegistration.js");
    const res = registerToAgyConfig();
    console.log(res.message);
    process.exit(res.success ? 0 : 1);
  } else if ([ "list", "ls", "add", "add-http", "remove", "rm", "delete", "use", "reload", "logs", "log", "tunnel", "help", "--help", "-h"].includes(sub) || !sub) {
    const { handleMcpCliCommand } = await import("./core/commands/mcpCliHandler.js");
    await handleMcpCliCommand(process.argv.slice(3));
    process.exit(0);
  }
}

// Never accept OS sandbox requirements based solely on an application toggle.
// A trusted launcher must verify the OS token and enforce ACL access probes.
if (process.env.SUPERAGENT_REQUIRE_OS_SANDBOX === "1") {
  const { execFileSync } = await import("node:child_process");
  const expected = process.env.SUPERAGENT_OS_RUNNER_IDENTITY?.trim();
  let actual = "";
  try {
    if (process.platform === "win32") actual = execFileSync("whoami.exe", [], { encoding: "utf8", timeout: 3000, windowsHide: true }).trim();
  } catch {}
  if (!expected || actual.toLowerCase() !== expected.toLowerCase()) {
    process.stderr.write("OS sandbox required: Windows process identity does not match SUPERAGENT_OS_RUNNER_IDENTITY; refusing to start.\n");
    process.exit(78);
  }
  const probePath = process.env.SUPERAGENT_OS_DENIED_PROBE_PATH;
  if (!probePath) {
    process.stderr.write("OS sandbox required: SUPERAGENT_OS_DENIED_PROBE_PATH must identify a denied file for access verification.\n");
    process.exit(78);
  }
  const { openSync, closeSync } = await import("node:fs");
  let unexpectedlyReadable = false;
  try { const handle = openSync(probePath, "r"); closeSync(handle); unexpectedlyReadable = true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") {
      process.stderr.write("OS sandbox probe inconclusive (not a permission denial): " + String(error) + "\n");
      process.exit(78);
    }
  }
  if (unexpectedlyReadable) {
    process.stderr.write("OS sandbox required: denied probe was readable; refusing to start.\n");
    process.exit(78);
  }
}

if (
  process.argv.includes("--mcp") ||
  process.argv.includes("--mcp-server") ||
  process.argv[2] === "mcp-server"
) {
  const path = await import("path");
  const fs = await import("fs");
  const workspaceIndex = process.argv.findIndex((arg) => arg === "--workspace" || arg === "-w");
  let workspaceVal: string | undefined = undefined;
  if (workspaceIndex !== -1 && workspaceIndex + 1 < process.argv.length) {
    const nextArg = process.argv[workspaceIndex + 1];
    workspaceVal = nextArg;
  }
  const resolvedWs = workspaceVal ? path.resolve(workspaceVal) : process.cwd();
  if (workspaceVal && fs.existsSync(resolvedWs)) {
    try {
      process.chdir(resolvedWs);
    } catch {}
  }
  // Native MCP stdio server (Rune+Rust, slice 142 bin) preferred;
  // TS runtime is the fallback when no native binary resolves.
  const { resolveNativeMcpBinary } = await import("./core/runtime/nativeCoreSpawn.js");
  const nativeMcp = resolveNativeMcpBinary();
  if (nativeMcp) {
    void import("./core/runtime/trayAutoLauncher.js")
      .then(({ autoLaunchSuperAgentTray }) => autoLaunchSuperAgentTray()).catch(() => {});
    const { spawn: spawnMcpChild } = await import("node:child_process");
    const child = spawnMcpChild(nativeMcp, ["--workspace", resolvedWs], { stdio: "inherit", windowsHide: true });
    const code = await new Promise<number>((resolve) => {
      child.once("error", () => resolve(1));
      child.once("exit", (c, signal) => resolve(typeof c === "number" ? c : signal ? 130 : 1));
    });
    process.exit(code);
  }
  const { startSuperagentMcpServer } = await import("./core/mcp/superagentMcpServer.js");
  await startSuperagentMcpServer({ workspace: resolvedWs });
  void import("./core/runtime/trayAutoLauncher.js")
    .then(({ autoLaunchSuperAgentTray }) => autoLaunchSuperAgentTray()).catch(() => {});
  // Keep process alive while Stdio transport runs
  await new Promise(() => {});
}

if (
  process.argv.includes("--acp") ||
  process.argv.includes("--acp-server") ||
  process.argv[2] === "acp"
) {
  const path = await import("path");
  const fs = await import("fs");
  const workspaceIndex = process.argv.findIndex((arg) => arg === "--workspace" || arg === "-w");
  let workspaceVal: string | undefined = undefined;
  if (workspaceIndex !== -1 && workspaceIndex + 1 < process.argv.length) {
    workspaceVal = process.argv[workspaceIndex + 1];
  }
  const resolvedWs = workspaceVal ? path.resolve(workspaceVal) : process.cwd();
  if (workspaceVal && fs.existsSync(resolvedWs)) {
    try {
      process.chdir(resolvedWs);
    } catch {}
  }
  // Native ACP server (Rune+Rust, slice 148) preferred; TS runtime is the
  // fallback when no native binary resolves.
  const { resolveNativeAcpBinary } = await import("./core/runtime/nativeCoreSpawn.js");
  const nativeAcp = resolveNativeAcpBinary();
  if (nativeAcp) {
    const { spawn: spawnChild } = await import("node:child_process");
    const child = spawnChild(nativeAcp, ["--workspace", resolvedWs], { stdio: "inherit", windowsHide: true });
    const code = await new Promise<number>((resolve) => {
      child.once("error", () => resolve(1));
      child.once("exit", (c, signal) => resolve(typeof c === "number" ? c : signal ? 130 : 1));
    });
    process.exit(code);
  }
  const { startSuperagentAcpServer } = await import("./core/channels/acp/acpRuntime.js");
  await startSuperagentAcpServer({ workspace: resolvedWs });
  // Keep process alive while Stdio transport runs
  await new Promise(() => {});
}

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  const { getSuperAgentVersion } = await import("./core/config/paths.js");
  console.log(getSuperAgentVersion());
  process.exit(0);
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`
Usage: superagent [command/options] [prompt]

Commands:
  setup             Run interactive provider and initial setup wizard
  deps check        Check native dependencies (FFmpeg/ffprobe)
  deps install      Install missing native dependencies with explicit approval
  login             Manage provider authentication (add, list, use, remove)
  preset            Manage model presets (list, use, show)
  session           Manage conversation sessions (list, export, clear --empty, import)
  memory            Review RMemory retention (sweep [--apply])
  daemon            Manage background daemon & cron scheduler (start, stop, status, list, add, remove, run)
  drain all         Gracefully drain and stop all background services, Core, tunnels, and daemons
  stop all          Alias for drain all
  core              Manage supervised API core (start, recover, status, restart, rollback, drain)
  transport         Run independent loopback T-Line transport host (start, status)
  channel-host      Run independent Muse/Telegram channel owner (serve, status)
  gateway           Manage the omnichannel messaging gateway (status, enable, disable, listen, poll)
  muse              Coordinate with remote AI agent (status, config, watch [projects...], run)
  tunnel            Manage Cloudflare quick tunnels (list, start [--https], stop, status)
  mcp               Manage MCP servers (list, add, remove, register)
  selfdev           Manage self-development behavioral lessons (status, list, distill, approve, reject, retire)
  skill             Manage and synthesize reusable skills (list, synth)
  create <name>     Create a new instant project workspace (empty project by default)

Options:
  -r, --resume            Resume the last active session
  -w, --workspace <path>  Target workspace directory path
  -ws, --workspace-ssh <T> Target remote SSH workspace (e.g. user@host:/path)
  -p, --preset <name>     Activate a model preset for this session
  --model <model_name>    Override active model for this session
  --provider <id>         Override active provider profile for this session
  -y, --yolo              Enable Scoped YOLO mode (auto-approve within project & 1 parent level above)
  --yolo-full             Enable Full YOLO mode (auto-approve system-wide, unrestricted)
  --mcp, --mcp-server     Start Superagent as an MCP (Model Context Protocol) server
  --acp, --acp-server     Start Superagent as an ACP (Agent Client Protocol) server for T-Line/IDEs
  -q, --quick             Fast startup path, bypass interactive progress UI
  --skip-startup-check    Alias for --quick
  -s, --server [P]        Start API server (default port: 7888)
  --attach [P|URL]        Attach thin terminal to a running Core (default port: 7888)
  --session <id>          With --attach: resume a stored session on start
  --continue              With --attach: resume the newest stored session
  --list-sessions         With --attach: print stored sessions and exit
  -t, --tunnel            Pair with --server to expose API server via Cloudflare HTTPS quick tunnel
  -m, --client-mode <M>   Client mode for server: 'chrome-extension' or 'tline' (default: tline)
  -v, --version           Show version number and exit
  -h, --help              Show this help message and exit

Examples:
  superagent deps check
  superagent deps install            # asks for confirmation
  superagent deps install --yes      # explicit non-interactive approval
  superagent login list
  superagent login add openrouter sk-or-v1-...
  superagent preset list
  superagent preset use dev
  superagent drain all
  superagent stop all
  superagent daemon list
  superagent daemon add --name nightly --cron "0 2 * * *" --prompt "Clean cache"
  superagent tunnel list
  superagent tunnel start --https
  superagent --server 7888 --tunnel
  superagent muse tunnel list
  superagent muse watch ./backend ./frontend
  superagent -q "explain quantum computing in simple terms"
  superagent --preset dev "explain quantum computing in simple terms"
  superagent -ws root@192.168.1.100:/home/app
  superagent --mcp
  superagent --acp                        # start ACP stdio server for T-Line / Zed
  superagent mcp register
  superagent session list -w ./my-project
  superagent memory sweep                 # preview only
  superagent memory sweep --apply         # mark eligible records expired, never delete
  superagent session export sess_123 -o output.md
  superagent session clear --empty
  superagent --resume
  superagent --server 7888 --client-mode tline
`);
  process.exit(0);
}

const cmdFirst = process.argv[2]?.toLowerCase();
if (cmdFirst === "drain" || cmdFirst === "stop") {
  const target = process.argv[3]?.toLowerCase();
  if (target === "all" || target === "--all" || !target) {
    const { runUnifiedDrainCli } = await import("./core/runtime/unifiedDrain.js");
    await runUnifiedDrainCli(process.argv.slice(3));
    process.exit(0);
  }
}

const daemonIndex = process.argv.findIndex(arg => arg === "daemon" || arg === "--daemon");
if (daemonIndex !== -1) {
  const daemonArgs = process.argv.slice(daemonIndex + 1);
  // Native daemon CLI (slices 149-150) handles every subcommand;
  // the TS runtime remains the fallback when no binary resolves.
  const daemonSub = (daemonArgs[0] ?? "status").toLowerCase();
  const nativeDaemonSubs = new Set(["status", "top", "dashboard", "dash", "list", "add", "remove", "delete", "start", "stop", "run", "runs", "inspect-run"]);
  if (nativeDaemonSubs.has(daemonSub)) {
    const { resolveNativeDaemonBinary } = await import("./core/runtime/nativeCoreSpawn.js");
    const nativeDaemon = resolveNativeDaemonBinary();
    if (nativeDaemon) {
      const { spawn: spawnDaemonChild } = await import("node:child_process");
      const child = spawnDaemonChild(nativeDaemon, daemonArgs, { stdio: "inherit", windowsHide: true });
      const code = await new Promise<number>((resolve) => {
        child.once("error", () => resolve(1));
        child.once("exit", (c, signal) => resolve(typeof c === "number" ? c : signal ? 130 : 1));
      });
      process.exit(code);
    }
  }
  const { handleDaemonCli } = await import("./core/daemon/daemonCli.js");
  await handleDaemonCli(daemonArgs);
  process.exit(0);
}

if (process.argv[2] === "gateway") {
  const { gatewayManager } = await import("./core/gateway/gatewayManager.js");
  const subcommand = process.argv[3]?.toLowerCase() || "status";
  switch (subcommand) {
    case "status": {
      const status = gatewayManager.getStatus();
      const cfg = gatewayManager.getConfig();
      console.log(`Gateway: ${status.enabled ? "enabled" : "disabled"} | Mode: ${cfg.defaultMode}`);
      for (const [ch, st] of Object.entries(status.channels)) {
        const s = st as any;
        console.log(`  ${ch.padEnd(10)}: ${s.enabled ? "on" : "off"} | configured=${s.configured} | recv=${s.messagesReceived} sent=${s.messagesSent}`);
      }
      break;
    }
    case "enable":
      gatewayManager.updateConfig({ enabled: true });
      console.log("Gateway enabled.");
      break;
    case "disable":
      gatewayManager.updateConfig({ enabled: false });
      console.log("Gateway disabled.");
      break;
    case "listen":
    case "start": {
      const port = parseInt(process.argv[4], 10) || 7890;
      const { startGatewayServer } = await import("./core/gateway/gatewayServer.js");
      await startGatewayServer({ port });
      // Keep process alive while listening
      await new Promise(() => {});
      break;
    }
    case "poll": {
      const channel = process.argv[4] || "all";
      const { startGatewayPolling } = await import("./core/gateway/gatewayPoller.js");
      await startGatewayPolling({ channels: channel });
      // Keep process alive while polling
      await new Promise(() => {});
      break;
    }
    default:
      console.log(`Unknown gateway subcommand: ${subcommand}`);
      console.log("Available: status | enable | disable | listen [port] | poll [telegram|discord|slack|all]");
      break;
  }
  process.exit(0);
}

if (process.argv[2] === "muse") {
  const { handleMuseCliCommand } = await import("./core/remoteAgent/museCli.js");
  await handleMuseCliCommand(process.argv.slice(3));
  process.exit(0);
}

if (process.argv[2] === "tunnel" || process.argv[2] === "tunnels") {
  const { handleMuseCliCommand } = await import("./core/remoteAgent/museCli.js");
  const subArgs = process.argv[2] === "tunnels"
    ? ["tunnel", "list", ...process.argv.slice(3)]
    : ["tunnel", ...process.argv.slice(3)];
  await handleMuseCliCommand(subArgs);
  process.exit(0);
}

if (process.argv[2] === "selfdev") {
  const { handleSelfDevCliCommand } = await import("./core/commands/selfdevCliHandler.js");
  await handleSelfDevCliCommand(process.argv.slice(3));
  process.exit(0);
}

if (process.argv[2] === "skill" || process.argv[2] === "skills") {
  // Native skill lifecycle actions (slice 169 feedback; slices
  // 172-173 evaluate/compare/revise/candidates/promote/rollback/
  // disable/retire): daemon binary first, TS remains the fallback
  // when no native binary resolves. Only replay stays TS.
  const skillAction = process.argv[3];
  if (skillAction && ["feedback", "compare", "revise", "evaluate", "candidates", "promote", "rollback", "disable", "retire"].includes(skillAction)) {
    const { resolveNativeDaemonBinary } = await import("./core/runtime/nativeCoreSpawn.js");
    const nativeDaemon = resolveNativeDaemonBinary();
    if (nativeDaemon) {
      const { spawn: spawnSkillChild } = await import("node:child_process");
      const child = spawnSkillChild(nativeDaemon, ["skill-" + skillAction, ...process.argv.slice(4)], { stdio: "inherit", windowsHide: true });
      const code = await new Promise<number>((resolve) => {
        child.once("error", () => resolve(1));
        child.once("exit", (c, signal) => resolve(typeof c === "number" ? c : signal ? 130 : 1));
      });
      process.exit(code);
    }
  }
  const { handleSkillCliCommand } = await import("./core/commands/skillCliHandler.js");
  await handleSkillCliCommand(process.argv.slice(3));
  process.exit(0);
}

const attachIndex = process.argv.findIndex(arg => arg === "--attach" || arg.startsWith("--attach="));
if (attachIndex !== -1) {
  // Thin-terminal mode: delegate to the native Rune+Rust attach client
  // with the same argv surface the TS thin terminal used to parse.
  const { runNativeAttachForeground } = await import("./core/runtime/nativeCoreSpawn.js");
  process.exit(await runNativeAttachForeground(process.argv.slice(attachIndex)));
}

const serverIndex = process.argv.findIndex(arg => arg === "--server" || arg === "-s" || arg === "--server-only");
if (serverIndex !== -1) {
  let port = 7888;
  if (serverIndex + 1 < process.argv.length) {
    const nextArg = process.argv[serverIndex + 1];
    const parsed = parseInt(nextArg, 10);
    if (!isNaN(parsed) && parsed > 0) {
      port = parsed;
    }
  }

  let clientMode: "chrome-extension" | "tline" = "tline";
  if (process.argv.includes("--chrome-extension")) {
    clientMode = "chrome-extension";
  } else if (process.argv.includes("--tline")) {
    clientMode = "tline";
  } else {
    const clientModeIndex = process.argv.findIndex(arg => arg === "--client-mode" || arg === "--clientMode" || arg === "-m");
    if (clientModeIndex !== -1 && clientModeIndex + 1 < process.argv.length) {
      const modeVal = process.argv[clientModeIndex + 1].toLowerCase();
      if (modeVal.includes("chrome") || modeVal.includes("extension") || modeVal === "ext") {
        clientMode = "chrome-extension";
      } else if (modeVal.includes("tline") || modeVal.includes("cli")) {
        clientMode = "tline";
      }
    }
  }

  const hasTunnel = process.argv.includes("--tunnel") || process.argv.includes("-t");
  if (process.env.SUPERAGENT_CORE_WORKER === "1") {
    const { bootstrapCoreWorkerDelegateForwardingVerifier } =
      await import("./core/runtime/delegateForwardingLifecycle.js");
    await bootstrapCoreWorkerDelegateForwardingVerifier();
  }
  const { startNativeCoreServer } = await import("./core/runtime/nativeCoreSpawn.js");
  const serverInstance = await startNativeCoreServer(port, clientMode);

  if (hasTunnel && serverInstance) {
    try {
      const { startQuickTunnel, stopQuickTunnel } = await import("./core/remoteAgent/cloudflareTunnel.js");
      const { getServerAuthToken } = await import("./core/utils/serverSecurity.js");
      console.log(`[Cloudflare Tunnel] Starting quick HTTPS tunnel for port ${port}...`);
      const meta = await startQuickTunnel({ port, host: "127.0.0.1", path: "" });
      const token = getServerAuthToken(port);
      console.log("");
      console.log("═════════════════════════════════════════════════════════════════════════════");
      console.log("  Superagent HTTP REST/SSE Server & Cloudflare Quick Tunnel Online!");
      console.log("═════════════════════════════════════════════════════════════════════════════");
      console.log(`  Public HTTPS URL  : ${meta.publicUrl}`);
      console.log(`  Local Target      : ${meta.localUrl}`);
      console.log(`  Server Port       : ${port}`);
      console.log(`  Process PID       : ${meta.pid}`);
      console.log(`  Bearer Token      : ${token}`);
      console.log("═════════════════════════════════════════════════════════════════════════════");
      console.log(`Test: curl -H "Authorization: Bearer ${token}" ${meta.publicUrl}/api/status\n`);

      const cleanTunnelExit = async () => {
        try {
          await stopQuickTunnel(port);
        } catch {}
      };
      process.on("SIGINT", cleanTunnelExit);
      process.on("SIGTERM", cleanTunnelExit);
    } catch (err: any) {
      console.error(`[Cloudflare Tunnel Error] ${err?.message}`);
    }
  }
} else {
  // Boot the main CLI logic
  const { runCli } = await import("./cliMain.js");
  await runCli();
}

export {};
