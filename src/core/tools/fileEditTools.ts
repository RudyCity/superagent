import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { createHash } from "crypto";
import { Tool } from "./types.js";
import { normalizeForMatching, verifySyntax, mapNormToOrigIndices, countOccurrences, fileLockManager } from "./helpers.js";
import { checkFileLock, lockFile, releaseFile } from "../storage/sharedMemory.js";
import { mapConcurrentOrdered } from "../concurrency.js";

/**
 * Batch mutators must enforce the same workspace boundary as the single-file
 * write path: resolveFilePathFromArgs throws for targets outside the allowed
 * roots (workspace, active chain nodes, config dir). Callers turn that into an
 * error string. Writes outside the workspace stay possible through the shell
 * tools under the operator's YOLO policy — never silently through a file-edit
 * tool.
 */
function validateWorkspaceTargets(
  rawPaths: string[],
  cwd: string,
  resolve: (args: Record<string, unknown>, cwd: string) => string | undefined,
): string | null {
  for (const rawPath of rawPaths) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    try {
      resolve({ filePath: rawPath }, cwd);
    } catch (err: unknown) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return null;
}

function fuzzyMatch(text: string, pattern: string): boolean {
  const cleanText = text.replace(/\s+/g, ' ');
  const cleanPattern = pattern.replace(/\s+/g, ' ');
  return cleanText.includes(cleanPattern);
}

function computeContentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

async function verifyContentFreshness(filePath: string, expectedHash: string, existedBefore: boolean): Promise<boolean> {
  try {
    const exists = await fs.access(filePath).then(() => true).catch(() => false);
    if (!exists) {
      return !existedBefore;
    }
    if (!existedBefore) {
      return false;
    }
    const currentContent = await fs.readFile(filePath, "utf-8");
    const currentHash = computeContentHash(currentContent);
    return currentHash === expectedHash;
  } catch {
    return false;
  }
}

async function waitForFileLockRelease(targetPath: string, cwd?: string, timeoutMs: number = 3000, sessionId?: string): Promise<{ locked: boolean; owner?: any }> {

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const status = checkFileLock(targetPath, sessionId, cwd);
    if (!status.locked) return status;
    await new Promise(r => setTimeout(r, 200));
  }
  return checkFileLock(targetPath, sessionId, cwd);
}

/**
 * Build an actionable error when targetContent/oldString is not found in a line range.
 * Shows the actual content in that range and hints if the target exists elsewhere.
 */
function buildNotFoundError(
  label: string,
  targetContent: string,
  startLine: number,
  endLine: number,
  lines: string[],
  normFullContent: string,
  normTargetContent: string,
): string {
  const actualSlice = lines.slice(startLine - 1, endLine).join("\n");
  const preview = actualSlice.length > 400 ? actualSlice.slice(0, 400) + "\n... (truncated)" : actualSlice;
  let hint = "";
  if (normFullContent.includes(normTargetContent)) {
    // Find approximate line where it does exist
    const normLines = normFullContent.split("\n");
    for (let i = 0; i < normLines.length; i++) {
      if (normLines.slice(i, i + normTargetContent.split("\n").length).join("\n").includes(normTargetContent)) {
        hint = `\nHint: The target was found near line ${i + 1}. Update startLine/endLine to cover that range.`;
        break;
      }
    }
  } else {
    hint = "\nHint: The target was not found anywhere in the file. Re-read the file to get the current content.";
  }
  return `Error: ${label} not found in line range [${startLine}, ${endLine}].\nActual content in that range:\n${preview}${hint}`;
}

/**
 * Build an actionable error when targetContent/oldString is not found anywhere in the file.
 */
function buildNotFoundErrorFull(
  label: string,
  filePath: string,
): string {
  return `Error: ${label} not found in ${filePath}.\nFix: Re-read the file to get the current content, then update the target string to match exactly (including indentation).`;
}

export function autoLocateTargetContent(
  targetContent: string,
  startLine: number,
  endLine: number,
  lines: string[],
  normFullContent: string,
  normTargetContent: string
): { actualStartLine: number; actualEndLine: number; sliceText: string; normSliceText: string } | null {
  if (!normTargetContent || lines.length === 0) return null;

  // 1. Check if normTargetContent exists in normFullContent
  if (normFullContent.includes(normTargetContent)) {
    const normLines = normFullContent.split("\n");
    const targetNormLines = normTargetContent.split("\n");
    const targetLineCount = targetNormLines.length;

    const candidateStarts: number[] = [];
    for (let i = 0; i <= normLines.length - targetLineCount; i++) {
      if (normLines.slice(i, i + targetLineCount).join("\n") === normTargetContent) {
        candidateStarts.push(i + 1);
      }
    }

    if (candidateStarts.length > 0) {
      let bestStart = candidateStarts[0];
      let minDiff = Math.abs(bestStart - startLine);
      for (const cand of candidateStarts) {
        const diff = Math.abs(cand - startLine);
        if (diff < minDiff) {
          minDiff = diff;
          bestStart = cand;
        }
      }

      const newStartLine = bestStart;
      const newEndLine = Math.min(lines.length, bestStart + targetLineCount - 1);
      const newSlice = lines.slice(newStartLine - 1, newEndLine);
      const newSliceText = newSlice.join("\n");
      const newNormSliceText = normalizeForMatching(newSliceText);

      if (newNormSliceText.includes(normTargetContent)) {
        return {
          actualStartLine: newStartLine,
          actualEndLine: newEndLine,
          sliceText: newSliceText,
          normSliceText: newNormSliceText,
        };
      }
    }
  }

  // 2. Line-by-line trimmed and fuzzy matching (ignores quote types, trailing semicolons/commas, and whitespace differences)
  function normalizeLineForFuzzy(line: string): string {
    return line
      .trim()
      .toLowerCase()
      .replace(/['"`]/g, '"') // unify quotes
      .replace(/[;,]$/g, "")   // remove trailing semicolon or comma
      .replace(/\s+/g, "");    // remove all whitespace
  }

  const targetTrimmedLines = targetContent.split(/\r?\n/).map(l => l.trim());
  // Remove leading empty lines
  while (targetTrimmedLines.length > 0 && targetTrimmedLines[0] === "") {
    targetTrimmedLines.shift();
  }
  // Remove trailing empty lines
  while (targetTrimmedLines.length > 0 && targetTrimmedLines[targetTrimmedLines.length - 1] === "") {
    targetTrimmedLines.pop();
  }

  if (targetTrimmedLines.length > 0) {
    const targetFuzzyLines = targetTrimmedLines.map(normalizeLineForFuzzy);
    const fileFuzzyLines = lines.map(normalizeLineForFuzzy);
    const targetLen = targetTrimmedLines.length;

    let bestStartLine = -1;
    let minDiff = Infinity;

    for (let i = 0; i <= fileFuzzyLines.length - targetLen; i++) {
      let match = true;
      for (let j = 0; j < targetLen; j++) {
        if (fileFuzzyLines[i + j] !== targetFuzzyLines[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        const lineNum = i + 1;
        const diff = Math.abs(lineNum - startLine);
        if (diff < minDiff) {
          minDiff = diff;
          bestStartLine = lineNum;
        }
      }
    }

    if (bestStartLine !== -1) {
      const newStartLine = bestStartLine;
      const newEndLine = Math.min(lines.length, bestStartLine + targetLen - 1);
      const newSlice = lines.slice(newStartLine - 1, newEndLine);
      const newSliceText = newSlice.join("\n");
      const newNormSliceText = normalizeForMatching(newSliceText);

      return {
        actualStartLine: newStartLine,
        actualEndLine: newEndLine,
        sliceText: newSliceText,
        normSliceText: newNormSliceText,
      };
    }
  }

  return null;
}

function buildEditSummary(before: string, after: string, filePath: string, existedBefore = true): string {
  if (before === after) {
    return `No changes made: ${filePath}`;
  }

  const beforeLines = existedBefore || before.length > 0 ? before.split(/\r?\n/) : [];
  const afterLines = after.length > 0 ? after.split(/\r?\n/) : [];
  const m = beforeLines.length;
  const n = afterLines.length;

  // Fast path: skip full LCS diff for very large files to avoid O(m*n) allocation
  if (m * n > 2_000_000) {
    const action = existedBefore ? "Changed" : "Created";
    const delta = n - m;
    const deltaStr = delta >= 0 ? `+${delta}` : `${delta}`;
    return `${action}: ~${Math.abs(delta)} lines ${delta >= 0 ? "added" : "removed"} (${deltaStr} net)\nFile: ${filePath}\n(diff preview skipped — file too large for inline diff)`;
  }

  const dp = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = beforeLines[i] === afterLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  const preview: string[] = [];
  const pushPreview = (line: string) => {
    if (preview.length < 16) preview.push(line);
  };

  while (i < m || j < n) {
    if (i < m && j < n && beforeLines[i] === afterLines[j]) {
      i++;
      j++;
    } else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) {
      added++;
      pushPreview(`+ ${afterLines[j]}`);
      j++;
    } else if (i < m) {
      removed++;
      pushPreview(`- ${beforeLines[i]}`);
      i++;
    }
  }

  const action = existedBefore ? "Changed" : "Created";
  const previewText = preview.length > 0 ? `\nDiff preview:\n${preview.join("\n")}` : "";
  return `${action}: +${added} -${removed}\nFile: ${filePath}${previewText}`;
}

export const writeTool: Tool = {
  name: "write",
  description: "Write content to a file. Creates parent directories if needed.",
  parameters: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Absolute or relative path to the file",
      },
      content: {
        type: "string",
        description: "Content to write",
      },
    },
    required: ["filePath", "content"],
  },
  async execute(args, cwd, signal) {
    const { resolveFilePathFromArgs, isLocalConfigOrSessionPath } = await import("./pathHelpers.js");
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshWriteToolExecute } = await import("../ssh/sshCommands.js");
    const { agentLocalStorage } = await import("../agent.js");
    const currentAgent = agentLocalStorage.getStore();
    const sessionId = currentAgent?.sessionId;
    const terminalType = (currentAgent as any)?.terminalType || "cli";
    const rawFilePath = (args.filePath || args.path || args.TargetFile || args.targetFile || args.target_file || args.file) as string;
    if (workspaceMode.isSsh() && !isLocalConfigOrSessionPath(rawFilePath)) {
      const content = (args.content ?? (args as any).CodeContent ?? (args as any).codeContent) as string;
      if (!rawFilePath || content === undefined) return "Error: Missing filePath or content";
      return await sshWriteToolExecute(rawFilePath, content);
    }
    const writeCheckPath = (args.filePath || args.path) as string;
    if (writeCheckPath) {
      let lockStatus = checkFileLock(writeCheckPath, sessionId, cwd);
      if (lockStatus.locked) {
        lockStatus = await waitForFileLockRelease(writeCheckPath, cwd, 2500, sessionId);
      }
      if (lockStatus.locked) {
        return `Error: [LOCK_CONFLICT] File "${writeCheckPath}" is locked by session ${lockStatus.owner?.sessionId} (${lockStatus.owner?.terminalType || "another terminal"}). Cannot modify.`;
      }
    }
    let filePath: string;
    try {
      const resolved = resolveFilePathFromArgs(args, cwd);
      if (!resolved) {
        return "Error: Missing required parameter 'filePath'. Provide the path to the file to write.";
      }
      filePath = resolved;
    } catch (boundaryErr: any) {
      return `Error: ${boundaryErr.message}`;
    }
    const content = (args.content ?? (args as any).CodeContent ?? (args as any).codeContent ?? (args as any).text ?? (args as any).fileContent) as string | undefined;
    if (content === undefined || content === null) {
      return "Error: Missing required parameter 'content'. Provide the content to write to the file.";
    }
    if (sessionId) {
      lockFile(filePath, sessionId, terminalType, 30000, cwd);
    }
    const release = await fileLockManager.acquire(filePath);
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content, "utf-8");
      return `File written: ${filePath}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error writing file: ${message}`;
    } finally {
      release();
      if (sessionId) releaseFile(filePath, sessionId, cwd);
    }
  },
};

