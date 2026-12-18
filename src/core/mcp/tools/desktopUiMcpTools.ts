import type { McpToolResult } from "../types.js";
import {
  DEFAULT_MAX_IMAGE_BYTES,
  DESKTOP_UI_DISCOVERY_COMMANDS,
  DESKTOP_UI_APP_COMMANDS,
  MAX_SESSION_TTL_MS,
  MIN_SESSION_TTL_MS,
  assertDesktopUiDiscoveryCommandFields,
  assertNoDesktopUiRawCoordinates,
  desktopAppManager,
  desktopUiErrorGuidance,
  desktopUiSessionManager,
  sanitizeDesktopUiLogText,
  type ActionParams,
} from "../../tools/desktopUiTools.js";
import {
  DesktopUiError,
  MAX_WINDOW_DISCOVERY_LIMIT,
  type DesktopKey,
  type DesktopModifier,
} from "../../desktopUi/index.js";
import { inspectSecurityPrompts } from "../../desktopSecurity/index.js";
import { getDesktopUiMetricsSnapshot } from "../../desktopUi/desktopUiMetrics.js";

export const DESKTOP_UI_MCP_TOOL_CLASSIFICATIONS: Record<string, "safe" | "dangerous"> = {
  superagent_desktop_ui: "dangerous",
};

export interface DesktopUiMcpContext {
  principalId: string;
  workspace: string;
}

const actionKinds = ["click", "double_click", "right_click", "type", "key", "scroll", "drag", "paste"] as const;
const commands = ["probe", "stats", ...DESKTOP_UI_DISCOVERY_COMMANDS, ...DESKTOP_UI_APP_COMMANDS, "live_inventory", "live_stop", "open", "snapshot", "wait_ready", "action", "close"] as const;

const inputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    command: {
      type: "string",
      enum: commands,
      description: "Desktop UI command to execute.",
    },
    action: {
      type: "string",
      enum: [...commands, ...actionKinds],
      description: "Alternative command or action kind. command='action' with action='click' is supported.",
    },
    subAction: {
      type: "string",
      enum: actionKinds,
      description: "Explicit action kind when command='action'.",
    },
    limit: { type: "integer", minimum: 1, maximum: MAX_WINDOW_DISCOVERY_LIMIT, description: "Bounded discovery result limit; default 50, hard cap 100." },
    query: { type: "string", minLength: 1, maxLength: 256, description: "Case-insensitive application/title query for find_window." },
    pid: { type: "integer", minimum: 1, description: "Exact process ID for open/inspect_window or optional find_window filter." },
    nativeId: { type: "string", minLength: 1, maxLength: 256, description: "Exact native window ID for open/inspect_window." },
    title: { type: "string", maxLength: 512, description: "Optional window title from find_window/list_windows. The Core canonicalizes it from fresh OS discovery; pid+nativeId are the identity, so a stale, truncated, or renamed title is corrected instead of trusted." },
    allowInput: {
      type: "boolean",
      description: "true requests input; false forces read-only. Omission auto-requests only an exact currently Trusted window, and still requires a fresh native host approval.",
    },
    enableVision: {
      type: "boolean",
      description: "Request local UI-DETR perception. Default false; trusted host upload opt-in or auth is required.",
    },
    visionEndpoint: {
      type: "string",
      maxLength: 2048,
      description: "Loopback UI-DETR endpoint. The host controls screenshot-upload authorization.",
    },
    ttlMs: {
      type: "integer",
      minimum: MIN_SESSION_TTL_MS,
      maximum: MAX_SESSION_TTL_MS,
      description: "Absolute session TTL; activity never extends it.",
    },
    timeoutMs: {
      type: "integer",
      minimum: 500,
      maximum: 10000,
      description: "wait_ready deadline in milliseconds (default 3000); polls perception until a schema is assembled or the budget expires.",
    },
    liveId: { type: "string", minLength: 1, maxLength: 210, description: "Exact Desktop Live inventory ID for releasing one owned session." },
    leaseToken: { type: "string", minLength: 32, maxLength: 128, pattern: "^[a-zA-Z0-9_-]{32,128}$", description: "Opaque owner capability issued for this exact desktop or CDP session." },
    sessionToken: {
      type: "string",
      minLength: 64,
      maxLength: 64,
      pattern: "^[a-fA-F0-9]{64}$",
      description: "Opaque token returned by open; bound to the authenticated MCP principal.",
    },
    includeScreenshotImage: {
      type: "boolean",
      description: "Include bounded target-window screenshot as a standard MCP image block plus legacy Base64 JSON. Default false.",
    },
    maxImageBytes: {
      type: "integer",
      minimum: 1,
      maximum: DEFAULT_MAX_IMAGE_BYTES,
      description: "Hard screenshot response cap.",
    },
    expectedRevision: { type: "integer", minimum: 1, description: "Exact prior perception revision." },
    expectedHash: {
      type: "string",
      pattern: "^[a-fA-F0-9]{64}$",
      description: "Exact prior target-window screenshot SHA-256.",
    },
    elementId: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "Accessibility-backed semantic element ID. Raw coordinates are forbidden.",
    },
    targetElementId: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "Second semantic element ID for a drag drop target. Raw coordinates are forbidden.",
    },
    text: { type: "string", maxLength: 32768, description: "Text for semantic type action." },
    key: {
      type: "string",
      enum: [
        "ENTER", "TAB", "ESCAPE", "BACKSPACE", "DELETE",
        "ARROW_UP", "ARROW_DOWN", "ARROW_LEFT", "ARROW_RIGHT",
        "HOME", "END", "PAGE_UP", "PAGE_DOWN", "SPACE",
      ],
    },
    modifiers: {
      type: "array",
      maxItems: 4,
      uniqueItems: true,
      items: { type: "string", enum: ["CTRL", "ALT", "SHIFT", "META"] },
    },
    deltaX: { type: "integer", minimum: -3, maximum: 3 },
    deltaY: { type: "integer", minimum: -3, maximum: 3 },
    appId: { type: "string", minLength: 1, maxLength: 512, description: "Exact installed application ID returned by list_installed_apps." },
    packageAction: { type: "string", enum: ["install", "uninstall", "reinstall", "update"] },
    packageId: { type: "string", minLength: 1, maxLength: 128 },
    source: { type: "string", minLength: 1, maxLength: 64 },
    version: { type: "string", minLength: 1, maxLength: 128 },
    approvalRequestId: { type: "string", minLength: 1, maxLength: 128 },
    operationDigest: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
    invocationId: { type: "string", minLength: 1, maxLength: 128 },
  },
} as const;

