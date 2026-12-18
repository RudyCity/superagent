#!/usr/bin/env bun
/**
 * Operator surface for Agent Control Grants.
 *
 * The grant is the only way an agent may use the high-impact desktop verbs
 * (double_click, right_click, drag, paste). It must be created by the human
 * operator from a local terminal; no MCP client or agent can create one.
 *
 *   bun scripts/agent-control-grant.ts list
 *   bun scripts/agent-control-grant.ts create --pid 1234 --native-id 65792 \
 *       --actions drag,paste --ttl-minutes 15
 *   bun scripts/agent-control-grant.ts create --device-id <uuid> \
 *       --fingerprint <sha256> --actions tap,swipe,text --ttl-minutes 10
 *   bun scripts/agent-control-grant.ts revoke --id <grant-id>
 *   bun scripts/agent-control-grant.ts revoke-target --pid 1234 --native-id 65792
 *   bun scripts/agent-control-grant.ts clear
 */
import {
  AgentControlError,
  ANDROID_AGENT_ACTIONS,
  NATIVE_AGENT_ACTIONS,
  authorizeAgentControl,
  createAgentControlGrant,
  listAgentControlGrants,
  revokeAgentControlGrant,
  revokeAgentControlGrantsForTarget,
  revokeAllAgentControlGrants,
} from "../src/core/desktopUi/agentControlGrant.js";
import { getRootConfigDir } from "../src/core/config/paths.js";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for --${name}`);
  return value;
}

function required(name: string): string {
  const value = flag(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function ttlMs(): number {
  const raw = flag("ttl-minutes");
  if (raw === undefined) return 15 * 60_000;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--ttl-minutes must be a positive number");
  return Math.round(minutes * 60_000);
}

function actionList(fallback: readonly string[]): string[] {
  const raw = flag("actions");
  if (raw === undefined) return [...fallback];
  return raw.split(",").map((value) => value.trim()).filter(Boolean);
}

function targetFromFlags() {
  const deviceId = flag("device-id");
  if (deviceId) {
    return {
      kind: "android" as const,
      deviceId,
      fingerprint: required("fingerprint"),
    };
  }
  const pid = Number(required("pid"));
  if (!Number.isInteger(pid) || pid < 1) throw new Error("--pid must be a positive integer");
  return { kind: "native" as const, pid, nativeId: required("native-id") };
}

const command = process.argv[2] ?? "list";
const dir = getRootConfigDir();

try {
  switch (command) {
    case "list": {
      const grants = listAgentControlGrants(dir);
      console.log(JSON.stringify({ configDir: dir, grants }, null, 2));
      break;
    }
    case "create": {
      const target = targetFromFlags();
      const grant = createAgentControlGrant(dir, {
        target,
        actions: actionList(target.kind === "native" ? NATIVE_AGENT_ACTIONS : ANDROID_AGENT_ACTIONS),
        ttlMs: ttlMs(),
        createdBy: flag("by") ?? "operator",
        projectDirectory: flag("project") ?? null,
      });
      console.log(JSON.stringify({ created: grant }, null, 2));
      break;
    }
    case "check": {
      const decision = authorizeAgentControl(dir, {
        target: targetFromFlags(),
        action: required("action"),
      });
      console.log(JSON.stringify(decision, null, 2));
      if (!decision.ok) process.exitCode = 1;
      break;
    }
    case "revoke": {
      const remaining = revokeAgentControlGrant(dir, required("id"));
      console.log(JSON.stringify({ remaining }, null, 2));
      break;
    }
    case "revoke-target": {
      const remaining = revokeAgentControlGrantsForTarget(dir, targetFromFlags());
      console.log(JSON.stringify({ remaining }, null, 2));
      break;
    }
    case "clear": {
      console.log(JSON.stringify({ remaining: revokeAllAgentControlGrants(dir) }, null, 2));
      break;
    }
    default:
      throw new Error(`Unknown command '${command}'. Use list|create|check|revoke|revoke-target|clear.`);
  }
} catch (error) {
  const code = error instanceof AgentControlError ? error.code : "AGENT_CONTROL_SCRIPT_FAILED";
  console.error(JSON.stringify({ ok: false, code, error: error instanceof Error ? error.message : String(error) }, null, 2));
  process.exitCode = 1;
}
