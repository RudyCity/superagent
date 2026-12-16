import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { tryStatSync } from "./core/tools/helpers.js";
import { isPortInUse } from "./core/runtime/portProbe.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import { getConfig, closeHistoryDb } from "./core/config.js";
import { isDirectoryTrusted, addTrustedDirectory, ensureDirectoryTrusted } from "./core/config/jsonConfig.js";
import { backgroundTasks, isTaskInWorkspace, masterAgentRef } from "./core/tools/state.js";
import { cancelAllSubagents } from "./core/tools/subagentCancel.js";
import { killProcessTree } from "./core/tools/shellTools.js";
import { logCli, logCliSync } from "./core/utils/unifiedLogger.js";
import { ensureCliStdinFlowing } from "./utils/cliStdin.js";

function cleanupBackgroundTasks() {
  try {
    import("./core/mcp/McpManager.js").then((m) => m.closeMcpServers()).catch(() => {});
  } catch {}

  const workspacePath = process.cwd();
  for (const [id, task] of backgroundTasks.entries()) {
    if (isTaskInWorkspace(task.cwd, workspacePath)) {
      try {
        killProcessTree(task.process.pid);
      } catch {
        // Ignore errors during exit cleanup
      }
    }
  }
}

function hideCursor() {
  if (process.stdin.isTTY) {
    process.stdout.write("\x1b[?25l");
  }
}

// Disable all mouse tracking modes, restore raw mode, and restore cursor.
// Must be synchronous — called from signal handlers, uncaughtException, and exit.
function restoreTerminal() {
  try {
    if (process.stdout.isTTY) {
      // Disable SGR mouse + button-event tracking + any-event tracking
      process.stdout.write(
        "\x1b[?1006l" + // SGR mouse off
        "\x1b[?1003l" + // any-event off
        "\x1b[?1002l" + // button-event off
        "\x1b[?1000l" + // normal mouse off
        "\x1b[?25h"    // show cursor
      );
    }
  } catch {
    // Ignore if stdout already closed
  }
  try {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      process.stdin.setRawMode(false);
    }
    process.stdin.pause();
  } catch {
    // Ignore if stdin already closed or not supported
  }
}

function abortAllAgents() {
  // Cancelling releases each worker's board claim synchronously, marks it
  // `terminated`, and removes it from the instance map — the same path Esc uses,
  // so the two interrupt keys can never disagree about the shared board.
  cancelAllSubagents("SIGINT");
  // Abort master agent
  if (masterAgentRef && masterAgentRef.isAgentRunning && masterAgentRef.isAgentRunning()) {
    try { masterAgentRef.abort("SIGINT"); } catch {}
    try { masterAgentRef.saveHistorySync(); } catch {}
  }
}

let sigintCount = 0;
// Set by signal/fatal handlers before process.exit() so the exit handler can
// record *why* this process ended (previously every exit was silent).
let exitReason: string | undefined;

// Interactive-session state mirrored from the App callbacks so the resume
// hint can be printed from the synchronous `exit` handler for *every* exit
// path (normal Ink exit, Ctrl+C, SIGHUP/SIGTERM, fatal errors, unknown
// event-loop drain) — previously only the normal waitUntilExit path printed
// it, so a self-exit left the terminal blank with no way to resume.
let hasCurrentHistory = false;
let currentSessionPath = "";
let resumeHintPrinted = false;

function buildResumeHint(): string | null {
  if (!hasCurrentHistory) return null;
  let resumeMsg = "\n💡 You can resume this session later by running /resume inside superagent, or by starting with: `superagent --resume` or `superagent -r`";
  if (currentSessionPath) {
    const sessionId = path.basename(currentSessionPath, ".json");
    const parts = sessionId.split("_");
    const timestamp = parts[parts.length - 1];
    if (timestamp && /^\d+$/.test(timestamp)) {
      resumeMsg += `\n   Specifically for this session: \`superagent -r ${timestamp}\``;
    } else {
      resumeMsg += `\n   Specifically for this session: \`superagent -r ${sessionId}\``;
    }
  }
  return resumeMsg + "\n";
}

function printResumeHintOnce(): void {
  if (resumeHintPrinted) return;
  resumeHintPrinted = true;
  const msg = buildResumeHint();
  if (!msg) return;
  try {
    process.stdout.write(msg + "\n");
  } catch {
    // Stdout may already be closed (e.g. terminal window gone on SIGHUP).
  }
}