export const DESKTOP_UI_MCP_TOOL_DEFS = [
  {
    name: "superagent_desktop_ui",
    description:
      "Dangerous host-local desktop perception, exact app lifecycle, package planning/apply, and read-only security-prompt inspection. "
      + "The open command creates only a scoped window session; view-only inspection (inspect_window and open with allowInput=false) captures by exact PID/window ID even when the target window is in the background (on Windows via PrintWindow and on macOS via screencapture -l <cgWindowId>), whereas input sessions/actions (open with allowInput=true and action) require the target window to be foreground (call focus_window first if needed). "
      + "pid+nativeId identify the window; title is volatile metadata that is canonicalized from fresh OS discovery, so live apps that rename themselves (active document, conversation name, progress suffix) stay usable. App-scoped host approvals (no windowTitle scope) tolerate title drift; title-scoped approvals still require the exact approved title. "
      + "Perception tolerates bounded animation between captures while still failing closed on gross window changes, and every action is fenced to the exact semantic element and executable identity. "
      + "wait_ready polls perception with a bounded deadline so live windows can settle; failures return retryable/retryAfterMs/nextAction guidance. "
      + "stats returns only bounded in-process perception counters (latency, changeRatio, carrier fallbacks, wait_ready attempts) with no window metadata. "
      + "Lifecycle mutation requires exact host consent; package mutation requires one-shot host-operator approval bound to digest, principal, target, and invocation. "
      + "This tool is principal-bound and unavailable for SSH/chain workspaces; no raw shell, implicit elevation, or model-controlled approval is accepted.",
    inputSchema,
  },
];

function isRemoteWorkspace(workspace: string): boolean {
  return /^(?:ssh|chain):/i.test(workspace.trim());
}

function errorResult(code: string, error: string): McpToolResult {
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        success: false, isError: true, code, error,
        ...desktopUiErrorGuidance(code),
      }, null, 2),
    }],
    isError: true,
  };
}