export const editTool: Tool = {
  name: "edit",
  description:
    "Edit a file by replacing an exact string match (CRLF/LF tolerant). PREFER 'edits' array to batch multiple edits across files in ONE call — never edit files one-by-one.",
  parameters: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Path to the file (optional if edits is provided)",
      },
      oldString: {
        type: "string",
        description: "Exact string to find and replace (optional if edits is provided)",
      },
      newString: {
        type: "string",
        description: "Replacement string (optional if edits is provided)",
      },
      startLine: {
        type: "number",
        description: "Optional line number to start searching from (1-indexed)",
      },
      endLine: {
        type: "number",
        description: "Optional line number to end searching at (1-indexed)",
      },
      edits: {
        type: "array",
        description: "Optional list of edits to apply across files.",
        items: {
          type: "object",
          properties: {
            filePath: {
              type: "string",
              description: "Path to the file to edit",
            },
            oldString: {
              type: "string",
              description: "Exact string to find and replace",
            },
            newString: {
              type: "string",
              description: "Replacement string",
            },
            startLine: {
              type: "number",
              description: "Optional line number to start searching from (1-indexed)",
            },
            endLine: {
              type: "number",
              description: "Optional line number to end searching at (1-indexed)",
            },
          },
          required: ["filePath", "oldString", "newString"],
        },
      },
    },
  },
  async execute(args, cwd, signal) {
    const { normalizePath, resolveFilePathFromArgs, isLocalConfigOrSessionPath } = await import("./pathHelpers.js");
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshLogger } = await import("../ssh/sshLogger.js");
    const { sshEditToolExecute } = await import("../ssh/sshCommands.js");
    const { agentLocalStorage } = await import("../agent.js");
    const currentAgent = agentLocalStorage.getStore();
    const sessionId = currentAgent?.sessionId;
    const terminalType = (currentAgent as any)?.terminalType || "cli";
    const editPathsToCheck: string[] = [];
    if (args.filePath) editPathsToCheck.push(args.filePath as string);
    if (args.edits && Array.isArray(args.edits)) {
      for (const e of args.edits as any[]) {
        if (e?.filePath) editPathsToCheck.push(e.filePath);
      }
    }
    const editAutoLockPaths: string[] = [];
    for (const checkPath of [...new Set(editPathsToCheck)]) {
      let lockStatus = checkFileLock(checkPath, sessionId, cwd);
      if (lockStatus.locked) {
        lockStatus = await waitForFileLockRelease(checkPath, cwd, 2500, sessionId);
      }
      if (lockStatus.locked) {
        return `Error: [LOCK_CONFLICT] File "${checkPath}" is locked by session ${lockStatus.owner?.sessionId} (${lockStatus.owner?.terminalType || "another terminal"}). Cannot modify.`;
      }
      if (sessionId) {
        lockFile(checkPath, sessionId, terminalType, 30000, cwd);
        editAutoLockPaths.push(checkPath);
      }
    }
    const targetPath = (args.filePath || args.path || args.TargetFile || args.targetFile || args.target_file || args.file as string) ||
      ((args.edits as any[])?.[0]?.filePath || (args.edits as any[])?.[0]?.TargetFile || (args.edits as any[])?.[0]?.targetFile || (args.edits as any[])?.[0]?.path || (args.edits as any[])?.[0]?.file);
    if (workspaceMode.isSsh() && !isLocalConfigOrSessionPath(targetPath)) {
      sshLogger.toolUse("edit", "routing edit tool to SSH remote", { meta: { batch: !!args.edits } });
      const rawEdits = (args.edits || (args as any).Edits) as any[] | undefined;
      if (rawEdits && Array.isArray(rawEdits) && rawEdits.length > 0) {
        const results: string[] = [];
        for (const edit of rawEdits) {
          const editPath = (edit.filePath || edit.TargetFile || edit.targetFile || edit.target_file || edit.path || edit.file || targetPath) as string;
          const oldStr = (edit.oldString ?? edit.old_string ?? edit.oldText ?? edit.old_text ?? edit.targetContent ?? edit.TargetContent ?? edit.target_content ?? edit.search ?? edit.target) as string;
          const newStr = (edit.newString ?? edit.new_string ?? edit.newText ?? edit.new_text ?? edit.replacement ?? edit.Replacement ?? edit.replacementContent ?? edit.ReplacementContent ?? edit.replacement_content ?? edit.replace ?? edit.replacement_text ?? edit.new_content) as string;
          if (!editPath || oldStr === undefined || newStr === undefined) {
            results.push(`Error: Missing filePath, oldString, or newString for SSH edit on ${editPath || "unknown file"}`);
            continue;
          }
          const res = await sshEditToolExecute(editPath, oldStr, newStr);
          results.push(res);
        }
        return results.join("\n");
      }
      const oldStr = (args.oldString ?? (args as any).old_string ?? (args as any).oldText ?? (args as any).old_text ?? args.targetContent ?? (args as any).TargetContent ?? (args as any).target_content ?? (args as any).search ?? (args as any).target) as string;
      const newStr = (args.newString ?? (args as any).new_string ?? (args as any).newText ?? (args as any).new_text ?? args.replacement ?? (args as any).Replacement ?? args.replacementContent ?? (args as any).ReplacementContent ?? (args as any).replacement_content ?? (args as any).replace ?? (args as any).replacement_text ?? (args as any).new_content) as string;
      if (!targetPath || oldStr === undefined || newStr === undefined) {
        return "Error: Missing filePath, oldString, or newString for SSH edit";
      }
      return await sshEditToolExecute(targetPath, oldStr, newStr);
    }
    const edits = args.edits as Array<{ filePath: string; oldString: string; newString: string; startLine?: number; endLine?: number }> | undefined;
    if (edits && Array.isArray(edits)) {
      if (edits.length === 0) {
        return "Error: 'edits' parameter is empty.";
      }
      const sortedEdits = edits.map(edit => {
        const raw = edit.filePath;
        const resolved = normalizePath(path.resolve(cwd, raw));
        return { ...edit, resolvedPath: resolved };
      }).sort((a, b) => a.resolvedPath.localeCompare(b.resolvedPath));

      const releases: (() => void)[] = [];
      const results: string[] = [];
      try {
        const uniquePaths = Array.from(new Set(sortedEdits.map(e => e.resolvedPath))).sort();
        for (const p of uniquePaths) {
          releases.push(await fileLockManager.acquire(p));
        }
        // Release cross-session locks on exit (acquired before SSH check)
        releases.push(() => { for (const p of editAutoLockPaths) releaseFile(p, sessionId!, cwd); });

        const editsByFile = new Map<string, typeof sortedEdits>();
        for (const edit of sortedEdits) {
          const list = editsByFile.get(edit.resolvedPath) || [];
          list.push(edit);
          editsByFile.set(edit.resolvedPath, list);
        }

        for (const [filePath, fileEdits] of editsByFile.entries()) {
          try {
            let content = await fs.readFile(filePath, "utf-8");
            const expectedHash = computeContentHash(content);
            const originalContent = content;
            for (const edit of fileEdits) {
              const oldStr = (edit.oldString ?? (edit as any).old_string ?? (edit as any).oldText ?? (edit as any).old_text ?? (edit as any).targetContent ?? (edit as any).TargetContent ?? (edit as any).target_content ?? (edit as any).search ?? (edit as any).target) as string;
              const newStr = (edit.newString ?? (edit as any).new_string ?? (edit as any).newText ?? (edit as any).new_text ?? (edit as any).replacement ?? (edit as any).Replacement ?? (edit as any).replacementContent ?? (edit as any).ReplacementContent ?? (edit as any).replacement_content ?? (edit as any).replace ?? (edit as any).replacement_text ?? (edit as any).new_content) as string;

              if (oldStr === undefined || oldStr === null) {
                throw new Error(`Missing required parameter 'oldString' (or 'targetContent') in edit entry for ${edit.filePath}`);
              }
              if (newStr === undefined || newStr === null) {
                throw new Error(`Missing required parameter 'newString' (or 'replacement') in edit entry for ${edit.filePath}`);
              }

              const startLine = edit.startLine ? Math.max(1, edit.startLine) : undefined;
              const endLine = edit.endLine ? edit.endLine : undefined;

              const normContent = normalizeForMatching(content);
              const normOldStr = normalizeForMatching(oldStr);

              let updated: string;
              if (startLine !== undefined || endLine !== undefined) {
                const lines = content.split(/\r?\n/);
                const normLines = normContent.split("\n");
                let startIdx = startLine !== undefined ? startLine - 1 : 0;
                let endIdx = endLine !== undefined ? Math.min(lines.length, endLine) : lines.length;

                let targetSubNormContent = normLines.slice(startIdx, endIdx).join("\n");
                if (!targetSubNormContent.includes(normOldStr) && !fuzzyMatch(targetSubNormContent, normOldStr)) {
                  const auto = autoLocateTargetContent(oldStr, startLine || 1, endLine || lines.length, lines, normContent, normOldStr);
                  if (auto) {
                    startIdx = auto.actualStartLine - 1;
                    endIdx = auto.actualEndLine;
                    targetSubNormContent = auto.normSliceText;
                  } else {
                    throw new Error(`oldString not found within lines ${startLine || 1} to ${endLine || lines.length} of ${edit.filePath} (matching normalized content)`);
                  }
                }
                const count = targetSubNormContent.split(normOldStr).length - 1;
                if (count > 1) {
                  throw new Error(`Found ${count} matches for oldString in the specified line range of ${edit.filePath}. Provide more context or a narrower range.`);
                }

                const subContentStartOffset = normLines.slice(0, startIdx).join("\n").length + (startIdx > 0 ? 1 : 0);
                const matchIndexInNorm = normContent.indexOf(normOldStr, subContentStartOffset);
                
                const normToOrigMap = mapNormToOrigIndices(content, normContent);
                const matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
                const matchOrigEnd = normToOrigMap[matchIndexInNorm + normOldStr.length] ?? -1;

                if (matchOrigStart === -1 || matchOrigEnd === -1) {
                  updated = content.replace(oldStr, newStr);
                } else {
                  updated = content.slice(0, matchOrigStart) + newStr + content.slice(matchOrigEnd);
                }
              } else {
                if (!normContent.includes(normOldStr) && !fuzzyMatch(normContent, normOldStr)) {
                  throw new Error(`oldString not found in ${edit.filePath} (matching normalized content)`);
                }

                const count = normContent.split(normOldStr).length - 1;
                if (count > 1) {
                  throw new Error(`Found ${count} matches for oldString in ${edit.filePath}. Provide more context to make it unique, or specify startLine/endLine.`);
                }

                const matchIndexInNorm = normContent.indexOf(normOldStr);
                
                const normToOrigMap = mapNormToOrigIndices(content, normContent);
                const matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
                const matchOrigEnd = normToOrigMap[matchIndexInNorm + normOldStr.length] ?? -1;

                if (matchOrigStart === -1 || matchOrigEnd === -1) {
                  updated = content.replace(oldStr, newStr);
                } else {
                  updated = content.slice(0, matchOrigStart) + newStr + content.slice(matchOrigEnd);
                }
              }
              content = updated;
            }

            if (!(await verifyContentFreshness(filePath, expectedHash, true))) {
              throw new Error(`[LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File "${filePath}" has been modified by another process since it was read.`);
            }
            await fs.writeFile(filePath, content, "utf-8");
            const writtenContent = await fs.readFile(filePath, "utf-8");
            const normWritten = normalizeForMatching(writtenContent);
            for (const edit of fileEdits) {
              const newStr = (edit.newString ?? (edit as any).new_string ?? (edit as any).newText ?? (edit as any).new_text ?? (edit as any).replacement ?? (edit as any).Replacement ?? (edit as any).replacementContent ?? (edit as any).ReplacementContent ?? (edit as any).replacement_content ?? (edit as any).replace ?? (edit as any).replacement_text ?? (edit as any).new_content) as string;
              const normReplacement = normalizeForMatching(newStr);
              if (newStr && !normWritten.includes(normReplacement)) {
                await fs.writeFile(filePath, originalContent, "utf-8");
                throw new Error(`Post-write verification failed for ${edit.filePath} (replacement not found after write). Changes rolled back.`);
              }
            }
            const summary = buildEditSummary(originalContent, content, filePath);
            const syntaxError = await verifySyntax(filePath);
            if (syntaxError) {
              results.push(`Warning: ${syntaxError}. Files edited: ${fileEdits[0].filePath}\n${summary}`);
            } else {
              results.push(`File edited: ${fileEdits[0].filePath}\n${summary}`);
            }
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            results.push(`Error editing file ${filePath}: ${message}`);
          }
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return `Error in bulk editing: ${message}`;
      } finally {
        for (const release of releases.reverse()) {
          release();
        }
      }
      return results.join("\n");
    }

    const filePath = resolveFilePathFromArgs(args, cwd);
    if (!filePath) {
      return "Error: Missing required parameter 'filePath' or 'edits'. Provide the path to the file to edit.";
    }
    const release = await fileLockManager.acquire(filePath);
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const expectedHash = computeContentHash(content);
      const originalContent = content;
      const oldStr = (args.oldString ?? (args as any).old_string ?? (args as any).oldText ?? (args as any).old_text ?? args.targetContent ?? (args as any).TargetContent ?? (args as any).target_content ?? (args as any).search ?? (args as any).target) as string;
      const newStr = (args.newString ?? (args as any).new_string ?? (args as any).newText ?? (args as any).new_text ?? args.replacement ?? (args as any).Replacement ?? args.replacementContent ?? (args as any).ReplacementContent ?? (args as any).replacement_content ?? (args as any).replace ?? (args as any).replacement_text ?? (args as any).new_content) as string;

      if (oldStr === undefined || oldStr === null) {
        return "Error: Missing required parameter 'oldString' (or 'targetContent') for edit tool.";
      }
      if (newStr === undefined || newStr === null) {
        return "Error: Missing required parameter 'newString' (or 'replacement') for edit tool.";
      }

      const startLine = args.startLine ? Math.max(1, args.startLine as number) : undefined;
      const endLine = args.endLine ? args.endLine as number : undefined;

      const normContent = normalizeForMatching(content);
      const normOldStr = normalizeForMatching(oldStr);

      let updated: string;
      if (startLine !== undefined || endLine !== undefined) {
        const lines = content.split(/\r?\n/);
        const normLines = normContent.split("\n");
        let startIdx = startLine !== undefined ? startLine - 1 : 0;
        let endIdx = endLine !== undefined ? Math.min(lines.length, endLine) : lines.length;

        let targetSubNormContent = normLines.slice(startIdx, endIdx).join("\n");
        if (!targetSubNormContent.includes(normOldStr) && !fuzzyMatch(targetSubNormContent, normOldStr)) {
          const auto = autoLocateTargetContent(oldStr, startLine || 1, endLine || lines.length, lines, normContent, normOldStr);
          if (auto) {
            startIdx = auto.actualStartLine - 1;
            endIdx = auto.actualEndLine;
            targetSubNormContent = auto.normSliceText;
          } else {
            return buildNotFoundError("oldString", oldStr, startLine || 1, endLine || lines.length, lines, normContent, normOldStr);
          }
        }
        const count = targetSubNormContent.split(normOldStr).length - 1;
        if (count > 1) {
          return `Error: Found ${count} matches for oldString in the specified line range. Provide more context or a narrower range.`;
        }

        const subContentStartOffset = normLines.slice(0, startIdx).join("\n").length + (startIdx > 0 ? 1 : 0);
        const matchIndexInNorm = normContent.indexOf(normOldStr, subContentStartOffset);
        
        const normToOrigMap = mapNormToOrigIndices(content, normContent);
        const matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
        const matchOrigEnd = normToOrigMap[matchIndexInNorm + normOldStr.length] ?? -1;

        if (matchOrigStart === -1 || matchOrigEnd === -1) {
          updated = content.replace(oldStr, newStr);
        } else {
          updated = content.slice(0, matchOrigStart) + newStr + content.slice(matchOrigEnd);
        }
      } else {
        if (!normContent.includes(normOldStr)) {
          return buildNotFoundErrorFull("oldString", filePath);
        }

        const count = normContent.split(normOldStr).length - 1;
        if (count > 1) {
          return `Error: Found ${count} matches for oldString. Provide more context to make it unique, or specify startLine/endLine.`;
        }

        const matchIndexInNorm = normContent.indexOf(normOldStr);
        
        const normToOrigMap = mapNormToOrigIndices(content, normContent);
        const matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
        const matchOrigEnd = normToOrigMap[matchIndexInNorm + normOldStr.length] ?? -1;

        if (matchOrigStart === -1 || matchOrigEnd === -1) {
          updated = content.replace(oldStr, newStr);
        } else {
          updated = content.slice(0, matchOrigStart) + newStr + content.slice(matchOrigEnd);
        }
      }

      if (!(await verifyContentFreshness(filePath, expectedHash, true))) {
        return `Error: [LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File "${filePath}" has been modified by another process since it was read.`;
      }
      await fs.writeFile(filePath, updated, "utf-8");
      const writtenContent = await fs.readFile(filePath, "utf-8");
      const normWritten = normalizeForMatching(writtenContent);
      const normReplacement = normalizeForMatching(newStr);
      if (newStr && !normWritten.includes(normReplacement)) {
        await fs.writeFile(filePath, originalContent, "utf-8");
        return `Error: Post-write verification failed (replacement not found after write). Changes rolled back to original. Please retry.`;
      }
      const summary = buildEditSummary(originalContent, updated, filePath);
      
      const syntaxError = await verifySyntax(filePath);
      if (syntaxError) {
        return `Warning: ${syntaxError}. Changes applied to file: ${filePath}\n${summary}`;
      }

      return `File edited: ${filePath}\n${summary}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error editing file: ${message}`;
    } finally {
      release();
    }
  },
};