export async function runCli() {
  logCli("Superagent CLI runCli starting", {
    pid: process.pid,
    ppid: process.ppid,
    nodeVersion: process.version,
    platform: process.platform,
    argv: process.argv,
    cwd: process.cwd(),
    isTTY: process.stdin.isTTY
  });
  // Check for -w / --workspace flag
  const workspaceIndex = process.argv.findIndex(arg => arg === "--workspace" || arg === "-w");
  let workspaceVal: string | undefined = undefined;
  if (workspaceIndex !== -1 && workspaceIndex + 1 < process.argv.length) {
    const nextArg = process.argv[workspaceIndex + 1];
    if (!nextArg.startsWith("-")) {
      workspaceVal = nextArg;
    }
  }

  if (workspaceVal) {
    const resolvedPath = path.resolve(workspaceVal);
    try {
      // 1 syscall instead of 2 (existsSync + statSync). The
      // `tryStatSync` helper returns null instead of throwing when
      // the path is missing, so we don't need the existsSync guard.
      if (tryStatSync(resolvedPath)?.isDirectory()) {
        process.chdir(resolvedPath);
      } else {
        console.error(`Workspace directory does not exist or is not a directory: ${resolvedPath}`);
        process.exit(1);
      }
    } catch (err: any) {
      console.error(`Failed to change directory to ${resolvedPath}: ${err.message}`);
      process.exit(1);
    }
  }

  // M3 Crash-safe Process Supervisor startup reconciliation (once-per-owner, P0-1)
  try {
    const { bootstrapProcessSupervisorOnStartup } = await import("./core/process/processSupervisor.js");
    await bootstrapProcessSupervisorOnStartup({ workspaceRoot: process.cwd() });
  } catch {}

  // Purge empty draft sessions in background on startup
  try {
    const { purgeEmptySessions } = await import("./core/config.js");
    purgeEmptySessions(24);
  } catch {}

  // Shared Senopati lifecycle: auto-start one owner-safe watchdog when
  // guarded shared_only routing is configured. Never restart CLI/tunnels.
  try {
    const {scheduleSenopatiLifecycle}=await import("./core/senopatiLifecycle.js");
    scheduleSenopatiLifecycle();
  }catch{}

  // CLI agent tools also run when REST port 7888 is already occupied.
  // Bind the fixed loopback Delegate listener in this agent process.
  void import("./core/delegate/lifecycle.js")
    .then(({ startDelegateBridgeForAgentHost }) => startDelegateBridgeForAgentHost())
    .catch((error) => console.warn("[Delegate] CLI bridge bootstrap failed:", error));

  // Start extension server silently in the background. When another SuperAgent
  // process already owns the REST port, importing the server graph only to have
  // runServer() return null costs ~42 MB RSS for nothing, so probe first.
  try {
    if (!(await isPortInUse(7888))) {
      const { startNativeCoreServer } = await import("./core/runtime/nativeCoreSpawn.js");
      void startNativeCoreServer(7888, "tline", { silent: true, detached: true }).catch(() => {});
    }
  } catch {}

  // Register live process in global journal for MCP discovery
  try {
    const { registerCurrentProcess } = await import("./core/mcp/processJournal.js");
    registerCurrentProcess("single");
  } catch {}

  // Start the companion tray once for an active interactive CLI. The native
  // single-instance guard prevents duplication with the HTTP server.
  void import("./core/runtime/trayAutoLauncher.js")
    .then(({ autoLaunchSuperAgentTray }) => autoLaunchSuperAgentTray())
    .catch(() => {});

  // Check for --workspace-ssh flag
  const sshFlagIdx = process.argv.findIndex((arg) => arg === "--workspace-ssh" || arg === "-ws");
  if (sshFlagIdx !== -1 && process.argv[sshFlagIdx + 1]) {
    const sshTarget = process.argv[sshFlagIdx + 1];
    const { workspaceMode } = await import("./core/ssh/workspaceMode.js");
    const { sshProxy } = await import("./core/ssh/sshProxy.js");
    const parsed = workspaceMode.parseSshTarget(sshTarget);
    if (parsed) {
      workspaceMode.setSshMode(parsed);
      // Native SSH (slice 176): when the native attach client will
      // handle this launch, the native Core owns the SSH proxy
      // (key/agent auth; SUPERAGENT_SSH_PASSWORD for password auth).
      // The TS connect + password prompt remain for the Ink fallback.
      const { resolveNativeAttachBinary } = await import("./core/runtime/nativeCoreSpawn.js");
      const willDelegateNative =
        process.env.SUPERAGENT_TUI_NATIVE !== "0" && !!resolveNativeAttachBinary();
      if (!willDelegateNative) {
        const sshRef = (await import("./core/tools/state.js")).masterAgentRef;
        // CRITICAL: set workingDirectory to the remote cwd path, NOT the raw SSH URL.
        // The raw SSH URL leaks into file path resolution and triggers workspace boundary
        // errors when pathHelpers tries to enforce local-workspace rules on the URL.
        if (sshRef?.current) sshRef.current.workingDirectory = parsed.remoteCwd;
        sshProxy.setPasswordHandler(async () => {
          const readline = await import("readline");
          const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
          });
          return new Promise<string>((resolve) => {
            rl.question(`Enter SSH password for ${parsed.username}@${parsed.host}: `, (answer) => {
              rl.close();
              resolve(answer.trim());
            });
          });
        });
        try {
          console.log(`Connecting to SSH proxy workspace ${parsed.username}@${parsed.host}:${parsed.port}...`);
          await sshProxy.connect(parsed);
          console.log(`Connected to SSH remote workspace: ${parsed.remoteCwd}`);
        } catch (err: any) {
          console.error(`Failed to connect to SSH target ${sshTarget}: ${err.message}`);
          process.exit(1);
        }
      }
    } else {
      console.error(`Invalid --workspace-ssh format. Use: user@host[:port]:/remote/path or ssh://user@host[:port]/path?key=key.pem`);
      process.exit(1);
    }
  }


  process.on("exit", () => {
    // Synchronous write: the async logCli queue can lose its last lines on
    // abrupt exit — exactly the "window closed by itself" case this records.
    logCliSync("Superagent CLI exiting", {
      pid: process.pid,
      code: process.exitCode ?? 0,
      reason: exitReason ?? "unknown (natural event-loop drain or process.exit without a recorded reason)",
      uptimeSec: Math.round(process.uptime()),
      argv: process.argv.slice(2),
    });
    if (masterAgentRef) {
      try { masterAgentRef.saveHistorySync(); } catch {}
    }
    // Every exit path funnels through here, so self-exits (SIGHUP, SIGTERM,
    // fatal errors, unknown drain) show the same resume hint as Ctrl+C /
    // normal Ink exit. No-op when there is no history yet (non-TTY, startup).
    printResumeHintOnce();
    cleanupBackgroundTasks();
    restoreTerminal();
    try {
      closeHistoryDb();
    } catch {}
  });
  process.on("SIGINT", () => {
    if (process.stdin.isTTY) {
      // First Ctrl+C: abort all running agents & kill background procs.
      // Second Ctrl+C within 2 seconds: force exit.
      sigintCount++;
      if (sigintCount === 1) {
        abortAllAgents();
        cleanupBackgroundTasks();
        // Reset counter after 2 seconds so a later Ctrl+C is treated as first
        setTimeout(() => { sigintCount = 0; }, 2000);
      } else {
        exitReason = "SIGINT (second Ctrl+C within 2s)";
        restoreTerminal();
        cleanupBackgroundTasks();
        process.exit(130);
      }
      return;
    }
    exitReason = "SIGINT (non-TTY stdin)";
    restoreTerminal();
    cleanupBackgroundTasks();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    exitReason = "SIGTERM";
    restoreTerminal();
    abortAllAgents();
    cleanupBackgroundTasks();
    process.exit(143);
  });
  process.on("SIGHUP", () => {
    exitReason = "SIGHUP (terminal closed)";
    restoreTerminal();
    cleanupBackgroundTasks();
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    exitReason = "uncaughtException";
    logCliSync("FATAL ERROR uncaughtException", { error: String(err), stack: err?.stack });
    restoreTerminal();
    cleanupBackgroundTasks();
    try {
      closeHistoryDb();
    } catch {}
    console.error("\n[FATAL ERROR uncaughtException]:", err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    exitReason = "unhandledRejection";
    logCliSync("FATAL ERROR unhandledRejection", { reason: String(reason) });
    restoreTerminal();
    cleanupBackgroundTasks();
    try {
      closeHistoryDb();
    } catch {}
    console.error("\n[FATAL ERROR unhandledRejection]:", reason);
    process.exit(1);
  });

  // Switch provider before loading config if --provider is passed
  const providerFlagIdx = process.argv.findIndex(arg => arg === "--provider");
  if (providerFlagIdx !== -1 && providerFlagIdx + 1 < process.argv.length) {
    const nextArg = process.argv[providerFlagIdx + 1];
    if (!nextArg.startsWith("-")) {
      const { switchActiveProvider } = await import("./core/config/providers.js");
      try {
        switchActiveProvider(nextArg, { persist: false });
      } catch (err: any) {
        console.error(`Warning: Failed to switch to provider "${nextArg}": ${err.message}`);
      }
    }
  }

  const config = getConfig();
  const apiKey = config.apiKey;
  const hasCustomEndpoint = !!config.baseUrl;

  if (!apiKey && !hasCustomEndpoint && !process.stdin.isTTY) {
    console.error(
      "Error: No API key configured. Run superagent and use /login add to configure a provider."
    );
    process.exit(1);
  }



  if (!process.stdin.isTTY) {
    // Auto-setup ripgrep and Android CLI asynchronously on startup
    const { ensureRgInstalled, ensureAndroidCliInstalled, ensureUvInstalled, ensurePythonInstalled } = await import("./core/androidSetup.js");
    ensureRgInstalled().catch(() => {});
    ensureAndroidCliInstalled().catch(() => {});
    ensureUvInstalled().catch(() => {});
    ensurePythonInstalled().catch(() => {});

    // Auto-setup RMemory Gateway if enabled
    const { runRmemorySetup } = await import("./core/rmemorySetup.js");
    runRmemorySetup().catch(() => {});

    // Initialize MCP Servers in background
    const { initMcpServers } = await import("./core/mcp/McpManager.js");
    initMcpServers().catch((err) => {
      console.error("[MCP] Error initializing servers during startup:", err);
    });
  }

  const { Agent } = await import("./core/agent.js");
  const { bootstrapSubagentTypes } = await import("./core/tools/defaultSubagentTypes.js");

  // Audit fix H2+H8: load subagent system prompts (which are defined
  // in `./core/prompts.js`) and register the default subagent types
  // BEFORE any subagent is spawned. The roles module stays separate from
  // the tool catalog so startup does not build it when no plugin needs it.
  await bootstrapSubagentTypes();

  // Plugin tools keep their startup registration when a plugin root exists;
  // otherwise the catalog loads on the first agent turn inside getActiveTools().
  const { bootstrapDynamicHooks } = await import("./core/tools/dynamicHookBootstrap.js");
  await bootstrapDynamicHooks();

  const resumeIndex = process.argv.findIndex(arg => arg === "--resume" || arg === "-r");
  let resumeVal: string | undefined = undefined;
  if (resumeIndex !== -1 && resumeIndex + 1 < process.argv.length) {
    const nextArg = process.argv[resumeIndex + 1];
    if (!nextArg.startsWith("-")) {
      resumeVal = nextArg;
    }
  }
  const autoResume = resumeVal !== undefined ? resumeVal : (resumeIndex !== -1 ? true : false);
  const allowWorkspaceMove = process.argv.includes("--allow-workspace-move");

  // Workspace value for prompt filtering
  const workspaceIndexForPrompt = process.argv.findIndex(arg => arg === "--workspace" || arg === "-w");
  let workspaceValForPrompt: string | undefined = undefined;
  if (workspaceIndexForPrompt !== -1 && workspaceIndexForPrompt + 1 < process.argv.length) {
    const nextArg = process.argv[workspaceIndexForPrompt + 1];
    if (!nextArg.startsWith("-")) {
      workspaceValForPrompt = nextArg;
    }
  }

  // SSH Workspace value for prompt filtering
  let sshVal: string | undefined = undefined;
  if (sshFlagIdx !== -1 && process.argv[sshFlagIdx + 1]) {
    const nextArg = process.argv[sshFlagIdx + 1];
    if (!nextArg.startsWith("-")) {
      sshVal = nextArg;
    }
  }

  // Preset value for prompt filtering
  const presetIndex = process.argv.findIndex(arg => arg === "--preset" || arg === "-p");
  let presetVal: string | undefined = undefined;
  if (presetIndex !== -1 && presetIndex + 1 < process.argv.length) {
    const nextArg = process.argv[presetIndex + 1];
    if (!nextArg.startsWith("-")) {
      presetVal = nextArg;
    }
  }

  // Model override value for prompt filtering
  const modelIndex = process.argv.findIndex(arg => arg === "--model");
  let modelVal: string | undefined = undefined;
  if (modelIndex !== -1 && modelIndex + 1 < process.argv.length) {
    const nextArg = process.argv[modelIndex + 1];
    if (!nextArg.startsWith("-")) {
      modelVal = nextArg;
    }
  }

  // Provider override value for prompt filtering
  const providerIndex = process.argv.findIndex(arg => arg === "--provider");
  let providerVal: string | undefined = undefined;
  if (providerIndex !== -1 && providerIndex + 1 < process.argv.length) {
    const nextArg = process.argv[providerIndex + 1];
    if (!nextArg.startsWith("-")) {
      providerVal = nextArg;
    }
  }

  const flags = [
    "--resume", "-r", "--help", "-h", "--workspace", "-w",
    "--workspace-ssh", "-ws", "--preset", "-p", "--model", "--provider",
    "--quick", "-q", "--skip-startup-check", "setup", "--setup",
    "--yolo", "-y", "--yolo-full", "--full-yolo", "--allow-workspace-move"
  ];
  const positionalArgs = process.argv.slice(2).filter((arg, idx) => {
    if (flags.includes(arg)) return false;
    if (resumeVal && arg === resumeVal) {
      const prevArg = process.argv[2 + idx - 1];
      if (prevArg === "--resume" || prevArg === "-r") {
        return false;
      }
    }
    if (workspaceValForPrompt && arg === workspaceValForPrompt) {
      const prevArg = process.argv[2 + idx - 1];
      if (prevArg === "--workspace" || prevArg === "-w") {
        return false;
      }
    }
    if (sshVal && arg === sshVal) {
      const prevArg = process.argv[2 + idx - 1];
      if (prevArg === "--workspace-ssh" || prevArg === "-ws") {
        return false;
      }
    }
    if (presetVal && arg === presetVal) {
      const prevArg = process.argv[2 + idx - 1];
      if (prevArg === "--preset" || prevArg === "-p") {
        return false;
      }
    }
    if (modelVal && arg === modelVal) {
      const prevArg = process.argv[2 + idx - 1];
      if (prevArg === "--model") {
        return false;
      }
    }
    if (providerVal && arg === providerVal) {
      const prevArg = process.argv[2 + idx - 1];
      if (prevArg === "--provider") {
        return false;
      }
    }
    return true;
  });
  const initialPrompt = positionalArgs.join(" ");

  if (presetVal) {
    const { applyModelPreset } = await import("./core/config/presets.js");
    try {
      applyModelPreset(presetVal, "single", false);
    } catch (err: any) {
      console.error(`Warning: Failed to activate preset "${presetVal}": ${err.message}`);
    }
  }

  if (providerVal && !modelVal) {
    const { setTierModel, getTierModel } = await import("./core/config/providers.js");
    try {
      const curModel = getTierModel("single", "superagent");
      setTierModel("single", "superagent", curModel, providerVal, undefined, { persist: false });
    } catch (err: any) {
      console.error(`Warning: Failed to set provider "${providerVal}": ${err.message}`);
    }
  }

  if (modelVal) {
    const { setTierModel } = await import("./core/config/providers.js");
    try {
      setTierModel("single", "superagent", modelVal, providerVal, undefined, { persist: false });
    } catch (err: any) {
      console.error(`Warning: Failed to set model "${modelVal}": ${err.message}`);
    }
  }

  if (process.argv.includes("--yolo-full") || process.argv.includes("--full-yolo")) {
    const { setFullYoloMode } = await import("./core/permissions.js");
    setFullYoloMode(true);
  } else if (process.argv.includes("--yolo") || process.argv.includes("-y")) {
    const { setYoloMode } = await import("./core/permissions.js");
    setYoloMode(true);
  }

  if (process.stdin.isTTY) {
    // Confirm directory trust before starting the application
    const currentDir = path.resolve(process.cwd());
    const confirmTrust = async (dir: string): Promise<boolean> => {
      const React = (await import("react")).default;
      const { render } = await import("ink");
      const { TrustPrompt } = await import("./components/trust-prompt.js");
      return new Promise<boolean>((resolve) => {
        const { unmount } = render(
          React.createElement(TrustPrompt, {
            directoryPath: dir,
            onAccept: () => {
              unmount();
              resolve(true);
            },
            onReject: () => {
              unmount();
              resolve(false);
            }
          })
        );
      });
    };

    const isTrusted = isDirectoryTrusted(currentDir);
    if (isTrusted) {
      // Already trusted, skip prompt and ensure configured in Git asynchronously
      ensureDirectoryTrusted(currentDir).catch(() => {});
    } else {
      const trusted = await confirmTrust(currentDir);
      if (!trusted) {
        console.log("\n❌ Project folder not trusted. Exiting superagent.\n");
        process.exit(1);
      }
      addTrustedDirectory(currentDir);
      await ensureDirectoryTrusted(currentDir);
    }

    // Native thin-client TUI (slice 153): interactive sessions delegate
    // to the Rune+Rust attach client when it resolves. The native Core
    // auto-start above (detached, port 7888) already ran, so attach
    // finds a live Core. Opt out with SUPERAGENT_TUI_NATIVE=0; Ink
    // remains the fallback for setup wizard and initial-prompt.
    // SSH workspaces delegate too (slice 176): attach forwards the
    // canonical ssh:// workspace and the native Core owns the proxy.
    if (
      process.env.SUPERAGENT_TUI_NATIVE !== "0" &&
      !process.argv.includes("setup") &&
      !process.argv.includes("--setup")
    ) {
      const { resolveNativeAttachBinary, runNativeAttachForeground } =
        await import("./core/runtime/nativeCoreSpawn.js");
      if (resolveNativeAttachBinary()) {
        const attachTarget = process.env.SUPERAGENT_ATTACH_TARGET?.trim();
        const attachArgs = attachTarget ? ["--attach", attachTarget] : ["--attach"];
        if (initialPrompt.trim()) attachArgs.push("--prompt", initialPrompt);
        if (sshVal) {
          const { workspaceMode: sshModeForAttach } = await import("./core/ssh/workspaceMode.js");
          const parsedSsh = sshModeForAttach.parseSshTarget(sshVal);
          if (parsedSsh) {
            let sshUrl = `ssh://${parsedSsh.username}@${parsedSsh.host}:${parsedSsh.port}${parsedSsh.remoteCwd}`;
            const sshQuery = new URLSearchParams();
            if (parsedSsh.privateKeyPath) sshQuery.set("key", parsedSsh.privateKeyPath);
            if (parsedSsh.readyTimeout) sshQuery.set("timeout", String(parsedSsh.readyTimeout));
            if (parsedSsh.compression) sshQuery.set("compress", "yes");
            if (parsedSsh.agentForward) sshQuery.set("agentForward", "yes");
            if (parsedSsh.proxyJump) sshQuery.set("proxyJump", parsedSsh.proxyJump);
            if (parsedSsh.bandwidthLimit !== undefined) sshQuery.set("bwlimit", String(parsedSsh.bandwidthLimit));
            if (parsedSsh.additionalAllowedPaths?.length) sshQuery.set("allow", parsedSsh.additionalAllowedPaths.join(","));
            const sshQs = sshQuery.toString();
            attachArgs.push("--workspace", sshQs ? `${sshUrl}?${sshQs}` : sshUrl);
          }
        }
        if (typeof autoResume === "string") attachArgs.push("--session", autoResume);
        else if (autoResume === true) attachArgs.push("--continue");
        try {
          process.exit(await runNativeAttachForeground(attachArgs));
        } catch {
          // Native attach unavailable at spawn time: fall through to Ink.
        }
      }
    }

    // Native media dependencies are optional and checked before the regular
    // startup wizard. System installation requires explicit operator consent.
    // Quick/headless/MCP/server modes never perform package-manager mutations.
    const interactiveStartup =
      !process.argv.includes("--quick") && !process.argv.includes("-q") &&
      !process.argv.includes("--skip-startup-check") &&
      process.env.SUPERAGENT_QUICK !== "1";
    if (interactiveStartup && process.stdout.isTTY) {
      try {
        const { promptNativeDependencyInstall } =
          await import("./core/runtime/nativeDependencies.js");
        await promptNativeDependencyInstall();
      } catch (error) {
        console.warn("[Dependencies] Native media setup unavailable: "+String(error));
      }
    }

    // Run startup checks with progress bar UI
    const runStartupChecks = async (): Promise<void> => {
      logCli("Launching StartupChecker UI");
      const React = (await import("react")).default;
      const { render } = await import("ink");
      const { StartupChecker } = await import("./components/startup-checker.js");
      return new Promise<void>((resolve) => {
        const { unmount } = render(
          React.createElement(StartupChecker, {
            onComplete: () => {
              logCli("StartupChecker completed, unmounting component");
              unmount();
              setTimeout(resolve, 50);
            }
          })
        );
      });
    };

    const isQuickMode =
      process.argv.includes("--quick") ||
      process.argv.includes("-q") ||
      process.argv.includes("--skip-startup-check") ||
      Boolean(initialPrompt && initialPrompt.trim()) ||
      process.env.SUPERAGENT_QUICK === "1";

    if (isQuickMode) {
      import("./core/mcp/McpManager.js")
        .then(({ initMcpServers }) => initMcpServers())
        .catch(() => {});
    } else {
      await runStartupChecks();
    }

    let startWithWizard = false;
    const isSetupArg = process.argv.includes("setup") || process.argv.includes("--setup");
    // Native setup wizard (slice 171): when the binary resolves, run it
    // in the foreground and continue into the terminal without Ink wizard.
    const tryRunNativeWizard = async (): Promise<boolean> => {
      try {
        const { resolveNativeWizardBinary } = await import("./core/runtime/nativeCoreSpawn.js");
        const wizardBin = resolveNativeWizardBinary();
        if (!wizardBin) return false;
        const { spawn: spawnWizard } = await import("node:child_process");
        const child = spawnWizard(wizardBin, [], { stdio: "inherit", windowsHide: true });
        const code = await new Promise<number>((resolve) => {
          child.once("error", () => resolve(1));
          child.once("exit", (c) => resolve(typeof c === "number" ? c : 1));
        });
        return code === 0;
      } catch {
        return false;
      }
    };
    if (isSetupArg) {
      startWithWizard = !(await tryRunNativeWizard());
    } else {
      const { shouldShowStartupPrompt } = await import("./core/config/providers.js");
      const { updateSettings } = await import("./core/config/jsonConfig.js");
      if (
        shouldShowStartupPrompt({
          isQuickMode,
          isTTY: process.stdin.isTTY,
          autoResume: Boolean(autoResume),
          isSetupArg: false,
        })
      ) {
        const React = (await import("react")).default;
        const { render } = await import("ink");
        const { StartupPrompt } = await import("./components/startup-prompt.js");
        const choice = await new Promise<"wizard" | "terminal">((resolve) => {
          const { unmount } = render(
            React.createElement(StartupPrompt, {
              onSelect: (c) => {
                unmount();
                resolve(c);
              },
            })
          );
        });
        if (choice === "wizard") {
          startWithWizard = !(await tryRunNativeWizard());
        }
        updateSettings({ skipStartupPrompt: true });
      }
    }

    console.clear();
    hideCursor();

    // Resume the TTY before rendering: the startup checker unmounts and any
    // readline prompt can leave stdin paused, which makes Ink deaf to keys.
    ensureCliStdinFlowing(process.stdin);

    {
      const React = (await import("react")).default;
      const { render } = await import("ink");
      const { App } = await import("./app.js");
      const { waitUntilExit } = render(
        React.createElement(App, {
          autoResume,
          initialPrompt,
          startWithWizard,
          onHistoryChange: (exists) => {
            hasCurrentHistory = exists;
          },
          onSessionPath: (filePath) => {
            currentSessionPath = filePath;
          },
        })
      );
      waitUntilExit().then(() => {
        printResumeHintOnce();
        exitReason = "Ink app exited normally (waitUntilExit)";
        process.exit(0);
      });
    }
  } else {
    const currentDir = path.resolve(process.cwd());
    if (!isDirectoryTrusted(currentDir)) {
      addTrustedDirectory(currentDir);
    }
    ensureDirectoryTrusted(currentDir).catch(() => {});

    const readline = (await import("readline")).default;
    let inReasoning = false;

    const onEvent = (event: any) => {
      switch (event.type) {
        case "text":
          if (inReasoning) {
            process.stdout.write("\n[/Reasoning]\n");
            inReasoning = false;
          }
          process.stdout.write(event.content);
          break;
        case "reasoning":
          if (!inReasoning) {
            process.stdout.write("\n [Reasoning]\n   ");
            inReasoning = true;
          }
          process.stdout.write(event.content.replace(/\n/g, "\n   "));
          break;
        case "tool_start":
          if (inReasoning) {
            process.stdout.write("\n[/Reasoning]\n");
            inReasoning = false;
          }
          console.log(`\n⚡ ${event.description}`);
          break;
        case "tool_end": {
          const r = event.toolResult;
          if (r.isError) {
            console.log(`✗ Failed - ${event.description}\nDetail: ${r.result}`);
          } else {
            console.log(`✓ Completed - ${event.description}\nOutput: ${r.result.slice(0, 200)}${r.result.length > 200 ? "..." : ""}`);
          }
          break;
        }
        case "error":
          if (inReasoning) {
            process.stdout.write("\n[/Reasoning]\n");
            inReasoning = false;
          }
          console.error(`\nError: ${event.message}`);
          break;
        case "done":
          if (inReasoning) {
            process.stdout.write("\n[/Reasoning]\n");
            inReasoning = false;
          }
          if (!initialPrompt) {
            process.stdout.write("\n❯ ");
          }
          break;
        case "token_usage":
          // Quietly ignore or log in non-TTY mode
          break;
        case "advisor_warning":
          process.stdout.write(`\n${event.action === "pause_execution" ? "❌" : "⚠️"} [Advisor - Health Score: ${event.healthScore}%] ${event.action === "pause_execution" ? "Critical" : "Warning"}: ${event.message}\n`);
          break;
        case "model_download":
          if (event.status === "downloading") {
            process.stdout.write(`\n[INFO] Downloading local ${event.modelName} model to cache...\n`);
          } else if (event.status === "progress" && typeof event.progress === "number") {
            process.stdout.write(`\r[INFO] Downloading ${event.modelName} model: ${event.progress.toFixed(1)}%`);
          } else if (event.status === "loaded") {
            process.stdout.write(`\n[INFO] ${event.modelName} model loaded successfully.\n`);
          }
          break;
      }
    };

    const onPermission = async (toolCall: any, description: string) => {
      // In non-interactive mode: auto-approve workspace tool operations.
      // Block dangerous shell commands and file writes strictly OUTSIDE the workspace.
      const { isDangerousCommand, isToolCallOutOfBounds, isYoloMode, isFullYoloMode, isToolCallWithinYoloScope } = await import("./core/permissions.js");

      if (isFullYoloMode()) {
        return true;
      }

      if (isYoloMode() && isToolCallWithinYoloScope(toolCall, process.cwd()) && !description.includes("model-config.json")) {
        return true;
      }

      if (toolCall.name === "exec_command" || toolCall.name === "bash" || toolCall.name === "shell") {
        const cmd = (toolCall.args as any)?.command || "";
        if (isDangerousCommand(cmd)) {
          console.error(`\n🚫 Blocked dangerous command in non-TTY mode: ${cmd}`);
          return false;
        }
      }

      const FILE_WRITE_TOOLS = [
        "write", "write_to_file", "edit",
        "replace_file_content", "multi_replace_file_content", "apply_patch",
      ];
      if (FILE_WRITE_TOOLS.includes(toolCall.name)) {
        if (isToolCallOutOfBounds(toolCall, process.cwd())) {
          console.error(
            `\n🚫 Blocked out-of-bounds FILE WRITE in non-TTY mode: ${description}\n` +
            `   Tool "${toolCall.name}" attempted to write outside the workspace. Denied.`
          );
          return false;
        }
      }

      return true;
    };

    const onQuestion = async (question: any, options?: string[]) => {
      console.log(`\n❓ Question in non-TTY: ${typeof question === "string" ? question : JSON.stringify(question)}`);
      if (Array.isArray(question)) {
        return question.map(q => q.options?.[0] ?? "");
      }
      const firstOpt = options?.[0] ?? "";
      console.log(`Auto-selecting first option: "${firstOpt}"`);
      return firstOpt;
    };

    // Native pipe/one-shot mode (slice 156): when the native Core binary
    // resolves, drive turns over HTTP+SSE against the auto-started Core
    // (preamble above) instead of the in-process TS Agent, reusing the
    // TS permission/question policies defined above. Any failure before
    // the first turn returns null and falls through to the TS Agent.
    const runNativePipeMode = async (): Promise<number | null> => {
      try {
        const port = Number(process.env.SUPERAGENT_CORE_PORT || 7888) || 7888;
        const configRoot = process.env.SUPERAGENT_CONFIG_DIR?.trim()
          ? path.resolve(process.env.SUPERAGENT_CONFIG_DIR.trim())
          : path.join(process.env.USERPROFILE || process.env.HOME || "", ".superagent-r");
        const readToken = (): string => {
          for (const name of [`server-info-${port}.json`, "server-info.json"]) {
            try {
              const raw = JSON.parse(fs.readFileSync(path.join(configRoot, name), "utf8"));
              if (raw?.authToken) return String(raw.authToken);
            } catch {}
          }
          return "";
        };
        const base = `http://127.0.0.1:${port}`;
        let up = false;
        for (let i = 0; i < 120 && !up; i++) {
          try { const r = await fetch(`${base}/api/ping`); up = r.ok; } catch {}
          if (!up) await new Promise((r) => setTimeout(r, 250));
        }
        if (!up) return null;
        const token = readToken();
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-client-mode": "tline",
          "x-workspace-path": process.cwd().replace(/\\/g, "/"),
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        const postJson = async (p: string, body: any): Promise<{ status: number; body: any }> => {
          const r = await fetch(`${base}${p}`, { method: "POST", headers, body: JSON.stringify(body) });
          return { status: r.status, body: await r.json().catch(() => ({})) };
        };
        let sessionId = "";
        const events: any[] = [];
        const waiters: Array<(e: any) => void> = [];
        let streamDone = true;
        let pumpAbort: AbortController | null = null;
        const pushEvent = (e: any) => {
          const w = waiters.shift();
          if (w) w(e); else events.push(e);
        };
        const nextEvent = async (timeoutMs: number): Promise<any | null> => {
          if (events.length) return events.shift();
          if (streamDone) return null;
          return await new Promise<any | null>((resolve) => {
            const w = (e: any) => { clearTimeout(t); resolve(e); };
            const t = setTimeout(() => {
              const idx = waiters.indexOf(w);
              if (idx >= 0) waiters.splice(idx, 1);
              resolve(null);
            }, timeoutMs);
            waiters.push(w);
          });
        };
        const startPump = (sid: string) => {
          pumpAbort?.abort();
          events.length = 0;
          streamDone = false;
          const controller = new AbortController();
          pumpAbort = controller;
          void (async () => {
            try {
              const r = await fetch(`${base}/api/events?sessionId=${encodeURIComponent(sid)}`, { headers, signal: controller.signal });
              const reader = (r.body as any)?.getReader();
              if (!reader) throw new Error("no SSE reader");
              const dec = new TextDecoder();
              let buf = "";
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += dec.decode(value, { stream: true });
                let idx: number;
                while ((idx = buf.indexOf("\n\n")) >= 0) {
                  const frame = buf.slice(0, idx);
                  buf = buf.slice(idx + 2);
                  for (const line of frame.split("\n")) {
                    if (!line.startsWith("data:")) continue;
                    try { pushEvent(JSON.parse(line.slice(5).trim())); } catch {}
                  }
                }
              }
            } catch {}
            if (pumpAbort === controller) {
              streamDone = true;
              while (waiters.length) { const w = waiters.shift()!; w(null); }
            }
          })();
        };
        const initSession = async (resumeId: string): Promise<boolean> => {
          const initBody: any = { workspace: process.cwd() };
          if (resumeId) initBody.resume = resumeId;
          const init = await postJson("/api/init", initBody);
          if (init.status !== 200 || !init.body?.sessionId) return false;
          sessionId = String(init.body.sessionId);
          startPump(sessionId);
          return true;
        };
        if (!(await initSession(typeof autoResume === "string" ? autoResume : ""))) return null;
        let inReasoning = false;
        const closeReasoning = () => {
          if (inReasoning) { process.stdout.write("\n[/Reasoning]\n"); inReasoning = false; }
        };
        const renderEvent = (event: any) => {
          switch (event?.type) {
            case "text":
              closeReasoning();
              process.stdout.write(String(event.content ?? ""));
              break;
            case "reasoning":
              if (!inReasoning) { process.stdout.write("\n [Reasoning]\n   "); inReasoning = true; }
              process.stdout.write(String(event.content ?? "").replace(/\n/g, "\n   "));
              break;
            case "tool_start":
              closeReasoning();
              console.log(`\n⚡ ${event.description ?? event.toolCall?.name ?? "tool"}`);
              break;
            case "tool_end": {
              const r = event.toolResult ?? {};
              const resultText = String(r.result ?? "");
              if (r.isError) console.log(`✗ Failed - ${event.description ?? r.name ?? "tool"}\nDetail: ${resultText}`);
              else console.log(`✓ Completed - ${event.description ?? r.name ?? "tool"}\nOutput: ${resultText.slice(0, 200)}${resultText.length > 200 ? "..." : ""}`);
              break;
            }
            case "error":
              closeReasoning();
              console.error(`\nError: ${event.message ?? "Unknown error"}`);
              break;
          }
        };
        const runTurn = async (message: string): Promise<{ ok: boolean; error?: string }> => {
          const chat = await postJson("/api/chat", { message, sessionId, clientMessageId: `cli_${Date.now()}` });
          if (chat.status !== 200) return { ok: false, error: String(chat.body?.error ?? `HTTP ${chat.status}`) };
          for (;;) {
            const e = await nextEvent(500);
            if (e === null) {
              if (streamDone) return { ok: false, error: "Core stream ended before turn completion" };
              continue;
            }
            if (e.type === "chat_turn_status") {
              if (e.state === "completed") return { ok: true };
              if (e.state === "failed") return { ok: false, error: String(e.error ?? "Execution error") };
              if (e.state === "cancelled" || e.state === "interrupted") return { ok: false, error: `Turn ${e.state}` };
              continue;
            }
            if (e.type === "permission_required") {
              const ok = await onPermission(e.toolCall, String(e.description ?? ""));
              await postJson("/api/approve", { permissionId: e.permissionId, approval: ok, sessionId }).catch(() => {});
              continue;
            }
            if (e.type === "question_required") {
              const ans = await onQuestion(e.question, e.options);
              await postJson("/api/answer", { questionId: e.questionId, answer: ans, sessionId }).catch(() => {});
              continue;
            }
            if (e.type === "agent_event") renderEvent(e.event);
            else if (e.type === "error") renderEvent(e);
          }
        };
        if (initialPrompt) {
          const r = await runTurn(initialPrompt);
          if (!r.ok) {
            console.error(`\nExecution error: ${r.error}`);
            return 1;
          }
          return 0;
        }
        const rl2 = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
        process.stdout.write("❯ ");
        for await (const line of rl2) {
          const trimmed = line.trim();
          if (!trimmed) { process.stdout.write("❯ "); continue; }
          if (trimmed === "/exit" || trimmed === "/quit") break;
          if (trimmed === "/clear" || trimmed === "/new") {
            await initSession("");
            console.log("Conversation cleared.");
            process.stdout.write("❯ ");
            continue;
          }
          if (trimmed === "/help") {
            console.log("Commands:\n  /new     - Start a new session\n  /clear   - Start a new session\n  /quit    - Exit the app");
            process.stdout.write("❯ ");
            continue;
          }
          if (trimmed.startsWith("/advisor")) {
            console.log("\nAdvisor metrics are unavailable in native pipe mode.\n");
            process.stdout.write("❯ ");
            continue;
          }
          const r = await runTurn(trimmed);
          if (!r.ok) console.error(`\nExecution error: ${r.error}`);
          process.stdout.write("\n❯ ");
        }
        return 0;
      } catch {
        return null;
      }
    };
    {
      const { resolveNativeCoreBinary } = await import("./core/runtime/nativeCoreSpawn.js");
      if (resolveNativeCoreBinary()) {
        let museActive = false;
        if (initialPrompt) {
          try {
            const { isMuseRunnerActive } = await import("./core/remoteAgent/config.js");
            museActive = isMuseRunnerActive();
          } catch {}
        }
        if (!museActive) {
          const code = await runNativePipeMode().catch(() => null);
          if (code !== null) process.exit(code);
        }
      }
    }

    const agent = new Agent(
      onEvent,
      onPermission,
      onQuestion
    );
    agent.tier = "single";
    agent.visualContentSurface = "cli";
    agent.allowWorkspaceMove = allowWorkspaceMove;

    if (autoResume) {
      try {
        await agent.loadHistory(autoResume);
      } catch (err: any) {
        // One chat belongs to one workspace. Say which one instead of silently
        // starting clean, so a human does not think the transcript was lost.
        console.error(`\n⚠️  ${err?.message || String(err)}\n   Starting a new session here.\n`);
      }
    }

    // Registration into the embedded server is gone with the TS server
    // graph: sessions are owned by the native Core, and this TUI agent
    // stays local-only (remote drivers use the native attach client).

    if (initialPrompt) {
      try {
        const { isMuseRunnerActive } = await import("./core/remoteAgent/config.js");
        if (isMuseRunnerActive()) {
          const { handleMuseCliCommand } = await import("./core/remoteAgent/museCli.js");
          await handleMuseCliCommand([initialPrompt]);
          process.exit(0);
        }
      } catch {}
      try {
        await agent.sendMessage(initialPrompt);
      } catch (err: any) {
        console.error(`\nExecution error: ${err.message}`);
        process.exit(1);
      }
      try {
        await agent.saveHistory();
      } catch {}
      process.exit(0);
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false,
    });

    process.stdout.write("❯ ");

    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        process.stdout.write("❯ ");
        return;
      }

      if (trimmed === "/exit" || trimmed === "/quit") {
        rl.close();
        process.exit(0);
      }

      if (trimmed === "/clear" || trimmed === "/new") {
        agent.clearHistory();
        console.log("Conversation cleared.");
        process.stdout.write("❯ ");
        return;
      }

      if (trimmed === "/help") {
        console.log("Commands:\n  /advisor - Show Advisor metrics & event log summary (Subcommands: config, clear, export)\n  /new     - Clear conversation history\n  /clear   - Clear conversation history\n  /quit    - Exit the app");
        process.stdout.write("❯ ");
        return;
      }

      if (trimmed.startsWith("/advisor")) {
        const { getAdvisorMetrics, getAdvisorEvents, clearAdvisorEvents, exportAdvisorEvents } = await import("./core/advisorLogger.js");
        const { updateSettings, getSettings } = await import("./core/config/jsonConfig.js");
        const parts = trimmed.split(" ").filter(Boolean);
        const sub = parts[1]?.toLowerCase();

        if (sub === "clear") {
          clearAdvisorEvents();
          console.log("\nAdvisor event logs cleared successfully.\n");
          process.stdout.write("❯ ");
          return;
        }

        if (sub === "export") {
          const targetPath = parts[2];
          const exportedPath = exportAdvisorEvents(targetPath);
          if (exportedPath) {
            console.log(`\nAdvisor events exported successfully to: ${exportedPath}\n`);
          } else {
            console.log("\nFailed to export advisor events or no events recorded.\n");
          }
          process.stdout.write("❯ ");
          return;
        }

        if (sub === "config") {
          const warn = parseInt(parts[2], 10);
          const pause = parseInt(parts[3], 10);
          const err = parseInt(parts[4], 10);

          if (!isNaN(warn) && !isNaN(pause) && !isNaN(err)) {
            updateSettings({
              advisorWarningThreshold: warn,
              advisorPauseThreshold: pause,
              advisorErrorThreshold: err,
            });
            console.log(`\nUpdated Advisor Thresholds:\n  Warning Threshold: ${warn}\n  Pause Threshold  : ${pause}\n  Error Threshold  : ${err}\n`);
          } else {
            const current = getSettings();
            console.log(`\nCurrent Advisor Config:\n  Warning Threshold: ${current.advisorWarningThreshold ?? 3}\n  Pause Threshold  : ${current.advisorPauseThreshold ?? 5}\n  Error Threshold  : ${current.advisorErrorThreshold ?? 5}`);
            console.log("Usage: /advisor config <warnThreshold> <pauseThreshold> <errorThreshold>\n");
          }
          process.stdout.write("❯ ");
          return;
        }

        const metrics = getAdvisorMetrics();
        const events = getAdvisorEvents(5);
        console.log("\n--- RealtimeAdvisor Status & Metrics ---");
        console.log(`Total Events Logged: ${metrics.totalEvents}`);
        console.log(`Warnings Issued    : ${metrics.totalWarnings}`);
        console.log(`Pauses Triggered   : ${metrics.totalPauses}`);
        if (metrics.topLoopTools.length > 0) {
          console.log("\nTop Looped Tools:");
          for (const item of metrics.topLoopTools) {
            console.log(`  - ${item.tool}: ${item.count} times`);
          }
        }
        if (events.length > 0) {
          console.log("\nRecent Advisor Events:");
          for (const e of events) {
            console.log(`  [${e.timestamp}] [${e.action.toUpperCase()}] ${e.reason}`);
            console.log(`  Message: ${e.message}`);
            if (e.suggestion) {
              console.log(`  Suggestion: ${e.suggestion}`);
            }
          }
        } else {
          console.log("\nNo advisor warning/pause events recorded yet.");
        }
        console.log("Subcommands: /advisor config <warn> <pause> <err> | /advisor clear | /advisor export [path]");
        console.log("----------------------------------------\n");
        process.stdout.write("❯ ");
        return;
      }

      await agent.sendMessage(trimmed);
    });
  }
}
