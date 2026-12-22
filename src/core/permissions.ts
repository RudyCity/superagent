import fs from "fs";
import path from "path";
import os from "os";
import type { ToolCall, ToolResult } from "./conversation.js";
import { getRootConfigDir } from "./config/paths.js";
import { agentLocalStorage } from "./agentLocalStorage.js";
import { BLANKET_KILL_PATTERNS, SYSTEM_DESTRUCTIVE_PATTERNS, isSystemDestructiveCommand } from "./destructiveCommandPatterns.js";
export { BLANKET_KILL_PATTERNS, SYSTEM_DESTRUCTIVE_PATTERNS, isSystemDestructiveCommand };
import { workspaceMode } from "./ssh/workspaceMode.js";
import { workspaceChainManager } from "./workspace/WorkspaceChainManager.js";

// ── Cached module loaders (avoid repeated dynamic import overhead) ────────
let _toolsModule: { getToolByName: (name: string) => any; canonicalizeToolName?: (name: string) => string } | null = null;
let _stateModule: { appendMasterLog: (msg: string) => void; appendToolsErrorLog: (...args: any[]) => void } | null = null;

async function getToolsModule() {
  if (!_toolsModule) _toolsModule = await import("./tools/index.js");
  return _toolsModule;
}
async function getStateModule() {
  if (!_stateModule) _stateModule = await import("./tools/state.js");
  return _stateModule;
}

export const MODIFYING_TOOLS = [
  "write",
  "write_to_file",
  "write_file",
  "edit",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "pdf_edit",
  "pdf_split",
  "pdf_render",
  "pdf_redact_raster",
  "pdf_edit_vector_exact",
  "pdf_sign",
  "pdf_ocr_searchable",
];