export const writeToFileTool: Tool = {
  name: "write_to_file",
  description: "Create or overwrite file contents concurrently. REQUIRED: use files array even for one file; single-file invocation is disabled in single and multi modes.",
  parameters: {
    type: "object",
    properties: {
      overwrite: {
        type: "boolean",
        description: "If true, will overwrite an existing file. If false, will error if the file exists.",
      },
      files: {
        type: "array",
        description: "REQUIRED: list of files to write in bulk, including for one file.",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            filePath: {
              type: "string",
              description: "Path to the file to write to",
            },
            content: {
              type: "string",
              description: "The complete content to write to the file",
            },
            overwrite: {
              type: "boolean",
              description: "If true, will overwrite an existing file. If false, will error if the file exists.",
            },
          },
          required: ["filePath", "content"],
        },
      },
    },
    required: ["files"],
  },
  async execute(args, cwd, signal) {
    const { normalizeBatchArg } = await import("../permissions.js");
    const { normalizePath, resolveFilePathFromArgs, isLocalConfigOrSessionPath } = await import("./pathHelpers.js");
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshLogger } = await import("../ssh/sshLogger.js");
    const { sshWriteToolExecute } = await import("../ssh/sshCommands.js");
    if (args?.files !== undefined) {
      const normalized = normalizeBatchArg(args.files);
      if (normalized.length > 0) {
        args.files = normalized;
      }
    }
    if ((!Array.isArray(args.files) || args.files.length === 0) && typeof args?.filePath === "string" && typeof args?.content === "string") {
      // Rescue singular {filePath, content} that bypassed ToolExecutor normalization.
      args.files = [{ filePath: args.filePath, content: args.content, ...(typeof args.overwrite === "boolean" ? { overwrite: args.overwrite } : {}) }];
    }
    if (!Array.isArray(args.files) || args.files.length === 0) {
      return "Error: Single-file write is disabled in both single and multi modes. Always pass files as an array, including for one file: { files: [{ filePath, content, overwrite? }] }.";
    }
    if (args.files.length > 50) return "Error: write_to_file accepts at most 50 files per batch.";
    const { agentLocalStorage } = await import("../agent.js");
    const currentAgent = agentLocalStorage.getStore();
    const sessionId = currentAgent?.sessionId;
    const terminalType = (currentAgent as any)?.terminalType || "cli";
    const seenWriteTargets = new Set<string>();
    for (const file of args.files as Array<Record<string, any>>) {
      const rawPath = file?.filePath ?? file?.TargetFile ?? file?.targetFile ?? file?.target_file ?? file?.path ?? file?.file;
      if (!file || typeof rawPath !== "string" || !rawPath.trim()) {
        return "Error: Every item in files[] must include a non-empty filePath (or supported path alias).";
      }
      const content = file.content ?? file.CodeContent ?? file.codeContent ?? file.text ?? file.fileContent;
      if (typeof content !== "string") {
        return `Error: Every item in files[] must include string content (${rawPath}).`;
      }
      file.filePath = rawPath;
      file.content = content;
      const resolved = normalizePath(path.resolve(cwd, rawPath));
      const duplicateKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seenWriteTargets.has(duplicateKey)) {
        return `Error: Duplicate target in files[]: ${file.filePath}. Each file may appear only once per batch.`;
      }
      seenWriteTargets.add(duplicateKey);
    }
    const writeBoundaryError = validateWorkspaceTargets(
      (args.files as Array<Record<string, any>>).map((file) => String(file.filePath)),
      cwd,
      resolveFilePathFromArgs,
    );
    if (writeBoundaryError) return writeBoundaryError;
    const writePathsToCheck: string[] = [];
    if (args.filePath) writePathsToCheck.push(args.filePath as string);
    if (args.files && Array.isArray(args.files)) {
      for (const f of args.files as any[]) {
        if (f?.filePath) writePathsToCheck.push(f.filePath);
      }
    }
    const writeAutoLockPaths: string[] = [];
    for (const checkPath of [...new Set(writePathsToCheck)]) {
      let lockStatus = checkFileLock(checkPath, sessionId, cwd);
      if (lockStatus.locked) {
        lockStatus = await waitForFileLockRelease(checkPath, cwd, 2500, sessionId);
      }
      if (lockStatus.locked) {
        return `Error: [LOCK_CONFLICT] File "${checkPath}" is locked by session ${lockStatus.owner?.sessionId} (${lockStatus.owner?.terminalType || "another terminal"}). Cannot modify.`;
      }
      if (sessionId) {
        lockFile(checkPath, sessionId, terminalType, 30000, cwd);
        writeAutoLockPaths.push(checkPath);
      }
    }
    const localTargets = (args.files as Array<Record<string, any>>).map((file) => isLocalConfigOrSessionPath(file.filePath));
    if (workspaceMode.isSsh() && localTargets.some(Boolean) && localTargets.some((isLocal) => !isLocal)) {
      return "Error: Mixed local and SSH-remote paths in one write batch are blocked. Split local config/session files from remote workspace files.";
    }
    if (workspaceMode.isSsh() && localTargets.every((isLocal) => !isLocal)) {
      sshLogger.toolUse("write_to_file", "routing write batch to SSH remote", { meta: { files: args.files.length } });
      return await sshWriteToolExecute(args.files as any);
    }

    const files = args.files as Array<{ filePath: string; content: string; overwrite?: boolean }> | undefined;
    if (files && Array.isArray(files)) {
      if (files.length === 0) {
        return "Error: 'files' parameter is empty.";
      }
      const sortedFiles = files.map(file => {
        const raw = file.filePath;
        const resolved = normalizePath(path.resolve(cwd, raw));
        return { ...file, resolvedPath: resolved };
      }).sort((a, b) => a.resolvedPath.localeCompare(b.resolvedPath));

      const releases: (() => void)[] = [];
      const results: string[] = [];
      try {
        for (const file of sortedFiles) {
          releases.push(await fileLockManager.acquire(file.resolvedPath));
        }
        // Release cross-session locks on exit
        if (sessionId) releases.push(() => { for (const p of writeAutoLockPaths) releaseFile(p, sessionId!, cwd); });

        const fileResults = await mapConcurrentOrdered(sortedFiles, 6, async (file): Promise<string> => {
          try {
            // Local session/config paths are routinely revised across Agent turns.
            // Match the single-write path's default while honoring an explicit
            // overwrite=false supplied by the caller.
            const isSessionArtifact = isLocalConfigOrSessionPath(file.filePath);
            const overwrite = !!(
              file.overwrite ??
              (file as any).Overwrite ??
              args.overwrite ??
              (args as any).Overwrite ??
              isSessionArtifact
            );
            const nextContent = (file.content ?? (file as any).CodeContent ?? (file as any).codeContent ?? (file as any).text ?? (file as any).fileContent);
            if (nextContent === undefined || nextContent === null) {
              return `Error: Missing 'content' for file ${file.filePath}`;
            }
            if (!overwrite) {
              try {
                await fs.access(file.resolvedPath);
                return `Error: File already exists and overwrite was set to false for ${file.filePath}`;
              } catch {
                // File does not exist, safe to write
              }
            }
            let previousContent = "";
            let existedBefore = true;
            try {
              previousContent = await fs.readFile(file.resolvedPath, "utf-8");
            } catch {
              existedBefore = false;
            }
            const expectedHash = existedBefore ? computeContentHash(previousContent) : "";
            const summary = buildEditSummary(previousContent, nextContent, file.resolvedPath, existedBefore);
            if (previousContent === nextContent && existedBefore) {
              return summary;
            }
            if (!(await verifyContentFreshness(file.resolvedPath, expectedHash, existedBefore))) {
              return `Error writing file ${file.filePath}: [LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File has been modified by another process since it was read.`;
            }
            await fs.mkdir(path.dirname(file.resolvedPath), { recursive: true });
            await fs.writeFile(file.resolvedPath, nextContent, "utf-8");
            const syntaxError = await verifySyntax(file.resolvedPath);
            const action = existedBefore ? "File written successfully" : "Created file";
            if (syntaxError) {
              return `Warning: ${syntaxError}. ${action}: ${file.filePath}\n${summary}`;
            }
            return `${action}: ${file.filePath}\n${summary}`;
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            return `Error writing file ${file.filePath}: ${message}`;
          }
        });
        results.push(...fileResults);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return `Error in bulk writing files: ${message}`;
      } finally {
        for (const release of releases.reverse()) {
          release();
        }
      }
      return results.join("\n\n");
    }

    const filePath = resolveFilePathFromArgs(args, cwd);
    if (!filePath) {
      return "Error: Missing required parameter 'filePath' or 'files'. Provide the path to the file to write to.";
    }
    const isSessionArtifact = isLocalConfigOrSessionPath(filePath);
    const overwrite = !!(args.overwrite ?? (args as any).Overwrite ?? isSessionArtifact);
    const nextContent = (args.content ?? (args as any).CodeContent ?? (args as any).codeContent ?? (args as any).text ?? (args as any).fileContent) as string | undefined;
    if (nextContent === undefined || nextContent === null) {
      return "Error: Missing required parameter 'content'. Provide the content to write to the file.";
    }
    const release = await fileLockManager.acquire(filePath);
    try {
      if (!overwrite) {
        try {
          await fs.access(filePath);
          return `Error: File already exists and overwrite was set to false.`;
        } catch {
          // File does not exist, safe to write
        }
      }
      let previousContent = "";
      let existedBefore = true;
      try {
        previousContent = await fs.readFile(filePath, "utf-8");
      } catch {
        existedBefore = false;
      }
      const expectedHash = existedBefore ? computeContentHash(previousContent) : "";
      const summary = buildEditSummary(previousContent, nextContent, filePath, existedBefore);
      if (previousContent === nextContent && existedBefore) {
        return summary;
      }

      if (!(await verifyContentFreshness(filePath, expectedHash, existedBefore))) {
        return `Error: [LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File "${filePath}" has been modified by another process since it was read.`;
      }
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, nextContent, "utf-8");
      const syntaxError = await verifySyntax(filePath);
      const action = existedBefore ? "File written successfully" : "Created file";
      if (syntaxError) {
        return `Warning: ${syntaxError}. ${action}: ${filePath}\n${summary}`;
      }
      return `${action}: ${filePath}\n${summary}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error writing file: ${message}`;
    } finally {
      release();
    }
  },
};