/** Add standard MCP image content without breaking existing JSON/text consumers. */
function desktopUiScreenshotContent(result: unknown): McpToolResult["content"] {
  const content: McpToolResult["content"] = [{ type: "text", text: JSON.stringify(result, null, 2) }];
  const encoded = (result as { screenshotImage?: unknown })?.screenshotImage;
  if (typeof encoded !== "string" || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return content;

  const data = Buffer.from(encoded, "base64");
  if (data.length === 0 || data.length > DEFAULT_MAX_IMAGE_BYTES || data.toString("base64") !== encoded) return content;

  const mimeType = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? "image/png"
    : data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
      ? "image/jpeg"
      : data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP"
        ? "image/webp"
        : null;
  if (mimeType) content.push({ type: "image", data: encoded, mimeType });
  return content;
}

function resolveCommand(rawArgs: Record<string, unknown>): { command: string; rawAction: string } {
  let command = typeof rawArgs.command === "string" ? rawArgs.command.trim().toLowerCase() : "";
  const rawAction = typeof rawArgs.action === "string" ? rawArgs.action.trim().toLowerCase() : "";
  if (!command) {
    command = commands.includes(rawAction as (typeof commands)[number])
      ? rawAction
      : actionKinds.includes(rawAction as (typeof actionKinds)[number])
        ? "action"
        : "";
  }
  return { command, rawAction };
}

export async function dispatchDesktopUiMcpTool(
  name: string,
  args: unknown,
  context?: DesktopUiMcpContext,
): Promise<McpToolResult | null> {
  if (name !== "superagent_desktop_ui") return null;

  if (!context?.principalId?.trim()) {
    return errorResult("AUTH_REQUIRED", "An authenticated MCP principal is required for native desktop UI.");
  }
  if (!context.workspace || isRemoteWorkspace(context.workspace)) {
    return errorResult(
      "LOCAL_HOST_REQUIRED",
      "Native desktop UI is host-local and cannot run while an SSH or chain workspace is targeted.",
    );
  }

  const rawArgs = args && typeof args === "object" && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};

  try {
    assertNoDesktopUiRawCoordinates(rawArgs);
    const { command, rawAction } = resolveCommand(rawArgs);
    if (!command) {
      throw new DesktopUiError("INVALID_ACTION", "Missing desktop UI command.");
    }
    assertDesktopUiDiscoveryCommandFields(rawArgs, command);
    if (command === "live_inventory" || command === "live_stop") {
      const allowed = command === "live_inventory"
        ? new Set(["command", "action"]) : new Set(["command", "action", "liveId", "leaseToken"]);
      if (Object.keys(rawArgs).some(key => !allowed.has(key))) {
        throw new DesktopUiError("INVALID_ACTION", "Unexpected Desktop Live field.");
      }
    }

    let result: unknown;
    switch (command) {
      case "live_inventory": {
        const { listDesktopLiveInventory } = await import("../../desktopUi/desktopLiveInventory.js");
        result = { success: true, ...await listDesktopLiveInventory() };
        break;
      }
      case "live_stop": {
        if (typeof rawArgs.liveId !== "string" || typeof rawArgs.leaseToken !== "string") {
          throw new DesktopUiError("INVALID_ACTION", "Exact handle and owner capability required.");
        }
        const { stopDesktopLiveHandle } = await import("../../desktopUi/desktopLiveInventory.js");
        result = {
          success: true,
          ...await stopDesktopLiveHandle({
            id: rawArgs.liveId, sessionToken: rawArgs.leaseToken,
          }, "agent", context.principalId),
        };
        break;
      }
      case "probe":
        result = { success: true, capabilities: await desktopUiSessionManager.probe() };
        break;
      case "stats":
        // Read-only bounded counters only: no titles, paths, tokens or images.
        result = { success: true, stats: getDesktopUiMetricsSnapshot() };
        break;
      case "list_windows":
        result = { success: true, ...(await desktopUiSessionManager.listWindows({ limit: typeof rawArgs.limit === "number" ? rawArgs.limit : undefined })) };
        break;
      case "list_monitors":
        result = { success: true, ...(await desktopUiSessionManager.listMonitors()) };
        break;
      case "get_active_window":
        result = { success: true, window: await desktopUiSessionManager.getActiveWindow() };
        break;
      case "find_window":
        result = { success: true, ...(await desktopUiSessionManager.findWindow({ query: rawArgs.query, pid: typeof rawArgs.pid === "number" ? rawArgs.pid : undefined, limit: typeof rawArgs.limit === "number" ? rawArgs.limit : undefined })) };
        break;
      case "inspect_window":
        result = { success: true, ...(await desktopUiSessionManager.inspectWindow({ pid: Number(rawArgs.pid), nativeId: rawArgs.nativeId, ownerPrincipal: context.principalId, includeScreenshotImage: rawArgs.includeScreenshotImage === true, maxImageBytes: typeof rawArgs.maxImageBytes === "number" ? rawArgs.maxImageBytes : undefined })) };
        break;
      case "list_installed_apps":
        result = { success: true, ...(await desktopAppManager.listInstalledApps(typeof rawArgs.limit === "number" ? rawArgs.limit : 50)) };
        break;
      case "launch_app":
        result = { success: true, ...(await desktopAppManager.launchApp(rawArgs.appId)) };
        break;
      case "focus_window":
        result = { success: true, ...(await desktopAppManager.focusWindow({ pid: Number(rawArgs.pid), nativeId: String(rawArgs.nativeId ?? "") })) };
        break;
      case "close_app":
        result = { success: true, ...(await desktopAppManager.closeApp({ pid: Number(rawArgs.pid), nativeId: String(rawArgs.nativeId ?? "") })) };
        break;
      case "restart_app":
        result = { success: true, ...(await desktopAppManager.restartApp(rawArgs.appId, { pid: Number(rawArgs.pid), nativeId: String(rawArgs.nativeId ?? "") })) };
        break;
      case "plan_package_change":
        result = { success: true, ...(await desktopAppManager.planPackageChange({ principalId: context.principalId, packageAction: rawArgs.packageAction, packageId: rawArgs.packageId, source: rawArgs.source, version: rawArgs.version })) };
        break;
      case "apply_package_change":
        result = { success: true, result: await desktopAppManager.applyPackageChange({ principalId: context.principalId, approvalRequestId: rawArgs.approvalRequestId, operationDigest: rawArgs.operationDigest, invocationId: rawArgs.invocationId }) };
        break;
      case "inspect_security_prompts":
        result = { success: true, report: await inspectSecurityPrompts() };
        break;
      case "open": {
        const session = await desktopUiSessionManager.openSession({
          pid: Number(rawArgs.pid),
          nativeId: String(rawArgs.nativeId ?? ""),
          title: String(rawArgs.title ?? ""),
          ownerPrincipal: context.principalId,
          allowInput: rawArgs.allowInput === true ? true : rawArgs.allowInput === false ? false : undefined,
          enableVision: rawArgs.enableVision === true,
          visionEndpoint: typeof rawArgs.visionEndpoint === "string" ? rawArgs.visionEndpoint : undefined,
          ttlMs: typeof rawArgs.ttlMs === "number" ? rawArgs.ttlMs : undefined,
        });
        result = { success: true, session };
        break;
      }
      case "snapshot": {
        const snapshot = await desktopUiSessionManager.snapshot({
          sessionToken: String(rawArgs.sessionToken ?? ""),
          ownerPrincipal: context.principalId,
          includeScreenshotImage: rawArgs.includeScreenshotImage === true,
          maxImageBytes: typeof rawArgs.maxImageBytes === "number" ? rawArgs.maxImageBytes : undefined,
        });
        result = { success: true, ...snapshot };
        break;
      }
      case "wait_ready": {
        // Bounded retry for live windows: perception assembly may fail on a
        // frame that moved; permission and policy denials are never retried.
        const snapshot = await desktopUiSessionManager.waitForStableSnapshot({
          sessionToken: String(rawArgs.sessionToken ?? ""),
          ownerPrincipal: context.principalId,
          includeScreenshotImage: rawArgs.includeScreenshotImage === true,
          maxImageBytes: typeof rawArgs.maxImageBytes === "number" ? rawArgs.maxImageBytes : undefined,
          timeoutMs: typeof rawArgs.timeoutMs === "number" ? rawArgs.timeoutMs : undefined,
        });
        result = { success: true, ...snapshot };
        break;
      }
      case "action": {
        const subAction = (
          actionKinds.includes(rawAction as (typeof actionKinds)[number])
            ? rawAction
            : rawArgs.subAction
        ) as ActionParams["action"];
        const receipt = await desktopUiSessionManager.action({
          sessionToken: String(rawArgs.sessionToken ?? ""),
          ownerPrincipal: context.principalId,
          action: subAction,
          expectedRevision: Number(rawArgs.expectedRevision),
          expectedHash: String(rawArgs.expectedHash ?? ""),
          elementId: typeof rawArgs.elementId === "string" ? rawArgs.elementId : undefined,
          targetElementId: typeof rawArgs.targetElementId === "string" ? rawArgs.targetElementId : undefined,
          text: typeof rawArgs.text === "string" ? rawArgs.text : undefined,
          key: rawArgs.key as DesktopKey | undefined,
          modifiers: Array.isArray(rawArgs.modifiers) ? rawArgs.modifiers as DesktopModifier[] : undefined,
          deltaX: typeof rawArgs.deltaX === "number" ? rawArgs.deltaX : undefined,
          deltaY: typeof rawArgs.deltaY === "number" ? rawArgs.deltaY : undefined,
        });
        result = { success: true, receipt };
        break;
      }
      case "close":
        result = {
          success: true,
          ...desktopUiSessionManager.closeSession(String(rawArgs.sessionToken ?? ""), context.principalId),
        };
        break;
      default:
        throw new DesktopUiError(
          "INVALID_ACTION",
          `Unknown desktop UI command '${command}'.`,
        );
    }

    return {
      content: (command === "snapshot" || command === "inspect_window") && rawArgs.includeScreenshotImage === true
        ? desktopUiScreenshotContent(result)
        : [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  } catch (error: any) {
    const code = error?.code || "DESKTOP_UI_ERROR";
    const message = sanitizeDesktopUiLogText(error?.message || String(error)) || "Desktop UI error";
    return errorResult(code, message);
  }
}