const DANGEROUS_PATTERNS = [
  /rm\s+-rf\s+[\/~]/i,
  /rmdir\s+[\/~]/i,
  /mkfs/i,
  /dd\s+if=/i,
  /:{ *:.+}/,
  /chmod\s+-R\s+777/i,
  /(curl|wget).*\|\s*(ba)?sh/i,
  /eval\(/i,
  /base64\s+-(d|-decode).*\|\s*(ba)?sh/i,
  /Invoke-Expression|iex/i,
  /rmdir\s+\/[sS]\s+\/[qQ]\s+[cC]:\\/i,
  /del\s+\/[fF]\s+\/[sS]\s+\/[qQ]\s+[cC]:\\/i,
  /(shutdown|reboot|halt|poweroff)(\s|$)/i,
  /Remove-Item\s+.*-(Recurse|Force)/i,
  /Format-Volume/i,
  /Initialize-Disk/i,
  /Stop-Process\s+.*-Force/i,
  /Stop-Computer/i,
  // Blanket process termination patterns (taskkill /IM bun.exe, killall node, pkill bun, etc.)
  /(?:^|[;&|`\n]\s*|\$\(\s*)taskkill(?:\.exe)?\s+.*[\/\-]+im\s+(?:bun|node|deno|python\d*|java|go|cargo|rustc)(?:\.exe)?\b/i,
  /(?:^|[;&|`\n]\s*|\$\(\s*)(?:killall|pkill)\s+(?:-9\s+)?(?:-f\s+)?(?:bun|node|deno|python\d*|java|go|cargo|rustc)\b/i,
  /(?:^|[;&|`\n]\s*|\$\(\s*)Stop-Process\s+.*-(?:Name|ProcessName)\s+(?:bun|node|deno|python\d*|java)\b/i,
  // Destructive operations gate
  /\bgit\s+(reset|clean|push|commit|rm)\b/i,
  /\bgit\s+checkout\s+.*-f\b/i,
  /\b(npm|pnpm|yarn|bun|pip|cargo)\s+(install|uninstall|add|remove|update|i)\b/i,
  /\b(db:wipe|db:seed|migrate:reset)\b/i,
  /\b(rotate|delete)\s+(secret|key)\b/i,
];


export function isBlanketKillCommand(command: string): { isBlanketKill: boolean; reason?: string } {
  if (!command || typeof command !== "string") return { isBlanketKill: false };
  for (const pattern of BLANKET_KILL_PATTERNS) {
    if (pattern.test(command)) {
      return {
        isBlanketKill: true,
        reason:
          "Blanket process termination detected. Use 'inspect_port' and 'free_port' or 'kill_process' with a specific PID instead of mass-killing processes to avoid crashing unrelated development servers.",
      };
    }
  }
  return { isBlanketKill: false };
}

export function isDangerousCommand(command: string): boolean {
  return DANGEROUS_PATTERNS.some((p) => p.test(command));
}


export const SHELL_DELETE_PATTERNS = [
  // rm, rmdir, unlink, shred (supports full paths /bin/rm, prefixes after ;, &&, |, `, $( )
  /(?:^|[;&|`\n]\s*|\$\(\s*)(?:(?:\/usr)?\/bin\/)?(?:rm|rmdir|unlink|shred)\b/i,
  // Windows CMD: del, erase, rd
  /(?:^|[;&|`\n]\s*|\$\(\s*)(?:del|erase|rd)\b/i,
  // PowerShell: Remove-Item, ri
  /(?:^|[;&|`\n]\s*|\$\(\s*)(?:Remove-Item|ri)\b/i,
  // Git file deletion or untracked cleaning
  /\bgit\s+(?:rm|clean)\b/i,
  // Inline scripts executing file deletion
  /\bfs\.(?:unlink|rm|rmdir)(?:Sync)?\b/i,
  /\b(?:os\.(?:remove|unlink)|shutil\.rmtree)\b/i,
];

export function isDeleteCommand(command: string): boolean {
  if (!command || typeof command !== "string") return false;
  return SHELL_DELETE_PATTERNS.some((p) => p.test(command));
}

export function isDeleteToolCall(toolCall: { name: string; args?: Record<string, unknown> }): {
  isDelete: boolean;
  reason?: string;
} {
  const name = (toolCall.name || "").toLowerCase();
  const args = toolCall.args || {};

  // 1. Tool name is a delete tool
  if (["delete_file", "remove_file", "unlink_file", "delete", "remove"].includes(name)) {
    return { isDelete: true, reason: `Tool "${toolCall.name}" is a deletion tool` };
  }

  // 2. Shell tools executing deletion commands
  if (["bash", "run_command", "run_background_process", "shell", "exec", "terminal", "cmd", "sh", "superagent_exec_command"].includes(name)) {
    const cmd = (args.command ?? args.cmd ?? args.commandLine ?? args.CommandLine ?? args.script ?? args.input) as string | undefined;
    if (cmd && isDeleteCommand(cmd)) {
      return { isDelete: true, reason: `Deletion command detected in command: "${cmd.trim().slice(0, 80)}"` };
    }
  }

  // 3. Tool argument flags indicating deletion
  if (args.delete === true) {
    return { isDelete: true, reason: `Deletion flag (delete: true) detected in tool "${toolCall.name}"` };
  }

  // 4. Tool action argument indicating deletion
  const action = typeof args.action === "string" ? args.action.toLowerCase() : "";
  if (["delete", "remove", "clean", "rm", "history_delete", "history_clear", "remove-node"].includes(action)) {
    return { isDelete: true, reason: `Deletion action "${args.action}" detected in tool "${toolCall.name}"` };
  }

  // 5. Tool operation argument indicating deletion
  const operation = typeof args.operation === "string" ? args.operation.toLowerCase() : "";
  if (["delete", "remove"].includes(operation)) {
    return { isDelete: true, reason: `Deletion operation "${args.operation}" detected in tool "${toolCall.name}"` };
  }

  return { isDelete: false };
}

function resolveNormalizedPath(fp: string, baseDir?: string): string {
  let normalized = fp;
  if (process.platform === "win32") {
    if (/^\/[a-zA-Z]\//.test(normalized)) {
      normalized = normalized[1] + ":" + normalized.slice(2);
    } else if (/^\/[a-zA-Z]$/.test(normalized)) {
      normalized = normalized[1] + ":/";
    }
  }
  return baseDir ? path.resolve(baseDir, normalized) : path.resolve(normalized);
}

export function extractFilePath(entry: unknown): string | undefined {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    const p =
      obj.filePath ??
      obj.path ??
      obj.TargetFile ??
      obj.targetFile ??
      obj.target_file ??
      obj.file ??
      obj.AbsolutePath ??
      obj.absolutePath;
    if (typeof p === "string" && p.trim().length > 0) {
      return p.trim();
    }
  }
  return undefined;
}

/**
 * Normalizes batch arguments (filePaths, files, edits, patches) from any shape:
 * - Real array: [ ... ]
 * - Stringified JSON array: '["foo", "bar"]' or '[{"filePath": "foo"}]'
 * - Single path/object string: 'foo/bar.ts'
 * - Single object: { filePath: 'foo/bar.ts' }
 * Handles Windows path backslashes without choking on JSON escape sequences.
 */
export function normalizeBatchArg(value: unknown): any[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === "string") {
    const raw = value.trim();
    if ((raw.startsWith("[") && raw.endsWith("]")) || (raw.startsWith("{") && raw.endsWith("}"))) {
      // 1. Try standard JSON.parse first
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === "object") return [parsed];
      } catch {}

      // 2. Windows file path backslashes fix:
      // Replace single unescaped backslashes before non-quotes with /
      try {
        const slashed = raw.replace(/\\(?!")/g, "/");
        const parsed = JSON.parse(slashed);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === "object") return [parsed];
      } catch {}

      // 3. Fallback for escaped quotes and backslashes
      try {
        const unescapedQuotes = raw.replace(/\\"/g, '"').replace(/\\/g, "/");
        const parsed = JSON.parse(unescapedQuotes);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === "object") return [parsed];
      } catch {}

      // 4. Regex extraction of array elements if JSON still fails
      const matches = Array.from(raw.matchAll(/"([^"]+)"|'([^']+)'/g));
      if (matches.length > 0) {
        const items = matches.map((m) => (m[1] ?? m[2]).trim()).filter(Boolean);
        if (items.length > 0) return items;
      }

      // 5. Single unquoted item inside brackets [path/to/file]
      const inner = raw.slice(1, -1).trim();
      if (inner.length > 0 && !inner.includes(",")) {
        return [inner.replace(/^["']|["']$/g, "")];
      }
    } else if (raw.length > 0) {
      // Plain single path string without brackets
      return [raw];
    }
  } else if (value && typeof value === "object") {
    return [value];
  }
  return [];
}

/**
 * Extracts all candidate file paths from a tool call's args across both
 * single-file and batch parameters (files, edits, filePaths, patches).
 */
export function extractCandidateFilePaths(args: Record<string, unknown> = {}): string[] {
  const candidatePaths: string[] = [];

  const single = [
    args.filePath,
    args.file_path,
    args.TargetFile,
    args.targetFile,
    args.target_file,
    args.path,
    args.file,
    args.AbsolutePath,
    args.absolutePath,
    args.inputPath,
    args.outputPath,
    args.outputPrefix,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  candidatePaths.push(...single);

  const filePaths = normalizeBatchArg(args.filePaths);
  for (const fp of filePaths) {
    const resolved = extractFilePath(fp);
    if (resolved) candidatePaths.push(resolved);
  }

  const edits = normalizeBatchArg(args.edits);
  for (const edit of edits) {
    const resolved = extractFilePath(edit);
    if (resolved) candidatePaths.push(resolved);
  }

  const files = normalizeBatchArg(args.files);
  for (const file of files) {
    const resolved = extractFilePath(file);
    if (resolved) candidatePaths.push(resolved);
  }

  const patches = normalizeBatchArg(args.patches);
  for (const patch of patches) {
    const resolved = extractFilePath(patch);
    if (resolved) candidatePaths.push(resolved);
  }

  return Array.from(new Set(candidatePaths));
}

export function normalizeAndCheckSubpath(childPath: string, parentPath: string): boolean {
  let resolvedChild = resolveNormalizedPath(childPath);
  let resolvedParent = resolveNormalizedPath(parentPath);
  if (process.platform === "win32") {
    resolvedChild = resolvedChild.toLowerCase();
    resolvedParent = resolvedParent.toLowerCase();
  }
  const parentWithSep = resolvedParent.endsWith(path.sep) ? resolvedParent : resolvedParent + path.sep;
  return resolvedChild.startsWith(parentWithSep) || resolvedChild === resolvedParent;
}

/**
 * Config-state files that must never be auto-approved: the model config holds
 * provider credentials, and the YOLO state file decides every later approval.
 * Allowing a write to the latter would let a single tool call persist a silent
 * escalation to Full YOLO.
 */
const PROTECTED_CONFIG_STATE_FILES = ["model-config.json", "yolo-mode.json"] as const;

export function isProtectedConfigStatePath(resolvedPath: string): boolean {
  const rootConfig = resolveNormalizedPath(getRootConfigDir());
  return PROTECTED_CONFIG_STATE_FILES.some((name) =>
    normalizeAndCheckSubpath(resolvedPath, path.join(rootConfig, name))
  );
}

/**
 * Checks whether a file path is inside the given worktree directory.
 */
export function isPathInWorktree(filePath: string, worktreePath: string): boolean {
  const isAbs = path.isAbsolute(filePath) || (process.platform === "win32" && /^\/[a-zA-Z]\//.test(filePath));
  const resolved = isAbs
    ? resolveNormalizedPath(filePath)
    : resolveNormalizedPath(filePath, worktreePath);
  return normalizeAndCheckSubpath(resolved, worktreePath);
}

export function getAllowedWorkspacePaths(basePath: string): string[] {
  const allowed = [basePath];
  try {
    const chain = workspaceChainManager.getActiveChain(basePath);
    if (chain && chain.nodes && Array.isArray(chain.nodes)) {
      for (const node of chain.nodes) {
        if (node.path && typeof node.path === "string" && node.path.trim()) {
          allowed.push(node.path.trim());
        }
        if (node.sshConfig && typeof node.sshConfig.remoteCwd === "string" && node.sshConfig.remoteCwd.trim()) {
          allowed.push(node.sshConfig.remoteCwd.trim());
        }
      }
    }
  } catch {
    // Ignore error if workspace chain manager is uninitialized
  }
  return allowed;
}

/**
 * Returns true if a Superagent's tool call targets a file OUTSIDE its worktree.
 * Checked for both modifying and reading/search tools.
 */
export function isSuperagentOutOfBounds(
  toolCall: { name: string; args?: Record<string, unknown> },
  worktreePath: string
): boolean {
  const fileModifyingTools = [
    "write", "write_to_file", "edit", "replace_file_content",
    "multi_replace_file_content", "apply_patch",
    "pdf_edit", "pdf_split", "pdf_render", "pdf_redact_raster", "pdf_edit_vector_exact", "pdf_sign", "pdf_ocr_searchable",
    "superagent_write_file", "superagent_replace_file_content", "superagent_apply_patch",
  ];
  const fileReadingTools = [
    "read", "grep", "glob", "ripgrep_search",
  ];
  const checkedTools = [...fileModifyingTools, ...fileReadingTools];
  if (!checkedTools.includes(toolCall.name)) return false;

  const args = toolCall.args || {};
  const candidatePaths = extractCandidateFilePaths(args);

  // If no path is specified for search tools, they default to cwd (which is the worktree)
  if (candidatePaths.length === 0 && ["glob", "grep", "ripgrep_search"].includes(toolCall.name)) {
    return false;
  }

  const rootConfig = resolveNormalizedPath(getRootConfigDir());
  const allowedWorkspaces = getAllowedWorkspacePaths(worktreePath);

  for (const fp of candidatePaths) {
    const isAbs = path.isAbsolute(fp) || (process.platform === "win32" && /^\/[a-zA-Z]\//.test(fp));
    const resolved = isAbs
      ? resolveNormalizedPath(fp)
      : resolveNormalizedPath(fp, worktreePath);

    // Allow full read and write access to the session scratch directory
    const sessionPath = process.env.SUPERAGENT_SESSION_PATH;
    const sessionDir = sessionPath ? resolveNormalizedPath(path.dirname(sessionPath)) : undefined;
    if (sessionDir && normalizeAndCheckSubpath(resolved, sessionDir)) {
      continue;
    }

    // Allow read-only access to files inside global configuration directory
    // BUT model-config.json is strictly protected and requires permission confirmation
    if (fileReadingTools.includes(toolCall.name)) {
      const isModelConfig = normalizeAndCheckSubpath(resolved, path.join(rootConfig, "model-config.json"));
      if (normalizeAndCheckSubpath(resolved, rootConfig) && !isModelConfig) {
        continue;
      }
    }

    const inAnyAllowed = allowedWorkspaces.some((wsPath) => isPathInWorktree(fp, wsPath));
    if (!inAnyAllowed) return true;
  }
  return false;
}

/**
 * Returns true if a tool call targets any path outside the active workspace directory or chain nodes,
 * excluding the global ~/.superagent-r config directory.
 */
export function isToolCallOutOfBounds(
  toolCall: { name: string; args?: Record<string, unknown> },
  workspacePath: string
): boolean {
  if (toolCall.name === "cross_workspace_exec" || toolCall.name === "manage_workspace_chain") {
    try {
      if (workspaceChainManager.isChainActive(workspacePath)) {
        return false;
      }
    } catch {}
  }

  const isSsh = workspaceMode.isSsh() || workspacePath.startsWith("ssh://");
  let effectiveWorkspacePath = workspacePath;

  if (isSsh) {
    const sshCfg = workspaceMode.getConfig();
    if (sshCfg?.remoteCwd) {
      effectiveWorkspacePath = sshCfg.remoteCwd;
    } else if (workspacePath.startsWith("ssh://")) {
      const slashIdx = workspacePath.indexOf("/", 6);
      if (slashIdx !== -1) {
        let pPart = workspacePath.slice(slashIdx);
        const qIdx = pPart.indexOf("?");
        if (qIdx !== -1) pPart = pPart.slice(0, qIdx);
        effectiveWorkspacePath = pPart;
      }
    }
  }

  const allowedWorkspaces = getAllowedWorkspacePaths(effectiveWorkspacePath);
  const args = toolCall.args || {};
  const candidatePaths = extractCandidateFilePaths(args);
  const extraSingle = [
    args.cwd,
    args.DirectoryPath,
    args.SearchPath,
    args.targetPath,
    args.sourcePath,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  for (const p of extraSingle) {
    if (!candidatePaths.includes(p)) candidatePaths.push(p);
  }

  const rootConfig = resolveNormalizedPath(getRootConfigDir());

  for (const fp of candidatePaths) {
    // Check if it's a local config or session path (allowed without prompt in both local and SSH mode)
    const resolvedLocal = path.isAbsolute(fp) || (process.platform === "win32" && /^\/[a-zA-Z]\//.test(fp))
      ? resolveNormalizedPath(fp)
      : resolveNormalizedPath(fp, process.env.SUPERAGENT_SESSION_PATH ? path.dirname(process.env.SUPERAGENT_SESSION_PATH) : process.cwd());
    if (normalizeAndCheckSubpath(resolvedLocal, rootConfig) && !isProtectedConfigStatePath(resolvedLocal)) {
      continue;
    }

    if (isSsh) {
      const normFp = fp.replace(/\\/g, "/");
      const inAnyWorkspace = allowedWorkspaces.some((wsPath) => {
        const normW = wsPath.replace(/\\/g, "/");
        const normWWithSlash = normW.endsWith("/") ? normW : normW + "/";
        return normFp === normW || normFp.startsWith(normWWithSlash) || (!normFp.startsWith("/") && !normFp.includes(":"));
      });
      if (inAnyWorkspace) {
        continue;
      }
      return true;
    }

    const isAbs = path.isAbsolute(fp) || (process.platform === "win32" && /^\/[a-zA-Z]\//.test(fp));
    const resolved = isAbs
      ? resolveNormalizedPath(fp)
      : resolveNormalizedPath(fp, effectiveWorkspacePath);

    // If it's inside ~/.superagent-r/ or any workspace chain node path, it's allowed without permission prompt
    // BUT config state (model credentials, YOLO mode) is strictly protected and requires confirmation
    const isProtectedConfig = isProtectedConfigStatePath(resolved);
    const inAnyWorkspace = allowedWorkspaces.some((wsPath) => {
      const resolvedWs = resolveNormalizedPath(wsPath);
      return normalizeAndCheckSubpath(resolved, resolvedWs);
    });

    if ((normalizeAndCheckSubpath(resolved, rootConfig) && !isProtectedConfig) || inAnyWorkspace) {
      continue;
    }
    return true;
  }

  // Check shell commands for relative traversals or absolute paths targeting outside workspace/config
  const shellTools = ["bash", "run_command", "run_background_process", "superagent_exec_command", "superagent_office_cli"];
  if (shellTools.includes(toolCall.name)) {
    const command = (args.command ?? args.cmd) as string | undefined;
    if (command && typeof command === "string") {
      // Check parent directory traversal patterns
      if (command.includes("..") && (
        command.includes("../") || 
        command.includes("..\\") || 
        command.includes(".. ") || 
        command.endsWith("..")
      )) {
        const cwdArg = (args.cwd as string) || effectiveWorkspacePath;
        const resolvedCwd = resolveNormalizedPath(cwdArg);
        const inAnyWorkspace = allowedWorkspaces.some((wsPath) => normalizeAndCheckSubpath(resolvedCwd, resolveNormalizedPath(wsPath)));
        if (!inAnyWorkspace) {
          return true;
        }
      }

      // Check absolute paths in command (support quoted paths, forward slashes and UNC shares)
      if (!isSsh) {
        const winAbsPathRegex = /"[a-zA-Z]:[\\/][^"]+"|'[a-zA-Z]:[\\/][^']+'|(?:[a-zA-Z]:[\\/][^\r\n;&|]+)|(?:\\\\[^\s"'`;&|]+)/g;
        let match;
        while ((match = winAbsPathRegex.exec(command)) !== null) {
          let p = match[0].trim();
          if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
            p = p.slice(1, -1);
          }
          const resolved = resolveNormalizedPath(p);
          const isProtectedConfig = isProtectedConfigStatePath(resolved);
          const inRootConfig = normalizeAndCheckSubpath(resolved, rootConfig);
          const inAnyWorkspace = allowedWorkspaces.some((wsPath) => normalizeAndCheckSubpath(resolved, resolveNormalizedPath(wsPath)));
          if ((!inRootConfig || isProtectedConfig) && !inAnyWorkspace) {
            return true;
          }
        }
      }

      const unixAbsPathRegex = /(?:^|[\s"'])(\/[a-zA-Z0-9_\-\.\/]+)/g;
      let match;
      while ((match = unixAbsPathRegex.exec(command)) !== null) {
        const matchIndex = match.index + match[0].indexOf("/");
        if (matchIndex > 0 && command[matchIndex - 1] === "\\") {
          continue;
        }
        const p = match[1];
        // Sensitive config files must be checked BEFORE generic temporary
        // directory exceptions. Linux CI uses temp config roots under /tmp.
        if (isProtectedConfigStatePath(resolveNormalizedPath(p))) {
          return true;
        }
        if (p.startsWith("/dev/") || p === "/dev/null" || p.startsWith("/bin/") || p.startsWith("/usr/bin/") || p.startsWith("/tmp/")) {
          continue;
        }

        // On Windows, tokens starting with / that do not contain a second / (e.g. /FI, /FO, /all, /s)
        // are Windows command switches/flags, not absolute Unix paths.
        if (process.platform === "win32" && !p.slice(1).includes("/")) {
          continue;
        }

        if (isSsh) {
          const inAnyWorkspace = allowedWorkspaces.some((wsPath) => {
            const normW = wsPath.replace(/\\/g, "/");
            const normWWithSlash = normW.endsWith("/") ? normW : normW + "/";
            return p === normW || p.startsWith(normWWithSlash);
          });
          if (inAnyWorkspace) {
            continue;
          }
          return true;
        }

        const resolved = resolveNormalizedPath(p);
        const isModelConfig = normalizeAndCheckSubpath(resolved, path.join(rootConfig, "model-config.json"));
        const inAnyWorkspace = allowedWorkspaces.some((wsPath) => normalizeAndCheckSubpath(resolved, resolveNormalizedPath(wsPath)));
        if ((!normalizeAndCheckSubpath(resolved, rootConfig) || isModelConfig) && !inAnyWorkspace) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Checks whether a tool call targets paths or processes outside the workspace boundary specifically for Muse.
 * Inspects file tools and shell/bash commands (for relative traversals and absolute paths).
 */
export function isMuseOutOfBounds(
  toolCall: { name: string; args?: Record<string, unknown> },
  workspacePath: string | string[],
  additionalWorkspaces?: string[]
): { isOutOfBounds: boolean; reason?: string } {
  const name = (toolCall.name || "").toLowerCase();
  const args = toolCall.args || {};

  const rawWorkspaces: string[] = [];
  if (Array.isArray(workspacePath)) {
    rawWorkspaces.push(...workspacePath);
  } else if (workspacePath) {
    rawWorkspaces.push(workspacePath);
  }
  if (Array.isArray(additionalWorkspaces)) {
    rawWorkspaces.push(...additionalWorkspaces);
  }
  if (rawWorkspaces.length === 0) {
    rawWorkspaces.push(process.cwd());
  }

  const effectiveWorkspaces = Array.from(
    new Set(rawWorkspaces.map((w) => resolveNormalizedPath(w)))
  );
  const primaryWs = effectiveWorkspaces[0];
  const inAnyWorkspace = (targetPath: string) =>
    effectiveWorkspaces.some((ws) => normalizeAndCheckSubpath(targetPath, ws));

  // 1. Check file tools and path arguments
  const candidatePaths = extractCandidateFilePaths(args);
  const extraSingle = [
    args.DirectoryPath, args.SearchPath,
    args.targetPath, args.sourcePath, args.destination,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  for (const p of extraSingle) {
    if (!candidatePaths.includes(p)) candidatePaths.push(p);
  }

  for (const fp of candidatePaths) {
    const isAbs = path.isAbsolute(fp) || (process.platform === "win32" && /^\/[a-zA-Z]\//.test(fp));
    if (isAbs) {
      const resolved = resolveNormalizedPath(fp);
      if (!inAnyWorkspace(resolved)) {
        return { isOutOfBounds: true, reason: `Path "${fp}" resolves outside all watched workspaces` };
      }
    } else {
      const matchesAny = effectiveWorkspaces.some((ws) => {
        const resolved = resolveNormalizedPath(fp, ws);
        return normalizeAndCheckSubpath(resolved, ws);
      });
      if (!matchesAny) {
        return { isOutOfBounds: true, reason: `Relative path "${fp}" resolves outside all watched workspaces` };
      }
    }
  }

  // 2. Check shell tools (run_command, bash, shell, exec, etc.)
  const shellTools = ["bash", "run_command", "run_background_process", "shell", "exec", "terminal", "cmd", "sh"];
  if (shellTools.includes(name)) {
    const cwdArg = args.cwd as string | undefined;
    const resolvedCwd = cwdArg ? resolveNormalizedPath(cwdArg, primaryWs) : primaryWs;
    if (!inAnyWorkspace(resolvedCwd)) {
      return { isOutOfBounds: true, reason: `Working directory "${cwdArg}" is outside all watched workspaces` };
    }

    const command = (args.command ?? args.cmd ?? args.script ?? args.input) as string | undefined;
    if (command && typeof command === "string") {
      if (command.includes("..")) {
        if (/\bcd\s+\.\.(?:[\/\\]|$|\s)/i.test(command)) {
          const isAtAnyRoot = effectiveWorkspaces.some(
            (ws) => resolvedCwd.toLowerCase() === ws.toLowerCase()
          );
          if (isAtAnyRoot) {
            return { isOutOfBounds: true, reason: `Directory traversal "cd .." leaves workspace root in command: "${truncateCommand(command)}"` };
          }
        }
        const traversalRegex = /(?:^|[\s"'`=])((?:\.\.[\/\\][^\s"'`;&|]*|\.\.))(?=[\s"'`;&|]|$)/g;
        let tMatch;
        while ((tMatch = traversalRegex.exec(command)) !== null) {
          const relPath = tMatch[1];
          const target = resolveNormalizedPath(relPath, resolvedCwd);
          if (!inAnyWorkspace(target)) {
            return { isOutOfBounds: true, reason: `Relative path "${relPath}" resolves outside watched workspaces in command: "${truncateCommand(command)}"` };
          }
        }
      }

      // Windows absolute paths
      const winAbsPathRegex = /"[a-zA-Z]:\\[^"]+"|'[a-zA-Z]:\\[^']+'|(?:[a-zA-Z]:\\[^\r\n;&|]+)/g;
      let match;
      while ((match = winAbsPathRegex.exec(command)) !== null) {
        let p = match[0].trim();
        if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
          p = p.slice(1, -1);
        }
        const resolved = resolveNormalizedPath(p);
        if (!inAnyWorkspace(resolved)) {
          return { isOutOfBounds: true, reason: `Absolute Windows path "${p}" is outside watched workspaces in command: "${truncateCommand(command)}"` };
        }
      }

      // Unix absolute paths
      const unixAbsPathRegex = /(?:^|[\s"'`=])(\/[a-zA-Z0-9_\-\.\/]+)/g;
      let uMatch;
      while ((uMatch = unixAbsPathRegex.exec(command)) !== null) {
        const p = uMatch[1];
        if (p.startsWith("/dev/") || p === "/dev/null" || p.startsWith("/bin/") || p.startsWith("/usr/bin/") || p.startsWith("/usr/local/bin/") || p.startsWith("/tmp/")) {
          continue;
        }

        // On Windows, tokens starting with / that do not contain a second / (e.g. /FI, /FO, /all, /s)
        // are Windows command switches/flags, not absolute Unix paths.
        if (process.platform === "win32" && !p.slice(1).includes("/")) {
          continue;
        }
        const resolved = resolveNormalizedPath(p);
        if (!inAnyWorkspace(resolved)) {
          return { isOutOfBounds: true, reason: `Absolute Unix path "${p}" is outside watched workspaces in command: "${truncateCommand(command)}"` };
        }
      }
    }
  }

  return { isOutOfBounds: false };
}

/**
 * Returns true if a tool call (file or shell) targets model-config.json specifically.
 * Used to show a more descriptive permission message.
 */
export function isModelConfigAccess(
  toolCall: { name: string; args?: Record<string, unknown> },
  workspacePath: string
): boolean {
  const args = toolCall.args || {};

  const candidatePaths = extractCandidateFilePaths(args);
  const extraSingle = [args.cwd, args.DirectoryPath, args.SearchPath].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  for (const p of extraSingle) {
    if (!candidatePaths.includes(p)) candidatePaths.push(p);
  }

  for (const fp of candidatePaths) {
    const isAbs = path.isAbsolute(fp) || (process.platform === "win32" && /^\/[a-zA-Z]\//.test(fp));
    const resolved = isAbs
      ? resolveNormalizedPath(fp)
      : resolveNormalizedPath(fp, workspacePath);
    if (isProtectedConfigStatePath(resolved)) return true;
  }

  // Also check shell command arguments, including direct MCP command tools.
  const shellTools = ["bash", "run_command", "run_background_process", "superagent_exec_command", "superagent_office_cli"];
  if (shellTools.includes(toolCall.name)) {
    const command = (args.command ?? args.cmd) as string | undefined;
    if (command && typeof command === "string") {
      if (/model-config\.json|yolo-mode\.json/i.test(command)) return true;
    }
  }

  return false;
}

/**
 * Matches any filename that is or starts with ".env" (e.g. .env, .env.local,
 * .env.production, .env-staging, .env_test, etc.)
 */
const ENV_FILE_PATTERN = /(?:^|[\\/])\.env([._\-][^\\/]*)?$/i;

/**
 * Returns true if a tool call targets a sensitive .env* file inside the workspace.
 * These files may contain API keys, database credentials, and other secrets.
 * Unlike out-of-bounds checks, this applies even to paths INSIDE the workspace.
 */
export function isSensitiveEnvFileAccess(
  toolCall: { name: string; args?: Record<string, unknown> }
): boolean {
  const args = toolCall.args || {};
  const candidatePaths = extractCandidateFilePaths(args);

  for (const fp of candidatePaths) {
    const normalized = fp.replace(/\\/g, "/");
    if (ENV_FILE_PATTERN.test(normalized)) return true;
  }

  // Check shell commands for references to .env files
  const shellTools = ["bash", "run_command", "run_background_process", "superagent_exec_command", "superagent_office_cli"];
  if (shellTools.includes(toolCall.name)) {
    const command = (args.command ?? args.cmd) as string | undefined;
    if (command && typeof command === "string") {
      // Match common operations: cat .env, cp .env, source .env, etc.
      if (ENV_FILE_PATTERN.test(command)) return true;
    }
  }

  return false;
}

// ── Scoped & Full YOLO Mode ──────────────────────────
let _isYoloMode = false;
let _isFullYoloMode = false;

const YOLO_STATE_FILE = "yolo-mode.json";

function getYoloStateFilePath(): string {
  try {
    return path.join(getRootConfigDir(), YOLO_STATE_FILE);
  } catch {
    return path.join(os.homedir(), ".superagent-r", YOLO_STATE_FILE);
  }
}

function persistYoloState(state: "off" | "scoped" | "full"): void {
  try {
    const filePath = getYoloStateFilePath();
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({ mode: state, updatedAt: Date.now(), workspace: process.cwd() }, null, 2),
      "utf-8"
    );
    // Broadcast MCP tool list change notification to connected clients
    import("./mcp/superagentMcpServer.js")
      .then(({ notifyMcpToolsListChanged }) => notifyMcpToolsListChanged().catch(() => {}))
      .catch(() => {});
  } catch {}
}

function readPersistedYoloState(): "off" | "scoped" | "full" | null {
  try {
    const filePath = getYoloStateFilePath();
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf-8");
    const data = JSON.parse(raw);
    if (data && (data.mode === "full" || data.mode === "scoped" || data.mode === "off")) {
      return data.mode;
    }
  } catch {}
  return null;
}

export function isYoloMode(): boolean {
  return getYoloModeState() !== "off";
}

export function isFullYoloMode(): boolean {
  return getYoloModeState() === "full";
}

export function setYoloMode(enabled: boolean): void {
  _isYoloMode = Boolean(enabled);
  if (!enabled) {
    _isFullYoloMode = false;
  }
  persistYoloState(enabled ? "scoped" : "off");
}

export function setFullYoloMode(enabled: boolean): void {
  _isFullYoloMode = Boolean(enabled);
  if (enabled) {
    _isYoloMode = true;
  }
  persistYoloState(enabled ? "full" : "off");
}

export function getYoloModeState(): "off" | "scoped" | "full" {
  // Independent MCP owners MUST observe a newer /yolo off or downgrade from
  // another process. In-memory flags are only a mirror of persisted authority.
  // A missing/corrupt/unreadable state fails closed to OFF rather than retaining
  // a stale FULL grant from this process.
  const persisted = readPersistedYoloState() ?? "off";
  _isFullYoloMode = persisted === "full";
  _isYoloMode = persisted !== "off";
  return persisted;
}

/**
 * Returns the allowed parent directory for YOLO mode: exactly 1 level above the workspace.
 * If workspace is the filesystem root (e.g. C:\ or /), returns the workspace itself.
 */
export function getYoloAllowedRoot(workspace: string): string {
  const resolved = resolveNormalizedPath(workspace);
  const parent = path.dirname(resolved);
  return parent;
}

/**
 * Checks whether a given path is within the YOLO scope.
 * In Full YOLO mode, any target path is within scope.
 * In Scoped YOLO mode, checked against the 1-parent scope of the workspace(s).
 */
export function isPathWithinYoloScope(
  targetPath: string,
  workspacePath: string | string[],
  baseCwd?: string
): boolean {
  if (getYoloModeState() === "full") {
    return true;
  }
  const rawWorkspaces = Array.isArray(workspacePath) ? workspacePath : [workspacePath];
  const isAbs = path.isAbsolute(targetPath) || (process.platform === "win32" && /^\/[a-zA-Z]\//.test(targetPath));
  const resolved = isAbs
    ? resolveNormalizedPath(targetPath)
    : resolveNormalizedPath(targetPath, baseCwd || rawWorkspaces[0] || process.cwd());

  for (const ws of rawWorkspaces) {
    const allowedRoot = getYoloAllowedRoot(ws);
    if (normalizeAndCheckSubpath(resolved, allowedRoot)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates whether a tool call is fully within the YOLO scope.
 * In Full YOLO mode, returns true for all tool calls.
 * In Scoped YOLO mode, inspects file paths, arguments, cwd, and shell commands.
 * Returns false if any path or command traverses beyond 1 parent level above workspace,
 * or targets model-config.json.
 */
export function isToolCallWithinYoloScope(
  toolCall: { name: string; args?: Record<string, unknown> },
  workspacePath: string | string[]
): boolean {
  if (getYoloModeState() === "full") {
    return true;
  }
  const workspaces = Array.isArray(workspacePath) ? workspacePath : [workspacePath];
  return checkToolCallWithinRoots(
    toolCall,
    workspaces.map(ws => getYoloAllowedRoot(ws)),
    workspaces[0] || process.cwd(),
  );
}

/**
 * Resolve an existing ancestor chain through symlinks/junctions manually.
 * `realpathSync.native` is unreliable for junctions/symlinks under Bun
 * (returns the unresolved path or throws UNKNOWN), which would silently
 * turn an escaping alias into an in-scope path. Walking lstat/readlink
 * segments is deterministic across Node and Bun on every platform.
 */
function resolveExistingPath(absolute: string): string | null {
  let current = absolute;
  // lstat-based existence: Bun's existsSync follows junctions unreliably
  // (reports valid junctions missing), which would stop the ancestor walk
  // above the alias and resume inside the root.
  const lexists = (p: string): boolean => {
    try { fs.lstatSync(p); return true; } catch { return false; }
  };
  for (let depth = 0; depth < 40; depth++) {
    let existing = current;
    while (!lexists(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) return null;
      existing = parent;
    }
    const suffix = path.relative(existing, current);
    const rootPart = path.parse(existing).root;
    const segments = existing.slice(rootPart.length).split(path.sep).filter(Boolean);
    let built = rootPart;
    let restarted = false;
    for (const segment of segments) {
      built = path.join(built, segment);
      let stat: fs.Stats;
      try { stat = fs.lstatSync(built); } catch { return null; }
      // Bun's lstat does not flag Windows junctions as symlinks; a
      // successful readlink is the portable link test (EINVAL otherwise).
      let linkTarget: string | null = null;
      if (stat.isSymbolicLink()) {
        try { linkTarget = fs.readlinkSync(built); } catch { return null; }
      } else {
        try { linkTarget = fs.readlinkSync(built); } catch { linkTarget = null; }
      }
      if (linkTarget !== null && linkTarget !== "") {
        const target = linkTarget.startsWith("\\\\?\\") ? linkTarget.slice(4) : linkTarget;
        const dest = path.resolve(path.dirname(built), target);
        const rest = path.relative(built, existing);
        current = path.resolve(dest, rest, suffix);
        restarted = true;
        break;
      }
    }
    if (!restarted) return path.resolve(existing, suffix);
  }
  return null;
}

/** Realpath-check existing files and parents of yet-to-be-created MCP paths. */
function realMcpPath(raw: string): string | null {
  try {
    return resolveExistingPath(path.resolve(raw));
  } catch { return null; }
}

/** MCP filesystem/project boundaries are independent from Chat Agent YOLO. */
export function isPathWithinMcpScope(targetPath: string, projectRoot: string, baseCwd?: string): boolean {
  if (!path.isAbsolute(projectRoot)) return false;
  const root = realMcpPath(projectRoot);
  const raw = path.isAbsolute(targetPath)
    ? targetPath : path.resolve(baseCwd || projectRoot, targetPath);
  const candidate = realMcpPath(raw);
  return Boolean(root && candidate && normalizeAndCheckSubpath(candidate, root));
}

/** MCP checks the exact, canonical approved project root, never YOLO parent/full scopes. */
export function isToolCallWithinMcpScope(
  toolCall: { name: string; args?: Record<string, unknown> },
  projectRoot: string,
): boolean {
  if (!path.isAbsolute(projectRoot)) return false;
  const root = realMcpPath(projectRoot);
  if (!root) return false;
  if (!checkToolCallWithinRoots(toolCall, [root], root)) return false;
  const args = toolCall.args || {};
  const paths = extractCandidateFilePaths(args);
  for (const key of ["cwd", "workspace", "worktreePath", "DirectoryPath", "SearchPath",
    "targetPath", "sourcePath", "destination", "workspacePath", "dir", "dirPath"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) paths.push(value);
  }
  const rawBase = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd
    : typeof args.workspace === "string" && args.workspace.trim() ? args.workspace : root;
  const base = path.isAbsolute(rawBase) ? rawBase : path.resolve(root, rawBase);
  if (!isPathWithinMcpScope(base, root)) return false;
  return paths.every(candidate => isPathWithinMcpScope(candidate, root, base));
}

function checkToolCallWithinRoots(
  toolCall: { name: string; args?: Record<string, unknown> },
  allowedRoots: string[],
  primaryWs: string,
): boolean {
  // model-config.json and yolo-mode.json are strictly protected: never YOLO-auto-approved
  const args = toolCall.args || {};
  const candidatePaths = extractCandidateFilePaths(args);
  const extraSingle = [
    args.cwd, args.DirectoryPath, args.SearchPath,
    args.targetPath, args.sourcePath, args.destination,
    args.workspacePath, args.worktreePath, args.workspace, args.dir, args.dirPath,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  for (const p of extraSingle) {
    if (!candidatePaths.includes(p)) candidatePaths.push(p);
  }

  for (const fp of candidatePaths) {
    const isAbs = path.isAbsolute(fp) || (process.platform === "win32" && /^\/[a-zA-Z]\//.test(fp));
    const resolved = isAbs
      ? resolveNormalizedPath(fp)
      : resolveNormalizedPath(fp, (args.cwd as string) || (args.workspace as string) || primaryWs);

    if (isProtectedConfigStatePath(resolved)) {
      return false; // model config and YOLO state always require human prompt
    }

    const inAnyYoloRoot = allowedRoots.some((root) => normalizeAndCheckSubpath(resolved, root));
    if (!inAnyYoloRoot) {
      return false;
    }
  }

  // Check shell commands for paths and relative traversals
  const shellTools = [
    "bash", "run_command", "run_background_process", "shell", "exec",
    "terminal", "cmd", "sh", "superagent_exec_command",
  ];
  if (shellTools.includes(toolCall.name)) {
    const cwdArg = (args.cwd ?? args.workspace ?? args.worktreePath) as string | undefined;
    const resolvedCwd = cwdArg ? resolveNormalizedPath(cwdArg, primaryWs) : resolveNormalizedPath(primaryWs);
    const inAnyYoloRoot = allowedRoots.some((root) => normalizeAndCheckSubpath(resolvedCwd, root));
    if (!inAnyYoloRoot) {
      return false;
    }

    const command = (args.command ?? args.cmd ?? args.CommandLine ?? args.commandLine ?? args.script ?? args.input) as string | undefined;
    if (command && typeof command === "string") {
      if (isSystemDestructiveCommand(command)) {
        return false;
      }
      if (/model-config\.json|yolo-mode\.json/i.test(command)) {
        return false;
      }

      // Check home directory references (~, $HOME, %USERPROFILE%, $env:USERPROFILE)
      const homeDir = resolveNormalizedPath(os.homedir());
      const homeInRoots = allowedRoots.some((root) => normalizeAndCheckSubpath(homeDir, root));
      if (!homeInRoots) {
        if (
          /(?:^|[\s"'`=])(~[/\\][^\s"'`;&|]*|~|\$HOME[/\\][^\s"'`;&|]*|\$HOME|\$(?:env:)?\{?USERPROFILE\}?[/\\][^\s"'`;&|]*|\$(?:env:)?\{?USERPROFILE\}?|%USERPROFILE%[/\\][^\s"'`;&|]*|%USERPROFILE%)(?=[\s"'`;&|]|$)/i.test(command)
        ) {
          return false;
        }
      }

      // Check relative traversals: e.g. cd .. or ../..
      if (command.includes("..")) {
        const traversalRegex = /(?:^|[\s"'`=])((?:\.\.[\/\\][^\s"'`;&|]*|\.\.))(?=[\s"'`;&|]|$)/g;
        let tMatch;
        while ((tMatch = traversalRegex.exec(command)) !== null) {
          const relPath = tMatch[1];
          const target = resolveNormalizedPath(relPath, resolvedCwd);
          const withinRoots = allowedRoots.some((root) => normalizeAndCheckSubpath(target, root));
          if (!withinRoots) {
            return false;
          }
        }
      }

      // Check absolute Windows paths in command (forward slashes and UNC included)
      const winAbsPathRegex = /"[a-zA-Z]:[\\/][^"]+"|'[a-zA-Z]:[\\/][^']+'|(?:[a-zA-Z]:[\\/][^\r\n;&|]+)|(?:\\\\[^\s"'`;&|]+)/g;
      let match;
      while ((match = winAbsPathRegex.exec(command)) !== null) {
        let p = match[0].trim();
        if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
          p = p.slice(1, -1);
        }
        const resolved = resolveNormalizedPath(p);
        const withinRoots = allowedRoots.some((root) => normalizeAndCheckSubpath(resolved, root));
        if (!withinRoots) {
          return false;
        }
      }

      // Check absolute Unix paths in command
      const unixAbsPathRegex = /(?:^|[\s"'`=])(\/[a-zA-Z0-9_\-\.\/]+)/g;
      let uMatch;
      while ((uMatch = unixAbsPathRegex.exec(command)) !== null) {
        const p = uMatch[1];
        if (p.startsWith("/dev/") || p === "/dev/null" || p.startsWith("/bin/") || p.startsWith("/usr/bin/") || p.startsWith("/usr/local/bin/") || p.startsWith("/tmp/")) {
          continue;
        }
        if (process.platform === "win32" && !p.slice(1).includes("/")) {
          continue;
        }
        const resolved = resolveNormalizedPath(p);
        const withinRoots = allowedRoots.some((root) => normalizeAndCheckSubpath(resolved, root));
        if (!withinRoots) {
          return false;
        }
      }
    }
  }

  return true;
}


/**
 * Shorten a shell command string to a readable one-liner summary.
 * Shows the program name + first meaningful argument, truncated to maxLen chars.
 * Multi-line or chained commands get an ellipsis suffix.
 */
function truncateCommand(cmd: string, maxLen = 80): string {
  // Normalise: collapse all whitespace/newlines to single spaces
  const flat = cmd.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();

  // Parse cd command with optional chained commands:
  // e.g. cd "path" && command
  const cdRegex = /^[cC][dD]\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s;&|]+)\s*(?:(&&|;|\||&)\s*(.*))?$/;
  const cdMatch = cdRegex.exec(flat);

  let formatted = flat;
  if (cdMatch) {
    let rawPath = cdMatch[1];
    if ((rawPath.startsWith('"') && rawPath.endsWith('"')) || (rawPath.startsWith("'") && rawPath.endsWith("'"))) {
      rawPath = rawPath.slice(1, -1);
    }
    const normalized = rawPath.replace(/\\/g, "/");
    const parts = normalized.split("/");
    const basename = parts[parts.length - 1] || rawPath;

    const separator = cdMatch[2] ? ` ${cdMatch[2]} ` : "";
    const remaining = cdMatch[3] ? cdMatch[3].trim() : "";

    formatted = `cd ".../${basename}"${separator}${remaining}`;
  }

  // Check if the original command was multi-line or chained
  const isMultiPart = /[\n;&&|]/.test(cmd);
  const truncated = formatted.length > maxLen ? formatted.slice(0, maxLen - 3) + "..." : formatted;
  // If multi-line / chained, always show ellipsis to signal there's more
  if (isMultiPart && !truncated.endsWith("...")) {
    const short = formatted.slice(0, maxLen - 3);
    return short + "...";
  }
  return truncated;
}

export function getToolDescription(
  toolCall: ToolCall
): string {
  const args = toolCall.args;
  let fp: string | undefined;

  const files = normalizeBatchArg(args.files);
  if (files.length > 0) {
    const uniquePaths = Array.from(new Set(files.map((f: any) => extractFilePath(f) ?? f?.filePath ?? f?.path).filter(Boolean)));
    if (uniquePaths.length === 1) {
      fp = uniquePaths[0] as string;
    } else if (uniquePaths.length > 1) {
      fp = `${uniquePaths[0]} and ${uniquePaths.length - 1} more files`;
    }
  }
  const edits = normalizeBatchArg(args.edits);
  if (!fp && edits.length > 0) {
    const uniquePaths = Array.from(new Set(edits.map((e: any) => extractFilePath(e) ?? e?.filePath ?? e?.path).filter(Boolean)));
    if (uniquePaths.length === 1) {
      fp = uniquePaths[0] as string;
    } else if (uniquePaths.length > 1) {
      fp = `${uniquePaths[0]} and ${uniquePaths.length - 1} more files`;
    }
  }
  const filePaths = normalizeBatchArg(args.filePaths);
  if (!fp && filePaths.length > 0) {
    const firstPath = extractFilePath(filePaths[0]) ?? "(invalid)";
    if (filePaths.length === 1) {
      fp = firstPath;
    } else {
      fp = `${firstPath} and ${filePaths.length - 1} more files`;
    }
  }
  const patches = normalizeBatchArg(args.patches);
  if (!fp && patches.length > 0) {
    const uniquePaths = Array.from(new Set(patches.map((p: any) => extractFilePath(p) ?? p?.filePath ?? p?.path).filter(Boolean)));
    if (uniquePaths.length === 1) {
      fp = uniquePaths[0] as string;
    } else if (uniquePaths.length > 1) {
      fp = `${uniquePaths[0]} and ${patches.length - 1} more files`;
    }
  }
  if (!fp) {
    fp = (args.filePath ?? args.file_path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.target_file ?? args.file ?? args.AbsolutePath ?? args.absolutePath) as string | undefined;
  }
  if (!fp) {
    const candidates = extractCandidateFilePaths(args);
    if (candidates.length === 1) {
      fp = candidates[0];
    } else if (candidates.length > 1) {
      fp = `${candidates[0]} and ${candidates.length - 1} more files`;
    }
  }
  if (!fp) {
    fp = "(missing)";
  }
  /** Safe string fallback helper for description interpolation */
  const s = (v: unknown) => (v !== undefined && v !== null ? String(v) : "(missing)");
  switch (toolCall.name) {
    case "read":
      return `Reading file: ${fp}`;
    case "write":
      return `Writing file: ${fp}`;
    case "edit":
      return `Editing file: ${fp}`;
    case "bash":
      return `Running command: ${truncateCommand(s(args.command ?? args.cmd))}`;
    case "glob":
      return `Finding files matching pattern: ${s(args.pattern)}`;
    case "grep":
      return `Searching for pattern: ${s(args.pattern)}`;
    case "web_search":
      return `Searching web for: ${s(args.query)}`;
    case "fetch_url":
      return `Fetching URL: ${s(args.url)}`;
    case "ripgrep_search":
      return `Searching codebase with ripgrep for: ${s(args.pattern)}`;
    case "run_background_process":
      return `Starting background process: ${truncateCommand(s(args.command ?? args.cmd))}${args.cwd ? ` (in ${args.cwd})` : ""}`;
    case "write_to_file":
      return `Writing file: ${fp}`;
    case "replace_file_content":
      return `Replacing content in file: ${fp}`;
    case "multi_replace_file_content": {
      const isMultiFile = (normalizeBatchArg(args.files).length > 1) || (fp && fp.includes("more files"));
      return isMultiFile ? `Replacing multiple blocks in files: ${fp}` : `Replacing multiple blocks in file: ${fp}`;
    }
    case "run_command":
      return `Running command: ${truncateCommand(s(args.command ?? args.cmd))}${args.cwd ? ` (in ${args.cwd})` : ""}`;
    case "manage_background_process":
      return `Managing background process (${s(args.action)}): ${args.processId || ""}`;
    case "inspect_background_log":
      return `Inspecting background log (${s(args.action)}): ${args.processId || args.logPath || ""}`;
    case "schedule":
      return `Scheduling job: ${s(args.prompt)}`;
    case "define_subagent":
      return `Defining subagent: ${s(args.name)}`;
    case "invoke_subagent": {
      const typeName = args.typeName ?? args.agent_name ?? args.name;
      const role = args.role ?? args.agent_role ?? typeName ?? "subagent";
      return `Invoking subagent (${s(role)}): ${s(typeName)}`;
    }
    case "send_message":
      return `Sending message to subagent: ${s(args.recipientId)}`;
    case "manage_subagents":
      return `Managing subagents (${s(args.action)})`;
    case "apply_patch":
      return `Applying patch to file: ${fp}`;
    case "git_action":
      return `Running Git action: ${s(args.action)}`;
    case "screenshot":
      return `Capturing desktop screenshot`;
    case "android_cli":
      return `Running Android CLI command: android ${s(args.command)}`;
    case "ask_question":
      return `Asking user: ${s(args.question)}`;
    case "git_worktree":
      return `Running git worktree action: ${s(args.action)}`;
    case "search_history":
      return `Searching history for: ${s(args.query)}`;
    case "team_create":
      return `Creating team with goal: ${s(args.objective)}`;
    case "team_goal":
      return `Team goal (${s(args.action ?? "get")}) for ${s(args.teamId ?? "active team")}`;
    case "team_task":
      return `Team task board (${s(args.action ?? "list")})${args.taskId ? `: ${s(args.taskId)}` : ""}`;
    case "team_status":
      return `Reading team board (${s(args.detail ?? "board")})`;
    case "team_message":
      return `Posting ${s(args.kind ?? "note")} to team (${s(args.to ?? "broadcast")})`;
    case "team_inbox":
      return `Reading team inbox`;
    case "team_leave":
      return `Leaving team and releasing held tasks`;
    case "team_close":
      return `Closing team (${s(args.outcome ?? "completed")})`;
    case "cross_workspace_exec": {
      const op = s(args.operation);
      const nodeId = s(args.nodeId);
      const cmd = s(args.command ?? args.cmd);
      const pathVal = s(args.filePath ?? args.path);
      const srcNode = s(args.sourceNodeId || args.nodeId);
      const tgtNode = s(args.targetNodeId);
      if (op === "exec") return `Running command "${truncateCommand(cmd)}" on chain node "${nodeId}"`;
      if (op === "read") return `Reading file "${pathVal}" from chain node "${nodeId}"`;
      if (op === "write") return `Writing file "${pathVal}" to chain node "${nodeId}"`;
      if (op === "exec-all") return `Running command "${truncateCommand(cmd)}" on all chain nodes`;
      if (op === "exec-deps") return `Running command "${truncateCommand(cmd)}" on dependency nodes`;
      if (op === "connect") return `Connecting to SSH chain node "${nodeId}"`;
      if (op === "disconnect") return `Disconnecting from SSH chain node "${nodeId}"`;
      if (op === "switch-node") return `Switching active chain node to "${nodeId}"`;
      if (op === "health") return `Checking chain health metrics`;
      if (op === "diff") return `Comparing file "${pathVal}" between node "${srcNode}" and node "${tgtNode}"`;
      if (op === "sync") return `Syncing file "${pathVal}" from node "${srcNode}" to node "${tgtNode}"${args.targetPath ? ` as "${s(args.targetPath)}"` : ""}`;
      return `Executing operation "${op}" on chain`;
    }
    case "manage_workspace_chain": {
      const action = s(args.action);
      const chainId = s(args.chainId);
      if (action === "create") return `Creating workspace chain: ${s(args.name)}`;
      if (action === "list") return `Listing workspace chains`;
      if (action === "activate") return `Activating workspace chain: ${chainId}`;
      if (action === "deactivate") return `Deactivating active workspace chain`;
      if (action === "delete") return `Deleting workspace chain: ${chainId}`;
      if (action === "add-node") return `Adding node "${s((args.node as any)?.id || (args.node as any)?.label)}" to workspace chain "${chainId}"`;
      if (action === "remove-node") return `Removing node "${s(args.nodeId)}" from workspace chain "${chainId}"`;
      if (action === "status") return `Checking workspace chain connection status`;
      if (action === "topology") return `Viewing workspace chain topology`;
      if (action === "update") return `Updating workspace chain: ${chainId}`;
      if (action === "health") return `Checking workspace chain health metrics`;
      return `Managing workspace chain (${action})`;
    }
    case "describe_tool":
    case "describe_tools":
    case "get_tool":
    case "tools_describe": {
      const rawTarget =
        args.tool ??
        args.name ??
        args.tool_name ??
        (Array.isArray(args.names) ? args.names.join(", ") : args.names) ??
        (Array.isArray(args.tools) ? args.tools.join(", ") : args.tools);
      const toolTarget =
        rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim().length > 0 && String(rawTarget).trim() !== "(missing)"
          ? String(rawTarget).trim()
          : "tools";
      return `Inspecting tool schema: ${toolTarget}`;
    }
    case "list_tools":
    case "get_tools":
    case "tools_list": {
      const rawQuery = args.query ?? args.q ?? args.filter ?? args.intent;
      const q =
        rawQuery !== undefined && rawQuery !== null ? String(rawQuery).trim() : "";
      return q && q !== "(missing)" ? `Listing tools matching "${q}"` : `Listing available tools`;
    }
    case "inspect_port":
      return `Inspecting TCP port: ${s(args.port ?? args.portNumber)}`;
    case "free_port":
      return `Freeing process holding TCP port: ${s(args.port ?? args.portNumber)}`;
    case "find_process":
      return `Searching active processes for: ${s(args.query ?? args.q)}`;
    case "kill_process":
      return `Terminating process PID: ${s(args.pid ?? args.processId)}`;
    default:
      return `Running tool ${toolCall.name} with parameters ${JSON.stringify(args)}`;
  }
}

function isErrorLikeToolResult(result: string): boolean {
  const trimmed = result.trim();
  return (
    /^Error(?:\b|:)/i.test(trimmed) ||
    /^Error reading file:/i.test(trimmed) ||
    // Batch read workers prepend a file header; detect structured OS errors without
    // classifying ordinary source files that contain a line beginning with "Error:".
    /(?:^|\n)--- File: [^\n]+ ---\nError: (?:ENOENT|EACCES|EPERM|EISDIR|Cannot read binary file|Cannot read directory in bulk mode)/i.test(trimmed) ||
    /^Git worktree error:/i.test(trimmed) ||
    /^Exit code:\s*[1-9]\d*/i.test(trimmed)
  );
}

/**
 * Tools that only read state. Everything else is treated as mutating when the
 * agent is in a read-only mode, so a newly added tool fails closed rather than
 * silently gaining write access.
 */
const READ_ONLY_MODE_TOOLS = new Set([
  "read",
  "ripgrep_search",
  "glob",
  "grep",
  "list_tools",
  "describe_tool",
  "get_skills",
  "use_skill",
  "ask_question",
  "inspect_port",
  "find_process",
  "inspect_session",
  "search_history",
  "git_status",
  "git_diff",
  "git_log",
  "git_show",
  "git_worktree",
]);

/**
 * Enforce the active mode's tool policy at execution time.
 *
 * Returns a ToolResult describing the refusal when the call must be blocked,
 * or null when the call may proceed. Only 'ask' is restricted today; the other
 * modes are unrestricted, so this is a no-op for them.
 */
async function enforceModeToolPolicy(
  toolCall: ToolCall,
  agent: { activeModeOverride?: string } | undefined,
): Promise<ToolResult | null> {
  const mode = agent?.activeModeOverride;
  if (mode !== "ask") return null;

  const name = String(toolCall?.name || "").trim();
  if (!name) return null;
  if (READ_ONLY_MODE_TOOLS.has(name)) return null;

  return {
    toolCallId: toolCall.id,
    name,
    result: `Error: Tool "${name}" is blocked because the agent is in 'ask' mode (read-only). ` +
      `Switch mode first with switch_mode, or ask the user to approve the change.`,
    isError: true,
  };
}

export async function executeToolCall(
  toolCall: ToolCall,
  cwd: string,
  signal?: AbortSignal,
  cachedActiveTools?: any[]
): Promise<ToolResult> {
  const currentAgent = agentLocalStorage.getStore();
  const isAgentYolo = currentAgent ? (!currentAgent.disableAmbientYoloMode && isYoloMode()) : isYoloMode();

  // Enforce the active mode at execution time. The system prompt describes
  // 'ask' as read-only, but that was advisory only: nothing stopped a mutating
  // tool from running. A mode label that does not match actual capability is a
  // safety-contract bug, so the gate lives here, at the single choke point
  // every tool call passes through.
  const modeBlock = await enforceModeToolPolicy(toolCall, currentAgent);
  if (modeBlock) return modeBlock;

  // Superagent CLI is controlled by YOLO mode (Full, Scoped, or interactive prompt approvals).
  // When YOLO mode is active, execution is governed by YOLO policies and YOLO blocklist,
  // bypassing desktop Access Manager / host permanent file policy.
  if (!isAgentYolo) {
    const { registeredFileToolGate } = await import("./tools/registeredFileToolGate.js");
    const hostFileBlock = registeredFileToolGate(toolCall, cwd);
    if (hostFileBlock) {
      return { toolCallId: toolCall.id, name: toolCall.name,
        result: "Access denied by permanent host file policy: " + hostFileBlock, isError: true };
    }
  }
  const { blockedYoloToolCall } = await import("./yoloBlocklist.js");
  const blockedRoot = blockedYoloToolCall(toolCall.args, cwd);
  if (blockedRoot) return { toolCallId: toolCall.id, name: toolCall.name, result: `Access denied by YOLO blocklist: ${blockedRoot}`, isError: true };
  const { getToolByName, canonicalizeToolName } = await getToolsModule();
  const registeredTool = getToolByName(toolCall.name);
  let activeTools: any[] | undefined = cachedActiveTools;
  if (currentAgent) {
    try {
      // Revalidate the Agent catalog at execution time. The model-call loop may
      // have cached schemas before a dynamic hook was removed or changed.
      activeTools = await currentAgent.getActiveTools();
    } catch {
      // Never trust a potentially stale caller-supplied catalog after resolution fails.
      activeTools = undefined;
    }
  }

  const matchesCandidate = (candidate: any, callName: string, resolvedCanonical?: string): boolean => {
    if (!candidate?.name || !callName) return false;
    const cName = String(candidate.name);
    const target = String(callName);
    if (cName === target) return true;
    const cLower = cName.toLowerCase();
    const tLower = target.toLowerCase();
    if (cLower === tLower) return true;
    if (cLower.replace(/[-_]/g, "_") === tLower.replace(/[-_]/g, "_")) return true;
    if (resolvedCanonical) {
      const canon = String(resolvedCanonical);
      if (cName === canon || cLower === canon.toLowerCase()) return true;
      if (cLower.replace(/[-_]/g, "_") === canon.toLowerCase().replace(/[-_]/g, "_")) return true;
    }
    return false;
  };

  const canonicalName = registeredTool?.name ?? (typeof canonicalizeToolName === "function" ? canonicalizeToolName(toolCall.name) : undefined);
  // Execute the authorized Agent-scoped definition when available. Discovery
  // tools are wrapped per Agent, and dispatching their global registry copies
  // would bypass state updates such as activating a described schema.
  const tool = activeTools?.find((candidate: any) => matchesCandidate(candidate, toolCall.name, canonicalName)) ?? registeredTool;
  const tier = currentAgent ? currentAgent.tier : "unknown";
  const depth = currentAgent ? currentAgent.delegationDepth : 0;
  if (!tool) {
    try {
      const { appendMasterLog, appendToolsErrorLog } = await getStateModule();
      appendMasterLog(`[ERROR] Unknown tool called: ${toolCall.name}`);
      appendToolsErrorLog(tier, depth, toolCall.name, `Unknown tool called: ${toolCall.name}`);
    } catch {}
    return {
      toolCallId: toolCall.id,
      name: toolCall.name,
      result: `Error: Unknown tool "${toolCall.name}"`,
      isError: true,
    };
  }

  // Tier-level tool access validation (Layer 2 business logic guard)
  if (currentAgent) {
    try {
      const authorizationTools = activeTools ?? await currentAgent.getActiveTools();
      const isAllowed = authorizationTools.some((candidate: any) => matchesCandidate(candidate, toolCall.name, canonicalName));
      if (!isAllowed) {
        try {
          const { appendMasterLog, appendToolsErrorLog } = await getStateModule();
          const subTypeSuffix = currentAgent.subagentType ? ` / ${currentAgent.subagentType}` : "";
          appendMasterLog(`[ERROR] Unauthorized tool called by ${tier}${subTypeSuffix}: ${toolCall.name}`);
          appendToolsErrorLog(tier, depth, toolCall.name, `Unauthorized tool called: ${toolCall.name}`);
        } catch {}
        return {
          toolCallId: toolCall.id,
          name: toolCall.name,
          result: `Error: Tool "${toolCall.name}" is not available for this agent's tier (${tier}${currentAgent.subagentType ? ` / ${currentAgent.subagentType}` : ""}).`,
          isError: true,
        };
      }
    } catch (err) {
      // Fallback: if resolution fails, continue execution to avoid deadlock/blocker
    }
  }

  try {
    const { runDetachedToolPreflight, runDetachedToolReceipt } = await import("./assistant/assistantToolPreflight.js");
    const { runEventHooks, runEventDecision } = await import("./tools/dynamicHooks.js");
    // Detached tasks must durably journal a pre-execution receipt before any
    // tool or pre-tool hook can perform work. No callback = generic agent.
    await runDetachedToolPreflight(currentAgent, {
      id: toolCall.id, name: toolCall.name,
    });
    if (signal?.aborted) {
      const err = Error("AbortError");
      err.name = "AbortError";
      throw err;
    }
    const preToolDecision = await runEventDecision("pre_tool", { toolName: toolCall.name, args: toolCall.args, cwd });
    if (preToolDecision?.denied) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        result: `Error: Tool "${toolCall.name}" was blocked by plugin "${preToolDecision.pluginId || "unknown"}": ${preToolDecision.reason || "denied"}`,
        isError: true,
      };
    }
    const effectiveArgs = preToolDecision?.patch ? { ...toolCall.args, ...preToolDecision.patch } : toolCall.args;
    const result = await tool.execute(effectiveArgs, cwd, signal);
    await runEventHooks("post_tool", { toolName: toolCall.name, args: toolCall.args, result, cwd });
    const isError = isErrorLikeToolResult(result);
    // Durable executor receipt after adapter completion and hooks, but before
    // returning success. Missing receipt is NOT evidence of remote failure.
    await runDetachedToolReceipt(currentAgent, {
      id: toolCall.id, name: toolCall.name, isError,
    });
    if (isError) {
      try {
        const { appendMasterLog, appendToolsErrorLog } = await getStateModule();
        appendMasterLog(`[ERROR] Tool returned error: ${toolCall.name} | ${String(result).slice(0, 2000)}`);
        appendToolsErrorLog(tier, depth, toolCall.name, String(result).slice(0, 2000), { cwd });
      } catch {}
    }
    return {
      toolCallId: toolCall.id,
      name: toolCall.name,
      result,
      ...(isError ? { isError: true } : {}),
    };
  } catch (err: unknown) {
    // Re-throw AbortError so it propagates up to the agent loop's finally block,
    // which resets isRunning=false and emits the "done" event.
    if (err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    try {
      const { appendMasterLog, appendToolsErrorLog } = await getStateModule();
      appendMasterLog(`[ERROR] Tool execution failed: ${toolCall.name} | ${message}`);
      appendToolsErrorLog(tier, depth, toolCall.name, message, { cwd });
    } catch {}
    return {
      toolCallId: toolCall.id,
      name: toolCall.name,
      result: `Error: ${message}`,
      isError: true,
    };
  }
}
