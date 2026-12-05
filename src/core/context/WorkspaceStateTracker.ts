/**
 * WorkspaceStateTracker — builds a concise, live WORKSPACE STATE block
 * that is injected into the dynamic context on every agent iteration.
 *
 * This prevents "context drift" (the agent forgetting what tasks are open,
 * which subagents are running, etc.) without re-reading full files every turn.
 */

import fs from "fs";
import path from "path";
import os from "os";
import { execSync } from "child_process";
import { getActiveChainId, getWorkspaceChain } from "../workspace/WorkspaceChainConfig.js";
import { getRemoteChromeClientMetadata } from "../tools/remoteChromeBridge.js";

export interface WorkspaceStateOptions {
  /** Current working directory of the project */
  cwd: string;
  /** Agent tier — only inject for the primary single agent */
  tier: "single" | "subagent";
  /** Map of active subagent instances (id → { role, typeName, status }) */
  subagentSummary?: Array<{ id: string; role: string; typeName: string; status: string }>;
}

export interface WorkspaceStateBlock {
  text: string;
  /** Rough character count — caller uses this to decide if injection is safe */
  charCount: number;
}

/**
 * Read the most recent subagent report file from ~/.superagent-r/subagents/
 * to inject into the parent agent's context when a subagent completes.
 */
export function readLatestSubagentReport(subagentId: string): Record<string, unknown> | null {
  try {
    const reportsDir = path.join(os.homedir(), ".superagent-r", "subagents");
    const reportPath = path.join(reportsDir, `${subagentId}_report.json`);
    if (!fs.existsSync(reportPath)) return null;
    const raw = fs.readFileSync(reportPath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Write a structured JSON report for a subagent so the parent can parse it reliably.
 */
export function writeSubagentReport(
  subagentId: string,
  report: {
    goal: string;
    status: "completed" | "blocked" | "error";
    actionsTaken: string[];
    keyFindings: string[];
    nextSteps?: string;
    verificationPassed?: boolean;
  }
): void {
  try {
    const reportsDir = path.join(os.homedir(), ".superagent-r", "subagents");
    fs.mkdirSync(reportsDir, { recursive: true });
    const reportPath = path.join(reportsDir, `${subagentId}_report.json`);
    fs.writeFileSync(reportPath, JSON.stringify({ ...report, writtenAt: new Date().toISOString() }, null, 2), "utf-8");
  } catch {
    // Non-critical — silently ignore
  }
}

/**
 * Try to get the current git branch name for the given directory.
 * Returns empty string if not in a git repo or git is unavailable.
 */
function getGitBranch(cwd: string): string {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true }).trim();
  } catch {
    return "";
  }
}

/**
 * Build the live WORKSPACE STATE context block for injection into dynamicContext.
 */
export function buildWorkspaceStateBlock(opts: WorkspaceStateOptions): WorkspaceStateBlock {
  // Only inject for the primary single-agent tier (not subagents)
  if (opts.tier === "subagent") return { text: "", charCount: 0 };

  const parts: string[] = [];

  // ── Workspace identity ─────────────────────────────────────────────────────
  const gitBranch = getGitBranch(opts.cwd);
  const tierLabel = opts.tier === "single" ? "Single Agent" : "Subagent";
  const branchInfo = gitBranch ? ` | git: ${gitBranch}` : "";
  parts.push(`📁 WORKSPACE: ${opts.cwd} | tier: ${tierLabel}${branchInfo}`);

  // ── Active subagents ───────────────────────────────────────────────────────
  if (opts.subagentSummary && opts.subagentSummary.length > 0) {
    const running = opts.subagentSummary.filter(s => s.status === "running" || s.status === "idle");
    const completed = opts.subagentSummary.filter(s => s.status === "completed");
    if (running.length > 0) {
      const names = running.map(s => `${s.role} (${s.id})`).join(", ");
      parts.push(`🤖 ACTIVE SUBAGENTS [${running.length}]: ${names}`);
    }
    if (completed.length > 0) {
      const names = completed.map(s => `${s.role} (${s.id})`).join(", ");
      parts.push(`✅ COMPLETED SUBAGENTS [${completed.length}]: ${names} — use manage_subagents(action:"report") to read their output`);
    }
  }

  // ── Active workspace chain info ───────────────────────────────────────────
  const activeChainId = getActiveChainId(opts.cwd);
  if (activeChainId) {
    const chain = getWorkspaceChain(activeChainId);
    if (chain) {
      const chainDesc = chain.description ? ` — ${chain.description}` : "";
      parts.push(`🔗 ACTIVE WORKSPACE CHAIN: ${chain.name} (${chain.id})${chainDesc}`);
      const primaryNode = chain.nodes.find(n => n.id === chain.primaryNodeId);
      if (primaryNode) {
        const pathOrTarget = primaryNode.type === "ssh" && primaryNode.sshConfig
          ? `${primaryNode.sshConfig.username}@${primaryNode.sshConfig.host}:${primaryNode.sshConfig.port}${primaryNode.sshConfig.remoteCwd}`
          : primaryNode.path;
        const descStr = primaryNode.description ? `, description: "${primaryNode.description}"` : "";
        parts.push(`   Primary Node: ${primaryNode.label} (role: main, type: ${primaryNode.type}, target: ${pathOrTarget}${descStr})`);
      }
      const otherNodes = chain.nodes.filter(n => n.id !== chain.primaryNodeId);
      if (otherNodes.length > 0) {
        parts.push(`   Other Nodes:`);
        for (const n of otherNodes) {
          const pathOrTarget = n.type === "ssh" && n.sshConfig
            ? `${n.sshConfig.username}@${n.sshConfig.host}:${n.sshConfig.port}${n.sshConfig.remoteCwd}`
            : n.path;
          const descStr = n.description ? `, description: "${n.description}"` : "";
          parts.push(`   • ${n.label} (role: ${n.role}, type: ${n.type}, target: ${pathOrTarget}${descStr})`);
        }
      }
    }
  }

  // ── Active Chrome Browser Tab ─────────────────────────────
  try {
    const meta = getRemoteChromeClientMetadata();
    if (meta?.activeTab?.url) {
      const tabTitle = meta.activeTab.title || "Untitled Tab";
      parts.push(`🌐 ACTIVE CHROME TAB: ${tabTitle} (${meta.activeTab.url})`);
    }
  } catch {}

  // Always at least the workspace identity line exists, so parts.length >= 1
  const text = `\n\n⚡ LIVE WORKSPACE STATE:\n${parts.join("\n")}`;
  return { text, charCount: text.length };
}