export const replaceFileContentTool: Tool = {
  name: "replace_file_content",
  description: "Batch-edit contiguous file blocks. Use the 'edits' array even when modifying one file (singular {filePath,targetContent,replacementContent} shapes are auto-wrapped). startLine/endLine are optional: omit them to search the whole file.",
  parameters: {
    type: "object",
    properties: {


      edits: {
        type: "array",
        description: "REQUIRED batch list of replacements, including when changing only one file.",
        minItems: 1,
        maxItems: 100,
        items: {
          type: "object",
          properties: {
            filePath: {
              type: "string",
              description: "Path to the file to edit",
            },
            targetContent: {
              type: "string",
              description: "Exact target content to replace",
            },
            replacementContent: {
              type: "string",
              description: "Replacement content",
            },
            startLine: {
              type: "number",
                description: "Optional start line number (1-indexed). Omit to search the whole file.",
            },
            endLine: {
              type: "number",
                description: "Optional end line number (1-indexed). Omit to search the whole file.",
            },
            allowMultiple: {
              type: "boolean",
              description: "Allow multiple replacements within range",
            },

          },
          required: ["filePath", "targetContent", "replacementContent"],
        },
      },
    },
    required: ["edits"],
  },
  async execute(args, cwd, signal) {
    const { normalizeBatchArg } = await import("../permissions.js");
    const { normalizePath, resolveFilePathFromArgs, isLocalConfigOrSessionPath } = await import("./pathHelpers.js");
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshLogger } = await import("../ssh/sshLogger.js");
    const { sshEditToolExecute } = await import("../ssh/sshCommands.js");
    if (args?.edits !== undefined) {
      const normalized = normalizeBatchArg(args.edits);
      if (normalized.length > 0) {
        args.edits = normalized;
      }
    }
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      // Rescue singular {filePath, targetContent, replacementContent} that
      // bypassed ToolExecutor normalization (direct tool/MCP calls).
      const fp = args?.filePath ?? args?.path ?? args?.file;
      const target = args?.targetContent ?? args?.oldString ?? args?.target;
      const replacement = args?.replacementContent ?? args?.newString ?? args?.replacement;
      if (typeof fp === "string" && typeof target === "string" && typeof replacement === "string") {
        args.edits = [{
          filePath: fp,
          targetContent: target,
          replacementContent: replacement,
          ...(typeof args.startLine === "number" ? { startLine: args.startLine } : {}),
          ...(typeof args.endLine === "number" ? { endLine: args.endLine } : {}),
          ...(typeof args.allowMultiple === "boolean" ? { allowMultiple: args.allowMultiple } : {}),
        }];
      }
    }
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      return "Error: Single-edit replacement is disabled in both single and multi modes. Always pass edits as an array, including for one edit: { edits: [{ filePath, targetContent, replacementContent, startLine, endLine }] }.";
    }
    const { agentLocalStorage } = await import("../agent.js");
    const currentAgent = agentLocalStorage.getStore();
    const sessionId = currentAgent?.sessionId;
    const terminalType = (currentAgent as any)?.terminalType || "cli";
    const replacePathsToCheck: string[] = [];
    if (args.filePath) replacePathsToCheck.push(args.filePath as string);
    if (args.edits && Array.isArray(args.edits)) {
      for (const e of args.edits as any[]) {
        if (e?.filePath) replacePathsToCheck.push(e.filePath);
      }
    }
    const replaceAutoLockPaths: string[] = [];
    for (const checkPath of [...new Set(replacePathsToCheck)]) {
      let lockStatus = checkFileLock(checkPath, sessionId, cwd);
      if (lockStatus.locked) {
        lockStatus = await waitForFileLockRelease(checkPath, cwd, 2500, sessionId);
      }
      if (lockStatus.locked) {
        return `Error: [LOCK_CONFLICT] File "${checkPath}" is locked by session ${lockStatus.owner?.sessionId} (${lockStatus.owner?.terminalType || "another terminal"}). Cannot modify.`;
      }
      if (sessionId) {
        lockFile(checkPath, sessionId, terminalType, 30000, cwd);
        replaceAutoLockPaths.push(checkPath);
      }
    }
    const rawEdits = (args.edits || (args as any).Edits) as any[] | undefined;
    if (!rawEdits || !Array.isArray(rawEdits) || rawEdits.length === 0) {
      return "Error: replace_file_content requires a non-empty edits[] batch.";
    }
    const editPaths = rawEdits.map((edit) => String(edit?.filePath || edit?.TargetFile || edit?.targetFile || edit?.target_file || edit?.path || edit?.file || ""));
    if (editPaths.some((editPath) => !editPath.trim())) {
      return "Error: Every edits[] entry must provide a non-empty filePath.";
    }
    const replaceBoundaryError = validateWorkspaceTargets(editPaths, cwd, resolveFilePathFromArgs);
    if (replaceBoundaryError) return replaceBoundaryError;
    const localTargets = editPaths.map((editPath) => isLocalConfigOrSessionPath(editPath));
    if (workspaceMode.isSsh() && localTargets.some(Boolean) && localTargets.some((isLocal) => !isLocal)) {
      return "Error: Mixed local and SSH-remote paths in one replace batch are blocked. Split local config/session edits from remote workspace edits.";
    }
    const targetPath = editPaths[0];
    if (workspaceMode.isSsh() && localTargets.every((isLocal) => !isLocal)) {
      sshLogger.toolUse("replace_file_content", "routing replace batch to SSH remote", { meta: { files: rawEdits.length } });
      const results = await mapConcurrentOrdered(rawEdits, 6, async (edit) => {
        const editPath = String(edit.filePath || edit.TargetFile || edit.targetFile || edit.target_file || edit.path || edit.file || "");
        const targetContent = (edit.targetContent ?? edit.TargetContent ?? edit.target_content ?? edit.oldString ?? edit.old_string ?? edit.oldText ?? edit.old_text ?? edit.search ?? edit.target) as string;
        const replacementContent = (edit.replacementContent ?? edit.ReplacementContent ?? edit.replacement_content ?? edit.newString ?? edit.new_string ?? edit.newText ?? edit.new_text ?? edit.replacement ?? edit.Replacement ?? edit.replace ?? edit.replacement_text ?? edit.new_content) as string;
        if (targetContent === undefined || replacementContent === undefined) {
          return `Error: Missing targetContent or replacementContent for SSH replace_file_content on ${editPath}`;
        }
        return await sshEditToolExecute(editPath, targetContent, replacementContent);
      });
      return results.join("\n");
    }

    const edits = args.edits as Array<{ filePath: string; targetContent: string; replacementContent: string; startLine: number; endLine: number; allowMultiple?: boolean; AllowMultiple?: boolean }> | undefined;
    if (edits && Array.isArray(edits)) {
      if (edits.length === 0) {
        return "Error: 'edits' parameter is empty.";
      }
      const sortedEdits = edits.map(edit => {
        const raw = edit.filePath;
        const resolved = normalizePath(path.resolve(cwd, raw));
        return { ...edit, resolvedPath: resolved };
      }).sort((a, b) => a.resolvedPath.localeCompare(b.resolvedPath));

      const releases: (() => void)[] = [];
      const results: string[] = [];
      try {
        const uniquePaths = Array.from(new Set(sortedEdits.map(e => e.resolvedPath))).sort();
        for (const p of uniquePaths) {
          releases.push(await fileLockManager.acquire(p));
        }
        // Release cross-session locks on exit
        if (sessionId) releases.push(() => { for (const p of replaceAutoLockPaths) releaseFile(p, sessionId!, cwd); });

        const editsByFile = new Map<string, typeof sortedEdits>();
        for (const edit of sortedEdits) {
          const list = editsByFile.get(edit.resolvedPath) || [];
          list.push(edit);
          editsByFile.set(edit.resolvedPath, list);
        }

        const fileResults = await mapConcurrentOrdered(Array.from(editsByFile.entries()), 6, async ([filePath, fileEdits]): Promise<string> => {
          try {
            let content = await fs.readFile(filePath, "utf-8");
            const expectedHash = computeContentHash(content);
            const sortedFileEdits = [...fileEdits].sort((a, b) => b.startLine - a.startLine);
            let lines = content.split(/\r?\n/);
            const originalEnding = content.includes("\r\n") ? "\r\n" : "\n";

            for (const edit of sortedFileEdits) {
               const targetContent = (edit.targetContent ?? (edit as any).TargetContent ?? (edit as any).target_content ?? (edit as any).oldString ?? (edit as any).old_string ?? (edit as any).oldText ?? (edit as any).old_text ?? (edit as any).search ?? (edit as any).target) as string;
               const replacementContent = (edit.replacementContent ?? (edit as any).ReplacementContent ?? (edit as any).replacement_content ?? (edit as any).newString ?? (edit as any).new_string ?? (edit as any).newText ?? (edit as any).new_text ?? (edit as any).replacement ?? (edit as any).Replacement ?? (edit as any).replace ?? (edit as any).replacement_text ?? (edit as any).new_content) as string;

               if (targetContent === undefined || targetContent === null || targetContent === "") {
                 throw new Error(`targetContent cannot be empty for ${edit.filePath}`);
               }
               if (replacementContent === undefined || replacementContent === null) {
                 throw new Error(`Missing required parameter 'replacementContent' for ${edit.filePath}`);
               }

               // startLine/endLine are optional: when omitted (or non-finite),
               // search the whole file and let autoLocateTargetContent narrow
               // the range instead of failing with a NaN range error.
               const hasStart = typeof edit.startLine === "number" && Number.isFinite(edit.startLine);
               const hasEnd = typeof edit.endLine === "number" && Number.isFinite(edit.endLine);
               let startLine = hasStart ? Math.max(1, Number(edit.startLine)) : 1;
               let endLine = hasEnd ? Math.max(startLine, Number(edit.endLine)) : lines.length;
               const allowMultiple = !!(edit.allowMultiple ?? edit.AllowMultiple);

               if (startLine < 1 || startLine > lines.length || endLine < startLine || endLine > lines.length) {
                 throw new Error(`Invalid line range [${startLine}, ${endLine}]. File has ${lines.length} lines.`);
               }

               let sliceOfLines = lines.slice(startLine - 1, endLine);
               let sliceText = sliceOfLines.join("\n");
               let normSliceText = normalizeForMatching(sliceText);
               const normTargetContent = normalizeForMatching(targetContent);

               if (!normSliceText.includes(normTargetContent) && !fuzzyMatch(normSliceText, normTargetContent)) {
                 const normFull = normalizeForMatching(content);
                 const auto = autoLocateTargetContent(targetContent, startLine, endLine, lines, normFull, normTargetContent);
                 if (auto) {
                   sliceText = auto.sliceText;
                   normSliceText = auto.normSliceText;
                   startLine = auto.actualStartLine;
                   endLine = auto.actualEndLine;
                 } else {
                   throw new Error(`targetContent not found in specified line range [${startLine}, ${endLine}] (matching normalized content)`);
                 }
               }

               const occurrences = countOccurrences(normSliceText, normTargetContent);
               if (occurrences > 1 && !allowMultiple) {
                 throw new Error(`Multiple occurrences of targetContent found in line range [${startLine}, ${endLine}] (matching normalized content). Set allowMultiple to true.`);
               }

               let replacedSlice: string;
               if (occurrences > 1 && allowMultiple) {
                 const matchIndices: number[] = [];
                 let pos = normSliceText.indexOf(normTargetContent);
                 while (pos !== -1) {
                   matchIndices.push(pos);
                   pos = normSliceText.indexOf(normTargetContent, pos + normTargetContent.length);
                 }

                 const normToOrigMap = mapNormToOrigIndices(sliceText, normSliceText);
                 let tempSlice = sliceText;
                 for (let i = matchIndices.length - 1; i >= 0; i--) {
                   const mIdx = matchIndices[i];
                   const origStart = normToOrigMap[mIdx] ?? -1;
                   const origEnd = normToOrigMap[mIdx + normTargetContent.length] ?? -1;
                   if (origStart !== -1 && origEnd !== -1) {
                     tempSlice = tempSlice.slice(0, origStart) + replacementContent + tempSlice.slice(origEnd);
                   }
                 }
                 replacedSlice = tempSlice;
               } else {
                 const matchIndexInNorm = normSliceText.indexOf(normTargetContent);
                 const normToOrigMap = mapNormToOrigIndices(sliceText, normSliceText);
                 const matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
                 const matchOrigEnd = normToOrigMap[matchIndexInNorm + normTargetContent.length] ?? -1;

                 if (matchOrigStart === -1 || matchOrigEnd === -1) {
                   replacedSlice = replacementContent;
                 } else {
                   replacedSlice = sliceText.slice(0, matchOrigStart) + replacementContent + sliceText.slice(matchOrigEnd);
                 }
               }

               lines = [
                 ...lines.slice(0, startLine - 1),
                 ...replacedSlice.split(/\r?\n/),
                 ...lines.slice(endLine),
               ];
            }

            const nextContent = lines.join(originalEnding);
            const summary = buildEditSummary(content, nextContent, filePath);
            if (content === nextContent) return summary;
            if (!(await verifyContentFreshness(filePath, expectedHash, true))) {
              throw new Error(`[LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File "${filePath}" has been modified by another process since it was read.`);
            }
            await fs.writeFile(filePath, nextContent, "utf-8");
            const syntaxError = await verifySyntax(filePath);
            return syntaxError
              ? `Warning: ${syntaxError}. File updated: ${fileEdits[0].filePath}\n${summary}`
              : `File updated successfully: ${fileEdits[0].filePath}\n${summary}`;
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            return `Error in replacing content for ${filePath}: ${message}`;
          }
        });
        results.push(...fileResults);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return `Error in bulk replacing: ${message}`;
      } finally {
        for (const release of releases.reverse()) {
          release();
        }
      }
      return results.join("\n\n");
    }

    const filePath = resolveFilePathFromArgs(args, cwd);
    if (!filePath) {
      return "Error: Missing required parameter 'filePath' or 'edits'. Provide the path to the file to edit.";
    }
    const targetContent = (args.targetContent ?? args.TargetContent ?? (args as any).target_content ?? args.oldString ?? (args as any).old_string ?? (args as any).oldText ?? (args as any).old_text ?? (args as any).search ?? (args as any).target) as string;
    const replacementContent = (args.replacementContent ?? args.ReplacementContent ?? (args as any).replacement_content ?? args.newString ?? (args as any).new_string ?? (args as any).newText ?? (args as any).new_text ?? args.replacement ?? (args as any).Replacement ?? (args as any).replace ?? (args as any).replacement_text ?? (args as any).new_content) as string;
    let startLine = Math.max(1, Number(args.startLine ?? args.StartLine ?? 0));
    let endLine = Math.max(startLine, Number(args.endLine ?? args.EndLine ?? 0));
    const allowMultiple = !!(args.allowMultiple ?? args.AllowMultiple);

    if (targetContent === undefined || targetContent === null || targetContent === "") {
      return "Error: targetContent cannot be empty.";
    }
    if (replacementContent === undefined || replacementContent === null) {
      return "Error: Missing required parameter 'replacementContent' (or 'replacement' / 'newString').";
    }

    const release = await fileLockManager.acquire(filePath);
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const expectedHash = computeContentHash(content);
      const lines = content.split(/\r?\n/);
      
      if (startLine < 1 || startLine > lines.length || endLine < startLine || endLine > lines.length) {
        return `Error: Invalid line range [${startLine}, ${endLine}]. File has ${lines.length} lines.`;
      }

      let sliceOfLines = lines.slice(startLine - 1, endLine);
      let sliceText = sliceOfLines.join("\n");
      let normSliceText = normalizeForMatching(sliceText);
      const normTargetContent = normalizeForMatching(targetContent);

      if (!normSliceText.includes(normTargetContent) && !fuzzyMatch(normSliceText, normTargetContent)) {
        const normFullContent = normalizeForMatching(content);
        const auto = autoLocateTargetContent(targetContent, startLine, endLine, lines, normFullContent, normTargetContent);
        if (auto) {
          sliceText = auto.sliceText;
          normSliceText = auto.normSliceText;
          startLine = auto.actualStartLine;
          endLine = auto.actualEndLine;
        } else {
          return buildNotFoundError("targetContent", targetContent, startLine, endLine, lines, normFullContent, normTargetContent);
        }
      }

      const occurrences = countOccurrences(normSliceText, normTargetContent);
      if (occurrences > 1 && !allowMultiple) {
        return `Error: Multiple occurrences of targetContent found in specified line range [${startLine}, ${endLine}] (matching normalized content). Set 'allowMultiple' to true if you want to replace all occurrences, or use a more specific targetContent/narrower line range.`;
      }

      let replacedSlice: string;
      if (occurrences > 1 && allowMultiple) {
        const matchIndices: number[] = [];
        let pos = normSliceText.indexOf(normTargetContent);
        while (pos !== -1) {
          matchIndices.push(pos);
          pos = normSliceText.indexOf(normTargetContent, pos + normTargetContent.length);
        }

        const normToOrigMap = mapNormToOrigIndices(sliceText, normSliceText);
        let tempSlice = sliceText;
        for (let i = matchIndices.length - 1; i >= 0; i--) {
          const mIdx = matchIndices[i];
          const origStart = normToOrigMap[mIdx] ?? -1;
          const origEnd = normToOrigMap[mIdx + normTargetContent.length] ?? -1;
          if (origStart !== -1 && origEnd !== -1) {
            tempSlice = tempSlice.slice(0, origStart) + replacementContent + tempSlice.slice(origEnd);
          }
        }
        replacedSlice = tempSlice;
      } else {
        const matchIndexInNorm = normSliceText.indexOf(normTargetContent);
        const normToOrigMap = mapNormToOrigIndices(sliceText, normSliceText);
        const matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
        const matchOrigEnd = normToOrigMap[matchIndexInNorm + normTargetContent.length] ?? -1;

        if (matchOrigStart === -1 || matchOrigEnd === -1) {
          replacedSlice = replacementContent;
        } else {
          replacedSlice = sliceText.slice(0, matchOrigStart) + replacementContent + sliceText.slice(matchOrigEnd);
        }
      }

      const newLines = [
        ...lines.slice(0, startLine - 1),
        ...replacedSlice.split(/\r?\n/),
        ...lines.slice(endLine),
      ];

      const originalEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const nextContent = newLines.join(originalEnding);
      const summary = buildEditSummary(content, nextContent, filePath);
      if (content === nextContent) {
        return summary;
      }
      if (!(await verifyContentFreshness(filePath, expectedHash, true))) {
        return `Error: [LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File "${filePath}" has been modified by another process since it was read.`;
      }
      await fs.writeFile(filePath, nextContent, "utf-8");

      const writtenContent = await fs.readFile(filePath, "utf-8");
      const normWritten = normalizeForMatching(writtenContent);
      const normReplacement = normalizeForMatching(replacementContent);
      if (replacementContent && !normWritten.includes(normReplacement)) {
        await fs.writeFile(filePath, content, "utf-8");
        return `Error: Post-write verification failed (replacement not found after write). Changes rolled back to original. Please retry.`;
      }

      const syntaxError = await verifySyntax(filePath);
      if (syntaxError) {
        return `Warning: ${syntaxError}. File updated: ${filePath}\n${summary}`;
      }

      return `File updated successfully: ${filePath}\n${summary}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error replacing file content: ${message}`;
    } finally {
      release();
    }
  },
};

export const multiReplaceFileContentTool: Tool = {
  name: "multi_replace_file_content",
  description: "Perform multiple non-contiguous edits in a file. PREFER 'files' array to batch multi-chunk edits across files in ONE call (singular {filePath,chunks} shapes are auto-wrapped). Chunk startLine/endLine are optional: omit them to search the whole file.",
  parameters: {
    type: "object",
    properties: {

      files: {
        type: "array",
        description: "REQUIRED batch list of files to edit, including when editing only one file.",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            filePath: {
              type: "string",
              description: "Path to the file to edit",
            },
            chunks: {
              type: "array",
              description: "List of replacement chunks to apply",
              items: {
                type: "object",
                properties: {
                  targetContent: {
                    type: "string",
                    description: "The exact content to replace",
                  },
                  replacementContent: {
                    type: "string",
                    description: "The replacement content",
                  },
                  startLine: {
                    type: "number",
                      description: "Optional start line number of the block to replace (1-indexed). Omit to search the whole file.",
                  },
                  endLine: {
                    type: "number",
                      description: "Optional end line number of the block to replace (1-indexed). Omit to search the whole file.",
                  },
                  allowMultiple: {
                    type: "boolean",
                    description: "If true, allow multiple occurrences of targetContent within the line range to be replaced. Default is false.",
                  },

                },
                  required: ["targetContent", "replacementContent"],
              },
            },
          },
          required: ["filePath", "chunks"],
        },
      },
    },
    required: ["files"],
  },
  async execute(args, cwd, signal) {
    const { normalizeBatchArg } = await import("../permissions.js");
    const { normalizePath, resolveFilePathFromArgs, isLocalConfigOrSessionPath } = await import("./pathHelpers.js");
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshLogger } = await import("../ssh/sshLogger.js");
    const { sshMultiEditToolExecute } = await import("../ssh/sshCommands.js");
    if (args?.files !== undefined) {
      const normalized = normalizeBatchArg(args.files);
      if (normalized.length > 0) {
        args.files = normalized;
      }
    }
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      // Rescue singular {filePath, chunks} that bypassed ToolExecutor normalization.
      const fp = args?.filePath ?? args?.path ?? args?.file;
      const chunks = args?.chunks ?? args?.Chunks ?? args?.replacements;
      if (typeof fp === "string" && chunks !== undefined) {
        args.files = [{ filePath: fp, chunks }];
      }
    }
    if (!Array.isArray(args.files) || args.files.length === 0) {
      return "Error: Single-file multi-replacement is disabled in both single and multi modes. Always pass files as an array, including for one file: { files: [{ filePath, chunks: [...] }] }.";
    }
    if (args.files.length > 50) return "Error: multi_replace_file_content accepts at most 50 files per batch.";
    const seenMultiReplaceTargets = new Set<string>();
    for (const file of args.files as Array<Record<string, any>>) {
      const rawPath = file?.filePath ?? file?.TargetFile ?? file?.targetFile ?? file?.target_file ?? file?.path ?? file?.file;
      if (!file || typeof rawPath !== "string" || !rawPath.trim()) {
        return "Error: Every files[] item must include filePath (or a supported path alias).";
      }
      let rawChunks: any = file.chunks ?? file.Chunks ?? file.ReplacementChunks ?? file.replacementChunks ?? file.replacements;
      if (typeof rawChunks === "string") {
        try { rawChunks = JSON.parse(rawChunks); }
        catch (err: any) { return `Error: Invalid chunks JSON for ${rawPath}: ${err.message}`; }
      }
      if (!Array.isArray(rawChunks)) rawChunks = rawChunks ? [rawChunks] : [];
      if (rawChunks.length === 0) return `Error: Every files[] item must include a non-empty chunks array (${rawPath}).`;
      file.filePath = rawPath;
      file.chunks = rawChunks;
      const resolved = normalizePath(path.resolve(cwd, rawPath));
      const duplicateKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seenMultiReplaceTargets.has(duplicateKey)) return `Error: Duplicate file in one batch: ${file.filePath}. Combine its chunks in one files[] entry.`;
      seenMultiReplaceTargets.add(duplicateKey);
    }
    const { agentLocalStorage } = await import("../agent.js");
    const currentAgent = agentLocalStorage.getStore();
    const sessionId = currentAgent?.sessionId;
    const terminalType = (currentAgent as any)?.terminalType || "cli";
    const rawFiles = args.files as any[];
    const targetPaths = rawFiles.map((file: any) => String(file?.filePath || ""));
    const multiReplaceBoundaryError = validateWorkspaceTargets(targetPaths, cwd, resolveFilePathFromArgs);
    if (multiReplaceBoundaryError) return multiReplaceBoundaryError;
    const localTargets = targetPaths.map((filePath) => isLocalConfigOrSessionPath(filePath));
    if (workspaceMode.isSsh() && localTargets.some(Boolean) && localTargets.some((isLocal) => !isLocal)) {
      return "Error: Mixed local and SSH-remote paths in one multi-replace batch are blocked. Split local config/session files from remote workspace files.";
    }
    const targetPath = targetPaths[0];
    if (workspaceMode.isSsh() && localTargets.every((isLocal) => !isLocal)) {
      sshLogger.toolUse("multi_replace_file_content", "routing multi-replace batch to SSH remote", { meta: { files: rawFiles.length } });
      const identities = rawFiles.map((file: any) => {
        const resolved = normalizePath(path.resolve(cwd, file.filePath));
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
      });
      const identityCounts = new Map<string, number>();
      for (const identity of identities) if (identity) identityCounts.set(identity, (identityCounts.get(identity) || 0) + 1);
      const sshResults = await mapConcurrentOrdered(rawFiles, 6, async (file: any, index: number): Promise<string> => {
        const filePath = file.filePath as string;
        const rawChunks = file.chunks || [];
        if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
          return `Error: Missing chunks for SSH multi_replace_file_content for ${filePath}`;
        }
        if ((identityCounts.get(identities[index]) || 0) > 1) {
          return `Error: Duplicate file in SSH multi-replace batch: ${filePath}. Each file may appear only once per batch.`;
        }
        const normalizedChunks = rawChunks.map((c: any) => ({
          targetContent: c.targetContent ?? c.TargetContent ?? c.target_content ?? c.oldString ?? c.old_string ?? c.oldText ?? c.old_text ?? "",
          replacementContent: c.replacementContent ?? c.ReplacementContent ?? c.replacement_content ?? c.newString ?? c.new_string ?? c.newText ?? c.new_text ?? "",
        }));
        return await sshMultiEditToolExecute(filePath, normalizedChunks);
      });
      return sshResults.join("\n\n");
    }

    const multiReplaceLockPaths = Array.from(new Set((args.files as any[]).map((file) => normalizePath(path.resolve(cwd, file.filePath))))).sort();
    const acquiredCrossSessionLocks: string[] = [];
    for (const lockedPath of multiReplaceLockPaths) {
      let lockStatus = checkFileLock(lockedPath, sessionId, cwd);
      if (lockStatus.locked) {
        lockStatus = await waitForFileLockRelease(lockedPath, cwd, 2500, sessionId);
      }
      if (lockStatus.locked) {
        if (sessionId) {
          for (const acquiredPath of acquiredCrossSessionLocks) releaseFile(acquiredPath, sessionId, cwd);
        }
        return `Error: [LOCK_CONFLICT] File "${lockedPath}" is locked by session ${lockStatus.owner?.sessionId} (${lockStatus.owner?.terminalType || "another terminal"}). Cannot modify.`;
      }
      if (sessionId) {
        lockFile(lockedPath, sessionId, terminalType, 30000, cwd);
        acquiredCrossSessionLocks.push(lockedPath);
      }
    }
    const targetMultiReplacePath = multiReplaceLockPaths[0];
    interface Chunk {
      targetContent: string;
      replacementContent: string;
      startLine: number;
      endLine: number;
      allowMultiple?: boolean;
      AllowMultiple?: boolean;
    }
    interface ResolvedChunk {
      originalChunk: Chunk;
      actualStartLine: number;
      actualEndLine: number;
      matchOrigStart: number;
      matchOrigEnd: number;
      minSliceText: string;
    }

    const files = args.files as Array<{ filePath: string; chunks: Chunk[] }> | undefined;
    if (files && Array.isArray(files)) {
      if (files.length === 0) {
        return "Error: 'files' parameter is empty.";
      }
      const sortedFiles = files.map(file => {
        const raw = file.filePath;
        const resolved = normalizePath(path.resolve(cwd, raw));
        return { ...file, resolvedPath: resolved };
      }).sort((a, b) => a.resolvedPath.localeCompare(b.resolvedPath));

      const releases: (() => void)[] = [];
      const results: string[] = [];
      try {
        for (const file of sortedFiles) {
          releases.push(await fileLockManager.acquire(file.resolvedPath));
        }
        // Release every cross-session lock acquired for this batch.
        if (sessionId && acquiredCrossSessionLocks.length > 0) {
          releases.push(() => { for (const lockedPath of acquiredCrossSessionLocks) releaseFile(lockedPath, sessionId!, cwd); });
        }

        const fileResults = await mapConcurrentOrdered(sortedFiles, 6, async (file): Promise<string> => {
          try {
            let rawChunks: any = file.chunks || (file as any).ReplacementChunks || (file as any).replacementChunks || (file as any).replacements || [];
            if (typeof rawChunks === "string") {
              try {
                rawChunks = JSON.parse(rawChunks);
              } catch (err: any) {
                throw new Error(`Invalid chunks JSON: ${err.message}`);
              }
            }
            if (!Array.isArray(rawChunks)) rawChunks = rawChunks ? [rawChunks] : [];
            const chunks: Chunk[] = [];
            for (const c of rawChunks as any[]) {
              if (!c || typeof c !== "object") {
                throw new Error("Invalid chunk element: expected an object.");
              }
              const targetContent = c.targetContent ?? c.TargetContent ?? c.target_content ?? c.oldContent ?? c.oldString ?? c.old_string ?? c.oldText ?? c.old_text ?? c.originalContent ?? c.search ?? c.target;
              const replacementContent = c.replacementContent ?? c.ReplacementContent ?? c.replacement_content ?? c.newContent ?? c.newString ?? c.new_string ?? c.newText ?? c.new_text ?? c.replacement ?? c.Replacement ?? c.updatedContent ?? c.replace ?? c.replacement_text ?? c.new_content;
              if (typeof targetContent !== "string") {
                throw new Error(`Missing or invalid 'targetContent' in chunk.`);
              }
              if (typeof replacementContent !== "string") {
                throw new Error(`Missing or invalid 'replacementContent' in chunk.`);
              }
              if (!targetContent) {
                throw new Error("targetContent in chunk cannot be empty.");
              }
              // startLine/endLine are optional: when omitted (or non-finite),
              // default to the whole file and let autoLocateTargetContent
              // narrow the range instead of failing.
              const startLineVal = c.startLine ?? c.StartLine ?? c.start_line;
              const endLineVal = c.endLine ?? c.EndLine ?? c.end_line;
              const slRaw = startLineVal === undefined || startLineVal === null ? NaN : Number(startLineVal);
              const elRaw = endLineVal === undefined || endLineVal === null ? NaN : Number(endLineVal);
              const sl = Number.isFinite(slRaw) ? slRaw : 1;
              const el = Number.isFinite(elRaw) ? elRaw : Number.MAX_SAFE_INTEGER;
              const allowMultiple = !!(c.allowMultiple ?? c.AllowMultiple);
              chunks.push({
                targetContent,
                replacementContent,
                startLine: sl,
                endLine: el,
                allowMultiple,
              });
            }

            if (chunks.length === 0) {
              throw new Error("No chunks provided or invalid format.");
            }

            let content = await fs.readFile(file.resolvedPath, "utf-8");
            const expectedHash = computeContentHash(content);
            const originalEnding = content.includes("\r\n") ? "\r\n" : "\n";
            let lines = content.split(/\r?\n/);

            const resolvedChunks: ResolvedChunk[] = [];
            for (const chunk of chunks) {
              let { startLine, endLine } = chunk;
              const { targetContent, replacementContent, allowMultiple } = chunk;
              if (startLine < 1 || startLine > lines.length || endLine < startLine || endLine > lines.length) {
                throw new Error(`Invalid line range [${startLine}, ${endLine}] in chunk. File has ${lines.length} lines.`);
              }

              let sliceOfLines = lines.slice(startLine - 1, endLine);
              let sliceText = sliceOfLines.join("\n");
              let normSliceText = normalizeForMatching(sliceText);
              const normTargetContent = normalizeForMatching(targetContent);

              if (!normSliceText.includes(normTargetContent) && !fuzzyMatch(normSliceText, normTargetContent)) {
                const normFullContent = normalizeForMatching(content);
                const auto = autoLocateTargetContent(targetContent, startLine, endLine, lines, normFullContent, normTargetContent);
                if (auto) {
                  sliceText = auto.sliceText;
                  normSliceText = auto.normSliceText;
                  startLine = auto.actualStartLine;
                  endLine = auto.actualEndLine;
                } else {
                  throw new Error(`targetContent not found in specified line range [${startLine}, ${endLine}] for a chunk.`);
                }
              }

              const occurrences = countOccurrences(normSliceText, normTargetContent);
              if (occurrences > 1 && !allowMultiple) {
                throw new Error(`Multiple occurrences of targetContent found in line range [${startLine}, ${endLine}] for a chunk. Set 'allowMultiple' to true.`);
              }

              const matchIndexInNorm = normSliceText.indexOf(normTargetContent);
              let actualStartLine = startLine;
              let actualEndLine = endLine;
              let matchOrigStart = -1;
              let matchOrigEnd = -1;
              let minSliceText = sliceText;

              if (matchIndexInNorm !== -1) {
                const normToOrigMap = mapNormToOrigIndices(sliceText, normSliceText);

                if (occurrences > 1) {
                   const firstMatchIdx = normSliceText.indexOf(normTargetContent);
                   const lastMatchIdx = normSliceText.lastIndexOf(normTargetContent);
                   
                   const firstOrigStart = normToOrigMap[firstMatchIdx] ?? -1;
                   const lastOrigEnd = normToOrigMap[lastMatchIdx + normTargetContent.length] ?? -1;
                   
                   if (firstOrigStart !== -1 && lastOrigEnd !== -1) {
                     const startLineOffset = sliceText.slice(0, firstOrigStart).split("\n").length - 1;
                     actualStartLine = startLine + startLineOffset;

                     const endLineOffset = sliceText.slice(0, lastOrigEnd).split("\n").length - 1;
                     actualEndLine = startLine + endLineOffset;

                     const minSliceOfLines = lines.slice(actualStartLine - 1, actualEndLine);
                     minSliceText = minSliceOfLines.join("\n");
                   }
                } else {
                  matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
                  matchOrigEnd = normToOrigMap[matchIndexInNorm + normTargetContent.length] ?? -1;

                  if (matchOrigStart !== -1 && matchOrigEnd !== -1) {
                    const startLineOffset = sliceText.slice(0, matchOrigStart).split("\n").length - 1;
                    actualStartLine = startLine + startLineOffset;

                    const endLineOffset = sliceText.slice(0, matchOrigEnd).split("\n").length - 1;
                    actualEndLine = startLine + endLineOffset;

                    const minSliceOfLines = lines.slice(actualStartLine - 1, actualEndLine);
                    minSliceText = minSliceOfLines.join("\n");

                    const normMinSliceText = normalizeForMatching(minSliceText);
                    const matchIndexInMinNorm = normMinSliceText.indexOf(normTargetContent);
                    if (matchIndexInMinNorm !== -1) {
                      const minNormToOrigMap = mapNormToOrigIndices(minSliceText, normMinSliceText);
                      matchOrigStart = minNormToOrigMap[matchIndexInMinNorm] ?? -1;
                      matchOrigEnd = minNormToOrigMap[matchIndexInMinNorm + normTargetContent.length] ?? -1;
                    } else {
                      matchOrigStart = -1;
                      matchOrigEnd = -1;
                    }
                  }
                }
              }

              resolvedChunks.push({
                originalChunk: chunk,
                actualStartLine,
                actualEndLine,
                matchOrigStart,
                matchOrigEnd,
                minSliceText,
              });
            }

            const sortedForOverlapCheck = [...resolvedChunks].sort((a, b) => a.actualStartLine - b.actualStartLine);
            for (let i = 0; i < sortedForOverlapCheck.length - 1; i++) {
              const current = sortedForOverlapCheck[i];
              const next = sortedForOverlapCheck[i + 1];
              if (current.actualEndLine >= next.actualStartLine) {
                throw new Error(`Overlapping line ranges detected between chunks: [${current.originalChunk.startLine}, ${current.originalChunk.endLine}] and [${next.originalChunk.startLine}, ${next.originalChunk.endLine}].`);
              }
            }

            const sortedChunks = [...resolvedChunks].sort((a, b) => b.actualStartLine - a.actualStartLine);
            for (const resolved of sortedChunks) {
              const { originalChunk, matchOrigStart, matchOrigEnd, minSliceText, actualStartLine, actualEndLine } = resolved;
              const { targetContent, replacementContent, allowMultiple } = originalChunk;

              let replacedSlice: string;
              const normMinSliceText = normalizeForMatching(minSliceText);
              const normTargetContent = normalizeForMatching(targetContent);
              const chunkOccurrences = countOccurrences(normMinSliceText, normTargetContent);

              if (chunkOccurrences > 1 && allowMultiple) {
                const matchIndices: number[] = [];
                let pos = normMinSliceText.indexOf(normTargetContent);
                while (pos !== -1) {
                  matchIndices.push(pos);
                  pos = normMinSliceText.indexOf(normTargetContent, pos + normTargetContent.length);
                }

                const minNormToOrigMap = mapNormToOrigIndices(minSliceText, normMinSliceText);
                let tempSlice = minSliceText;
                for (let i = matchIndices.length - 1; i >= 0; i--) {
                  const mIdx = matchIndices[i];
                  const origStart = minNormToOrigMap[mIdx] ?? -1;
                  const origEnd = minNormToOrigMap[mIdx + normTargetContent.length] ?? -1;
                  if (origStart !== -1 && origEnd !== -1) {
                    tempSlice = tempSlice.slice(0, origStart) + replacementContent + tempSlice.slice(origEnd);
                  }
                }
                replacedSlice = tempSlice;
              } else {
                if (matchOrigStart === -1 || matchOrigEnd === -1) {
                  replacedSlice = replacementContent;
                } else {
                  replacedSlice = minSliceText.slice(0, matchOrigStart) + replacementContent + minSliceText.slice(matchOrigEnd);
                }
              }

              lines = [
                ...lines.slice(0, actualStartLine - 1),
                ...replacedSlice.split(/\r?\n/),
                ...lines.slice(actualEndLine),
              ];
            }

            const nextContent = lines.join(originalEnding);
            const summary = buildEditSummary(content, nextContent, file.resolvedPath);
            if (content === nextContent) return summary;
            if (!(await verifyContentFreshness(file.resolvedPath, expectedHash, true))) {
              throw new Error(`[LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File "${file.filePath}" has been modified by another process since it was read.`);
            }
            await fs.writeFile(file.resolvedPath, nextContent, "utf-8");
            const syntaxError = await verifySyntax(file.resolvedPath);
            return syntaxError
              ? `Warning: ${syntaxError}. File updated successfully with ${chunks.length} changes: ${file.filePath}\n${summary}`
              : `File updated successfully with ${chunks.length} changes: ${file.filePath}\n${summary}`;
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            return `Error in multi-replace for ${file.filePath}: ${message}`;
          }
        });
        results.push(...fileResults);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return `Error in bulk multi-replace: ${message}`;
      } finally {
        for (const release of releases.reverse()) {
          release();
        }
      }
      return results.join("\n\n");
    }

    const filePath = resolveFilePathFromArgs(args, cwd);
    if (!filePath) {
      return "Error: Missing required parameter 'filePath' or 'files'. Provide the path to the file to edit.";
    }
    let rawChunks = args.chunks || args.ReplacementChunks || args.replacementChunks || args.replacements || [];
    if (typeof rawChunks === "string") {
      try {
        rawChunks = JSON.parse(rawChunks);
      } catch (err: any) {
        return `Error: Invalid 'chunks' parameter. Failed to parse JSON: ${err.message}`;
      }
    }

    const rawChunksArray = Array.isArray(rawChunks)
      ? rawChunks
      : (rawChunks !== undefined && rawChunks !== null ? [rawChunks] : []);

    const chunks: Chunk[] = [];
    for (const c of rawChunksArray) {
      if (!c || typeof c !== "object") {
        return `Error: Invalid chunk element: expected an object, got ${typeof c}.`;
      }
      const targetContent = c.targetContent ?? c.TargetContent ?? c.target_content ?? c.oldContent ?? c.oldString ?? c.old_string ?? c.oldText ?? c.old_text ?? c.originalContent ?? c.search ?? c.target;
      const replacementContent = c.replacementContent ?? c.ReplacementContent ?? c.replacement_content ?? c.newContent ?? c.newString ?? c.new_string ?? c.newText ?? c.new_text ?? c.replacement ?? c.Replacement ?? c.updatedContent ?? c.replace ?? c.replacement_text ?? c.new_content;
      if (typeof targetContent !== "string") {
        return `Error: Missing or invalid 'targetContent' in chunk. Expected string, got ${typeof targetContent}.`;
      }
      if (typeof replacementContent !== "string") {
        return `Error: Missing or invalid 'replacementContent' in chunk. Expected string, got ${typeof replacementContent}.`;
      }
      if (!targetContent) {
        return "Error: targetContent in chunk cannot be empty.";
      }
      // startLine/endLine are optional: when omitted (or non-finite),
      // default to the whole file and let autoLocateTargetContent narrow
      // the range instead of failing.
      const startLineVal = c.startLine ?? c.StartLine;
      const endLineVal = c.endLine ?? c.EndLine;
      const slRaw = startLineVal === undefined || startLineVal === null ? NaN : Number(startLineVal);
      const elRaw = endLineVal === undefined || endLineVal === null ? NaN : Number(endLineVal);
      const sl = Number.isFinite(slRaw) ? slRaw : 1;
      const el = Number.isFinite(elRaw) ? elRaw : Number.MAX_SAFE_INTEGER;
      const allowMultiple = !!(c.allowMultiple ?? c.AllowMultiple);
      chunks.push({
        targetContent,
        replacementContent,
        startLine: sl,
        endLine: el,
        allowMultiple,
      });
    }

    if (chunks.length === 0) {
      return "Error: No chunks provided or invalid format.";
    }

    const release = await fileLockManager.acquire(filePath);
    try {
      let content = await fs.readFile(filePath, "utf-8");
      const expectedHash = computeContentHash(content);
      const originalContent = content;
      const originalEnding = content.includes("\r\n") ? "\r\n" : "\n";
      let lines = content.split(/\r?\n/);
      const normFullContent = normalizeForMatching(content);

      const resolvedChunks: ResolvedChunk[] = [];

      for (const chunk of chunks) {
        let { startLine, endLine } = chunk;
        const { targetContent, replacementContent, allowMultiple } = chunk;
        if (startLine < 1 || startLine > lines.length || endLine < startLine || endLine > lines.length) {
          return `Error: Invalid line range [${startLine}, ${endLine}] in chunk. File has ${lines.length} lines.`;
        }

        let sliceOfLines = lines.slice(startLine - 1, endLine);
        let sliceText = sliceOfLines.join("\n");
        let normSliceText = normalizeForMatching(sliceText);
        const normTargetContent = normalizeForMatching(targetContent);

        if (!normSliceText.includes(normTargetContent) && !fuzzyMatch(normSliceText, normTargetContent)) {
          const auto = autoLocateTargetContent(targetContent, startLine, endLine, lines, normFullContent, normTargetContent);
          if (auto) {
            sliceText = auto.sliceText;
            normSliceText = auto.normSliceText;
            startLine = auto.actualStartLine;
            endLine = auto.actualEndLine;
          } else {
            return buildNotFoundError("targetContent", targetContent, startLine, endLine, lines, normFullContent, normTargetContent);
          }
        }

        const occurrences = countOccurrences(normSliceText, normTargetContent);
        if (occurrences > 1 && !allowMultiple) {
          return `Error: Multiple occurrences of targetContent found in specified line range [${startLine}, ${endLine}] for a chunk (matching normalized content). Set 'allowMultiple' to true in the chunk if you want to replace all occurrences, or use a more specific targetContent/narrower line range.`;
        }

        const matchIndexInNorm = normSliceText.indexOf(normTargetContent);
        let actualStartLine = startLine;
        let actualEndLine = endLine;
        let matchOrigStart = -1;
        let matchOrigEnd = -1;
        let minSliceText = sliceText;

        if (matchIndexInNorm !== -1) {
          const normToOrigMap = mapNormToOrigIndices(sliceText, normSliceText);

          if (occurrences > 1) {
            const firstMatchIdx = normSliceText.indexOf(normTargetContent);
            const lastMatchIdx = normSliceText.lastIndexOf(normTargetContent);
            
            const firstOrigStart = normToOrigMap[firstMatchIdx] ?? -1;
            const lastOrigEnd = normToOrigMap[lastMatchIdx + normTargetContent.length] ?? -1;
            
            if (firstOrigStart !== -1 && lastOrigEnd !== -1) {
              const startLineOffset = sliceText.slice(0, firstOrigStart).split("\n").length - 1;
              actualStartLine = startLine + startLineOffset;

              const endLineOffset = sliceText.slice(0, lastOrigEnd).split("\n").length - 1;
              actualEndLine = startLine + endLineOffset;

              const minSliceOfLines = lines.slice(actualStartLine - 1, actualEndLine);
              minSliceText = minSliceOfLines.join("\n");
            }
          } else {
            matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
            matchOrigEnd = normToOrigMap[matchIndexInNorm + normTargetContent.length] ?? -1;

            if (matchOrigStart !== -1 && matchOrigEnd !== -1) {
              const startLineOffset = sliceText.slice(0, matchOrigStart).split("\n").length - 1;
              actualStartLine = startLine + startLineOffset;

              const endLineOffset = sliceText.slice(0, matchOrigEnd).split("\n").length - 1;
              actualEndLine = startLine + endLineOffset;

              const minSliceOfLines = lines.slice(actualStartLine - 1, actualEndLine);
              minSliceText = minSliceOfLines.join("\n");

              const normMinSliceText = normalizeForMatching(minSliceText);
              const matchIndexInMinNorm = normMinSliceText.indexOf(normTargetContent);
              if (matchIndexInMinNorm !== -1) {
                const minNormToOrigMap = mapNormToOrigIndices(minSliceText, normMinSliceText);
                matchOrigStart = minNormToOrigMap[matchIndexInMinNorm] ?? -1;
                matchOrigEnd = minNormToOrigMap[matchIndexInMinNorm + normTargetContent.length] ?? -1;
              } else {
                matchOrigStart = -1;
                matchOrigEnd = -1;
              }
            }
          }
        }

        resolvedChunks.push({
          originalChunk: chunk,
          actualStartLine,
          actualEndLine,
          matchOrigStart,
          matchOrigEnd,
          minSliceText,
        });
      }

      const sortedForOverlapCheck = [...resolvedChunks].sort((a, b) => a.actualStartLine - b.actualStartLine);
      for (let i = 0; i < sortedForOverlapCheck.length - 1; i++) {
        const current = sortedForOverlapCheck[i];
        const next = sortedForOverlapCheck[i + 1];
        if (current.actualEndLine >= next.actualStartLine) {
          return `Error: Overlapping line ranges detected between chunks: [${current.originalChunk.startLine}, ${current.originalChunk.endLine}] and [${next.originalChunk.startLine}, ${next.originalChunk.endLine}].`;
        }
      }

      const sortedChunks = [...resolvedChunks].sort((a, b) => b.actualStartLine - a.actualStartLine);

      for (const resolved of sortedChunks) {
        const { originalChunk, matchOrigStart, matchOrigEnd, minSliceText, actualStartLine, actualEndLine } = resolved;
        const { targetContent, replacementContent, allowMultiple } = originalChunk;

        let replacedSlice: string;
        const normMinSliceText = normalizeForMatching(minSliceText);
        const normTargetContent = normalizeForMatching(targetContent);
        const chunkOccurrences = countOccurrences(normMinSliceText, normTargetContent);

        if (chunkOccurrences > 1 && allowMultiple) {
          const matchIndices: number[] = [];
          let pos = normMinSliceText.indexOf(normTargetContent);
          while (pos !== -1) {
            matchIndices.push(pos);
            pos = normMinSliceText.indexOf(normTargetContent, pos + normTargetContent.length);
          }

          const minNormToOrigMap = mapNormToOrigIndices(minSliceText, normMinSliceText);
          let tempSlice = minSliceText;
          for (let i = matchIndices.length - 1; i >= 0; i--) {
            const mIdx = matchIndices[i];
            const origStart = minNormToOrigMap[mIdx] ?? -1;
            const origEnd = minNormToOrigMap[mIdx + normTargetContent.length] ?? -1;
            if (origStart !== -1 && origEnd !== -1) {
              tempSlice = tempSlice.slice(0, origStart) + replacementContent + tempSlice.slice(origEnd);
            }
          }
          replacedSlice = tempSlice;
        } else {
          if (matchOrigStart === -1 || matchOrigEnd === -1) {
            replacedSlice = replacementContent;
          } else {
            replacedSlice = minSliceText.slice(0, matchOrigStart) + replacementContent + minSliceText.slice(matchOrigEnd);
          }
        }

        lines = [
          ...lines.slice(0, actualStartLine - 1),
          ...replacedSlice.split(/\r?\n/),
          ...lines.slice(actualEndLine),
        ];
      }

      const nextContent = lines.join(originalEnding);
      const summary = buildEditSummary(content, nextContent, filePath);
      if (content === nextContent) {
        return summary;
      }
      if (!(await verifyContentFreshness(filePath, expectedHash, true))) {
        return `Error: [LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File "${filePath}" has been modified by another process since it was read.`;
      }
      await fs.writeFile(filePath, nextContent, "utf-8");

      const writtenContent = await fs.readFile(filePath, "utf-8");
      const normWritten = normalizeForMatching(writtenContent);
      for (const chunk of chunks) {
        const normReplacement = normalizeForMatching(chunk.replacementContent);
        if (chunk.replacementContent && !normWritten.includes(normReplacement)) {
          await fs.writeFile(filePath, originalContent, "utf-8");
          return `Error: Post-write verification failed (replacement for a chunk not found after write). All changes atomically rolled back. Please retry.`;
        }
      }

      const syntaxError = await verifySyntax(filePath);
      if (syntaxError) {
        return `Warning: ${syntaxError}. File updated successfully with ${chunks.length} changes: ${filePath}\n${summary}`;
      }
      return `File updated successfully with ${chunks.length} changes: ${filePath}\n${summary}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error in multi-replace: ${message}`;
    } finally {
      release();
    }
  },
};

async function applyPatchToContent(content: string, patchContent: string, filePath: string): Promise<{ result: string; error?: string }> {
  const originalEnding = content.includes("\r\n") ? "\r\n" : "\n";
  
  if (patchContent.includes("@@ ") || patchContent.startsWith("---") || patchContent.startsWith("diff")) {
    const matchAt = (lines: string[], start: number, target: string[]): boolean => {
      if (start + target.length > lines.length) return false;
      for (let idx = 0; idx < target.length; idx++) {
        if (lines[start + idx].trimEnd() !== target[idx].trimEnd()) {
          return false;
        }
      }
      return true;
    };

    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const patchLines = patchContent.split(/\r?\n/);
    let i = 0;
    while (i < patchLines.length) {
      const line = patchLines[i];
      if (line.startsWith("@@")) {
        const match = /@@ -(\d+),?(\d+)? \+(\d+),?(\d+)? @@/.exec(line);
        if (match) {
          const oldStart = parseInt(match[1], 10) - 1;
          
          i++;
          const hunkOld: string[] = [];
          const hunkNew: string[] = [];
          
          while (
            i < patchLines.length &&
            !patchLines[i].startsWith("@@") &&
            !patchLines[i].startsWith("diff") &&
            !patchLines[i].startsWith("---") &&
            !patchLines[i].startsWith("+++")
          ) {
            const hLine = patchLines[i];
            if (hLine.startsWith("-")) {
              hunkOld.push(hLine.slice(1));
            } else if (hLine.startsWith("+")) {
              hunkNew.push(hLine.slice(1));
            } else if (hLine.startsWith(" ")) {
              hunkOld.push(hLine.slice(1));
              hunkNew.push(hLine.slice(1));
            } else {
              hunkOld.push(hLine);
              hunkNew.push(hLine);
            }
            i++;
          }
          
          let foundIdx = -1;
          const radius = 100;
          const searchStart = Math.max(0, oldStart - radius);
          const searchEnd = Math.min(lines.length - hunkOld.length + 1, oldStart + radius);
          
          for (let j = oldStart; j >= searchStart; j--) {
            if (matchAt(lines, j, hunkOld)) {
              foundIdx = j;
              break;
            }
          }
          if (foundIdx === -1) {
            for (let j = oldStart + 1; j < searchEnd; j++) {
              if (matchAt(lines, j, hunkOld)) {
                foundIdx = j;
                break;
              }
            }
          }
          
          if (foundIdx === -1) {
            return { result: content, error: `Could not find matching lines for patch hunk around line ${oldStart + 1}` };
          }
          
          lines.splice(foundIdx, hunkOld.length, ...hunkNew);
          continue;
        }
      }
      i++;
    }
    content = lines.join(originalEnding);
  } else {
    const lines = patchContent.split(/\r?\n/);
    let targetLines: string[] = [];
    let replacementLines: string[] = [];
    let mode: "search" | "replace" | "idle" = "idle";

    for (const line of lines) {
      if (line.startsWith("<<<<<<<")) {
        mode = "search";
        targetLines = [];
      } else if (line.startsWith("=======")) {
        mode = "replace";
        replacementLines = [];
      } else if (line.startsWith(">>>>>>>")) {
        mode = "idle";
        const oldStr = targetLines.join(originalEnding);
        const newStr = replacementLines.join(originalEnding);
        const normContent = normalizeForMatching(content);
        const normOldStr = normalizeForMatching(oldStr);
        let matchIndexInNorm = normContent.indexOf(normOldStr);
        let found = matchIndexInNorm !== -1;

        if (!found) {
          const contentLines = content.split(/\r?\n/);
          const auto = autoLocateTargetContent(oldStr, 1, contentLines.length, contentLines, normContent, normOldStr);
          if (auto) {
            const localMatchIdx = auto.normSliceText.indexOf(normOldStr);
            const sliceStartIdx = normContent.indexOf(auto.normSliceText);
            if (localMatchIdx !== -1 && sliceStartIdx !== -1) {
              matchIndexInNorm = sliceStartIdx + localMatchIdx;
              found = true;
            }
          }
        }

        if (found) {
          const normToOrigMap = mapNormToOrigIndices(content, normContent);
          const matchOrigStart = normToOrigMap[matchIndexInNorm] ?? -1;
          const matchOrigEnd = normToOrigMap[matchIndexInNorm + normOldStr.length] ?? -1;
          
          if (matchOrigStart !== -1 && matchOrigEnd !== -1) {
            content = content.slice(0, matchOrigStart) + newStr + content.slice(matchOrigEnd);
          } else {
            content = content.replace(oldStr, newStr);
          }
        } else {
          return { result: content, error: `Patch search block not found in target file: ${filePath}` };
        }
      } else {
        if (mode === "search") {
          targetLines.push(line);
        } else if (mode === "replace") {
          replacementLines.push(line);
        }
      }
    }
  }

  return { result: content };
}

export const applyPatchTool: Tool = {
  name: "apply_patch",
  description: "Apply patches to files concurrently. REQUIRED: use patches array even when patching only one file; single-file invocation is disabled in both single and multi modes.",
  parameters: {
    type: "object",
    properties: {

      patches: {
        type: "array",
        description: "REQUIRED batch list of patches, including when patching one file.",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            filePath: {
              type: "string",
              description: "Path to the file to patch",
            },
            patchContent: {
              type: "string",
              description: "Unified diff or search-replace format block",
            },
          },
          required: ["filePath", "patchContent"],
          additionalProperties: false,
        },
      },
    },
    required: ["patches"],
    additionalProperties: false,
  },
  async execute(args, cwd, signal) {
    const { normalizeBatchArg } = await import("../permissions.js");
    const { normalizePath, resolveFilePathFromArgs } = await import("./pathHelpers.js");
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    if (args?.patches !== undefined) {
      const normalized = normalizeBatchArg(args.patches);
      if (normalized.length > 0) {
        args.patches = normalized;
      }
    }
    if (!Array.isArray(args.patches) || args.patches.length === 0) {
      // Rescue singular {filePath, patchContent} that bypassed ToolExecutor normalization.
      const fp = args?.filePath ?? args?.path ?? args?.file;
      const patchContent = args?.patchContent ?? args?.patch ?? args?.content;
      if (typeof fp === "string" && typeof patchContent === "string") {
        args.patches = [{ filePath: fp, patchContent }];
      }
    }
    if (!Array.isArray(args.patches) || args.patches.length === 0) {
      return "Error: Single-file patch invocation is disabled in both single and multi modes. Always pass patches as an array, including for one file: { patches: [{ filePath, patchContent }] }.";
    }
    if (args.patches.length > 50) return "Error: apply_patch accepts at most 50 patches per batch.";
    const seenPatchTargets = new Set<string>();
    for (const patch of args.patches as Array<Record<string, any>>) {
      if (!patch || typeof patch.filePath !== "string" || !patch.filePath.trim() || typeof patch.patchContent !== "string") {
        return "Error: Every patches[] item must include filePath and string patchContent.";
      }
      const resolved = normalizePath(path.resolve(cwd, patch.filePath));
      const duplicateKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seenPatchTargets.has(duplicateKey)) return `Error: Duplicate file in patches[]: ${patch.filePath}. Each file may appear once per batch.`;
      seenPatchTargets.add(duplicateKey);
    }
    const patchBoundaryError = validateWorkspaceTargets(
      (args.patches as Array<Record<string, any>>).map((patch) => String(patch.filePath)),
      cwd,
      resolveFilePathFromArgs,
    );
    if (patchBoundaryError) return patchBoundaryError;
    const { agentLocalStorage } = await import("../agent.js");
    const currentAgent = agentLocalStorage.getStore();
    const sessionId = currentAgent?.sessionId;
    const terminalType = (currentAgent as any)?.terminalType || "cli";

    if (workspaceMode.isSsh()) {
      return "Notice: apply_patch is not supported over SSH proxy mode. Please use write_to_file or edit tool instead.";
    }
    const patchLockPaths = Array.from(new Set((args.patches as any[]).map((patch) => normalizePath(path.resolve(cwd, patch.filePath))))).sort();
    const acquiredPatchCrossSessionLocks: string[] = [];
    for (const lockedPath of patchLockPaths) {
      let lockStatus = checkFileLock(lockedPath, sessionId, cwd);
      if (lockStatus.locked) lockStatus = await waitForFileLockRelease(lockedPath, cwd, 2500, sessionId);
      if (lockStatus.locked) {
        if (sessionId) for (const acquiredPath of acquiredPatchCrossSessionLocks) releaseFile(acquiredPath, sessionId, cwd);
        return `Error: [LOCK_CONFLICT] File "${lockedPath}" is locked by session ${lockStatus.owner?.sessionId} (${lockStatus.owner?.terminalType || "another terminal"}). Cannot modify.`;
      }
      if (sessionId) {
        lockFile(lockedPath, sessionId, terminalType, 30000, cwd);
        acquiredPatchCrossSessionLocks.push(lockedPath);
      }
    }
    const patches = args.patches as Array<{ filePath: string; patchContent: string }> | undefined;
    if (patches && Array.isArray(patches)) {
      if (patches.length === 0) {
        return "Error: 'patches' parameter is empty.";
      }
      const sortedPatches = patches.map(p => {
        const resolved = normalizePath(path.resolve(cwd, p.filePath));
        return { ...p, resolvedPath: resolved };
      }).sort((a, b) => a.resolvedPath.localeCompare(b.resolvedPath));

      const releases: (() => void)[] = [];
      const results: string[] = [];
      try {
        const uniquePaths = Array.from(new Set(sortedPatches.map(p => p.resolvedPath))).sort();
        for (const p of uniquePaths) {
          releases.push(await fileLockManager.acquire(p));
        }
        // Release all cross-session locks acquired for this patch batch.
        if (sessionId && acquiredPatchCrossSessionLocks.length > 0) {
          releases.push(() => { for (const lockedPath of acquiredPatchCrossSessionLocks) releaseFile(lockedPath, sessionId!, cwd); });
        }

        const patchResults = await mapConcurrentOrdered(sortedPatches, 6, async (patch): Promise<string> => {
          try {
            const originalContent = await fs.readFile(patch.resolvedPath, "utf-8");
            const expectedHash = computeContentHash(originalContent);
            const { result: content, error } = await applyPatchToContent(originalContent, patch.patchContent, patch.resolvedPath);
            if (error) return `Error patching ${patch.filePath}: ${error}`;
            const summary = buildEditSummary(originalContent, content, patch.resolvedPath);
            if (originalContent === content) return summary;
            if (!(await verifyContentFreshness(patch.resolvedPath, expectedHash, true))) {
              throw new Error(`[LOCK_CONFLICT] [CONCURRENCY_CONFLICT] File "${patch.filePath}" has been modified by another process since it was read.`);
            }
            await fs.writeFile(patch.resolvedPath, content, "utf-8");
            const syntaxError = await verifySyntax(patch.resolvedPath);
            return syntaxError
              ? `Warning: ${syntaxError}. Applied patch to: ${patch.filePath}\n${summary}`
              : `Patch applied successfully to ${patch.filePath}\n${summary}`;
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            return `Error patching ${patch.filePath}: ${message}`;
          }
        });
        results.push(...patchResults);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return `Error in bulk patching: ${message}`;
      } finally {
        for (const release of releases.reverse()) {
          release();
        }
      }
      return results.join("\n\n");
    }

    const filePath = resolveFilePathFromArgs(args, cwd);
    if (!filePath) {
      return "Error: Missing required parameter 'filePath' or 'patches'. Provide the path to the file to patch.";
    }
    const patchContent = args.patchContent as string;
    const release = await fileLockManager.acquire(filePath);
    try {
      const originalContent = await fs.readFile(filePath, "utf-8");
      const { result: content, error } = await applyPatchToContent(originalContent, patchContent, filePath);
      if (error) {
        return `Error: ${error}`;
      }

      const summary = buildEditSummary(originalContent, content, filePath);
      if (originalContent === content) {
        return summary;
      }
      await fs.writeFile(filePath, content, "utf-8");
      const syntaxError = await verifySyntax(filePath);
      if (syntaxError) {
        return `Warning: ${syntaxError}. Applied patch to file: ${filePath}\n${summary}`;
      }
      return `Patch applied successfully to ${filePath}\n${summary}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error applying patch: ${message}`;
    } finally {
      release();
    }
  },
};
