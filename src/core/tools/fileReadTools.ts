import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { scanWorkspaceGlob, createWorkspaceGlobMatcher } from "./nativeGlob.js";
import { validateGlobPattern } from "./globPatternGuard.js";
import { Tool } from "./types.js";
import { formatReadTruncationNotice } from "./readTruncation.js";

export const readTool: Tool = {
  name: "read",
  description: "Read file contents concurrently. Use the filePaths array even for one file (singular {filePath}/{path} shapes are auto-wrapped into a batch). Each entry can be a string (uses global offset/limit) or {path, offset?, limit?} for per-file ranges.",
  parameters: {
    type: "object",
    properties: {

      filePaths: {
        type: "array",
        description: "REQUIRED batch input, even when reading one file. Must be a JSON array: [\"path/to/file\"]. Each entry: a string (uses global offset/limit) OR an object {path: string, offset?: number, limit?: number} for per-file line ranges.",
        minItems: 1,
        maxItems: 50,
        items: {
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                path: { type: "string" },
                offset: { type: "number" },
                limit: { type: "number" },
              },
              required: ["path"],
            },
          ],
        },
      },
      offset: {
        type: "number",
        description: "Global line number to start from (1-indexed). Overridden by per-file offset.",
      },
      limit: {
        type: "number",
        description: "Global max lines to read (default 800). Overridden by per-file limit.",
      },
    },
    required: ["filePaths"],
  },
  async execute(args, cwd, signal) {
    const { normalizePath, resolveFilePathFromArgs, getImageMimeType, isLocalConfigOrSessionPath } = await import("./pathHelpers.js");
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshLogger } = await import("../ssh/sshLogger.js");
    const { sshReadToolExecute } = await import("../ssh/sshCommands.js");
    const { setIntentSoftLock } = await import("../storage/sharedMemory.js");
    const { readFilesInProcessPool } = await import("../agent/ProcessPool.js");
    const { normalizeBatchArg, extractFilePath } = await import("../permissions.js");
    if (args?.filePaths !== undefined) {
      const normalized = normalizeBatchArg(args.filePaths);
      if (normalized.length > 0) {
        args.filePaths = normalized;
      }
    }
    if (!Array.isArray(args.filePaths) || args.filePaths.length === 0) {
      // Rescue singular shapes ({filePath} / {path} / {file}) that bypassed
      // ToolExecutor normalization (direct tool/MCP calls) instead of failing.
      const singular = args?.filePath ?? args?.path ?? args?.file ?? args?.file_path;
      const singularPath = typeof singular === "string" ? singular.trim() : extractFilePath(singular);
      if (singular && typeof singular === "object" && singularPath) {
        args.filePaths = [singular];
      } else if (singularPath) {
        args.filePaths = [singularPath];
      }
    }
    if (!Array.isArray(args.filePaths) || args.filePaths.length === 0) {
      return "Error: Single-file read is disabled in both single and multi modes. Always pass filePaths as an array, including for one file: { filePaths: [\"path/to/file\"] } or { filePaths: [{ path: \"path/to/file\", offset: 1, limit: 800 }] }.";
    }
    if (args.filePaths.length > 50) return "Error: read accepts at most 50 files per batch.";
    // Clamp global paging: a negative or NaN limit used to slice from the end
    // of the file/directory listing and silently return nothing.
    const rawOffset = Math.floor(Number(args.offset));
    const rawLimit = Math.floor(Number(args.limit));
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 1;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(5000, rawLimit) : 800;

    const batchPaths = Array.isArray(args.filePaths)
      ? args.filePaths.map((entry: any) => typeof entry === "string" ? entry : (extractFilePath(entry) ?? entry?.path ?? entry?.filePath))
      : [];
    if (batchPaths.some((filePath: unknown) => typeof filePath !== "string" || !filePath.trim())) {
      return "Error: Every filePaths[] entry must be a non-empty path string or an object with a non-empty path.";
    }
    const localTargets = batchPaths.map((target: string) => isLocalConfigOrSessionPath(target));
    if (workspaceMode.isSsh() && localTargets.some(Boolean) && localTargets.some((isLocal: boolean) => !isLocal)) {
      return "Error: Mixed local and SSH-remote file paths in one read batch are blocked to prevent reading/writing the wrong workspace. Split local config/session paths from remote workspace paths.";
    }
    if (workspaceMode.isSsh() && batchPaths.length > 0 && localTargets.every((isLocal: boolean) => !isLocal)) {
      sshLogger.toolUse("read", "routing read batch to SSH remote", { meta: { files: batchPaths.length } });
      return await sshReadToolExecute(args.filePaths as any, offset, limit);
    }
    const filePaths = args.filePaths as any[] | undefined;
    const singlePath = args.filePath as string | undefined;
    try {
      const pathsToLock: string[] = [];
      if (singlePath) pathsToLock.push(singlePath);
      if (Array.isArray(filePaths)) {
        filePaths.forEach(fp => {
          const p = typeof fp === "string" ? fp : (extractFilePath(fp) ?? fp?.path ?? fp?.filePath);
          if (p) pathsToLock.push(p);
        });
      }
      pathsToLock.forEach(p => setIntentSoftLock(p, "active_session", "cli", cwd));
    } catch {}

    if (filePaths && Array.isArray(filePaths)) {
      if (filePaths.length === 0) {
        return "Error: 'filePaths' parameter is empty.";
      }
      for (const entry of filePaths) {
        const raw = typeof entry === "string" ? entry : (extractFilePath(entry) ?? entry?.path ?? entry?.filePath);
        try {
          resolveFilePathFromArgs({ filePath: raw }, cwd, { allowRegisteredSkillPaths: true });
        } catch (boundaryErr: any) {
          return `Error: ${boundaryErr.message}`;
        }
      }
      const jobs = filePaths.map((entry) => {
        const rawPath = typeof entry === "string" ? entry : ((extractFilePath(entry) ?? (entry as any).path ?? (entry as any).filePath) as string);
        const fileOffset = typeof entry === "string" ? offset : Math.max(1, (entry as any).offset || offset);
        const fileLimit = typeof entry === "string" ? limit : Math.max(1, (entry as any).limit || limit);
        const filePath = normalizePath(resolveFilePathFromArgs({ filePath: rawPath }, cwd, { allowRegisteredSkillPaths: true }) || path.resolve(cwd, rawPath));
        return {
          filePath,
          displayPath: rawPath,
          offset: fileOffset,
          limit: fileLimit,
          mimeType: getImageMimeType(path.extname(filePath).toLowerCase()),
        };
      });
      const results = await readFilesInProcessPool(jobs, { signal });
      return results.join("\n\n");
    }

    let filePath: string;
    try {
      const resolved = resolveFilePathFromArgs(args, cwd, { allowRegisteredSkillPaths: true });
      if (!resolved) {
        return "Error: Missing required parameter 'filePath' or 'filePaths'. Provide the path to the file to read.";
      }
      filePath = resolved;
    } catch (boundaryErr: any) {
      return `Error: ${boundaryErr.message}`;
    }

    try {
      const stat = await fs.stat(filePath);
      if (stat.isDirectory()) {
        const entries = await fs.readdir(filePath, { withFileTypes: true });
        const lines = entries.slice(0, limit).map((entry: any) => {
          const suffix = entry.isDirectory() ? "/" : "";
          return `${entry.name}${suffix}`;
        });
        const header = `Directory: ${filePath} (${entries.length} entries)`;
        return [header, ...lines].join("\n");
      }

      const buffer = await fs.readFile(filePath);

      const ext = path.extname(filePath).toLowerCase();
      const mimeType = getImageMimeType(ext);
      if (mimeType) {
        const base64Data = buffer.toString("base64");
        return `data:${mimeType};base64,${base64Data}`;
      }

      const checkLimit = Math.min(buffer.length, 1024);
      let isBinary = false;
      for (let i = 0; i < checkLimit; i++) {
        if (buffer[i] === 0) {
          isBinary = true;
          break;
        }
      }
      if (isBinary) {
        return "Error: Cannot read binary file";
      }

      const content = buffer.toString("utf-8");
      const lines = content.replace(/\r\n/g, "\n").split("\n");
      const sliced = lines.slice(offset - 1, offset - 1 + limit);
      const output = sliced.map((line, i) => `${offset + i}: ${line}`).join("\n");
      const startLine = offset;
      const endLine = Math.min(offset + limit - 1, lines.length);
      let result = `--- File: ${filePath} (lines ${startLine}-${endLine} of ${lines.length}) ---\n${output}`;
      if (endLine < lines.length) {
        result += `\n${formatReadTruncationNotice({
          displayPath: filePath,
          shownLines: sliced.length,
          totalLines: lines.length,
          nextOffset: endLine + 1,
          limit,
        })}`;
      }
      return result;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error reading file: ${message}`;
    }
  },
};

export const globTool: Tool = {
  name: "glob",
  description: "Find files matching a glob pattern.",
  parameters: {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        description: "Glob pattern (e.g. **/*.ts, src/**/*.tsx)",
      },
      path: {
        type: "string",
        description: "Directory to search in (default: cwd)",
      },
      limit: {
        type: "number",
        description: "Maximum number of files to return (default 500)",
      },
    },
    required: ["pattern"],
  },
  async execute(args, cwd, signal) {
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshLogger } = await import("../ssh/sshLogger.js");
    const { sshGlobToolExecute } = await import("../ssh/sshCommands.js");
    const { getWorkspaceCachePath } = await import("../workspaceDiscovery.js");
    if (workspaceMode.isSsh()) {
      sshLogger.toolUse("glob", "routing glob tool to SSH remote", { meta: { pattern: args.pattern } });
      return await sshGlobToolExecute(args.pattern as string, signal);
    }
    let pattern: string;
    try {
      pattern = validateGlobPattern(args.pattern);
    } catch (err: unknown) {
      // Tool contract: return an error string instead of throwing into the executor.
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
    const searchPath = typeof args.path === "string" && args.path.trim()
      ? path.resolve(cwd, args.path)
      : cwd;
    const rawLimit = Math.floor(Number(args.limit));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(5000, rawLimit) : 500;

    try {
      let files: string[] | null = null;
      try {
        const cachePath = getWorkspaceCachePath(searchPath);
        if (fsSync.existsSync(cachePath)) {
          const cacheContent = fsSync.readFileSync(cachePath, "utf-8");
          const cache = JSON.parse(cacheContent);
          if (cache && Array.isArray(cache.fileList)) {
            files = cache.fileList.filter(createWorkspaceGlobMatcher(pattern));
          }
        }
      } catch (cacheErr) {
        // Fallback to disk
      }

      if (files === null) {
        files = await scanWorkspaceGlob(pattern, searchPath);
      }

      if (files.length === 0) return "No files found.";
      const sliced = files.slice(0, limit);
      const output = sliced.join("\n");
      if (files.length > limit) {
        return `${output}\n\n... (output truncated, showing ${limit} of ${files.length} files)`;
      }
      return output;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error: ${message}`;
    }
  },
};

export const grepTool: Tool = {
  name: "grep",
  description: "Search file contents using regex. Returns matching lines.",
  parameters: {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        description: "Regex pattern to search for",
      },
      offset: { type: "number", description: "Zero-based offset into matching lines (default 0)." },
      limit: { type: "number", description: "Maximum matches in this page (default 100, max 200)." },
      isRegex: { type: "boolean", description: "Treat pattern as regex (default true)." },
      caseSensitive: { type: "boolean", description: "Case-sensitive matching (default false)." },
      include: {
        type: "string",
        description: "File pattern to include (e.g. *.ts)",
      },
      path: {
        type: "string",
        description: "Directory to search in (default: cwd)",
      },
    },
    required: ["pattern"],
  },
  async execute(args, cwd, signal) {
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshLogger } = await import("../ssh/sshLogger.js");
    const { sshGrepToolExecute } = await import("../ssh/sshCommands.js");
    const { workspaceChainManager } = await import("../workspace/WorkspaceChainManager.js");
    const { getWorkspaceCachePath } = await import("../workspaceDiscovery.js");
    if (workspaceMode.isSsh()) {
      sshLogger.toolUse("grep", "routing grep tool to SSH remote", { meta: { pattern: args.pattern, include: args.include } });
      return await sshGrepToolExecute(args.pattern as string, args.include as string | undefined, signal);
    }
    const rawPattern = String(args.pattern ?? args.query ?? "");
    if (!rawPattern) return "Error: grep pattern is required.";
    const pattern = args.isRegex === false
      ? rawPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      : rawPattern;
    const include = (args.include as string) || "*";

    try {
      new RegExp(pattern, args.caseSensitive ? "g" : "gi");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error: ${message}`;
    }

    const activeChain = workspaceChainManager.isChainActive(cwd)
      ? workspaceChainManager.getActiveChain(cwd)
      : null;

    let targetNodes: { id: string; label: string; rootPath: string; searchPath: string }[] = [];

    if (activeChain && (!args.path || !path.isAbsolute(args.path as string))) {
      for (const node of activeChain.nodes) {
        if (node.type === "local" && node.path) {
          const rootPath = path.resolve(cwd, node.path);
          const sPath = args.path
            ? path.resolve(rootPath, args.path as string)
            : rootPath;
          if (fsSync.existsSync(sPath)) {
            targetNodes.push({
              id: node.id,
              label: node.label || node.id,
              rootPath,
              searchPath: sPath,
            });
          }
        }
      }
    }

    if (targetNodes.length === 0) {
      const singleSearchPath = args.path
        ? path.resolve(cwd, args.path as string)
        : cwd;
      targetNodes.push({
        id: "current",
        label: "current",
        rootPath: cwd,
        searchPath: singleSearchPath,
      });
    }

    try {
      const results: string[] = [];
      const showNodePrefix = targetNodes.length > 1;

      const safeInclude = validateGlobPattern("**/" + include);
      for (const node of targetNodes) {
        let files: string[] | null = null;
        const isSearchPathFile = fsSync.existsSync(node.searchPath) && fsSync.statSync(node.searchPath).isFile();
        if (isSearchPathFile) {
          files = [node.searchPath];
        } else {
          try {
            const cachePath = getWorkspaceCachePath(node.searchPath);
            if (fsSync.existsSync(cachePath)) {
              const cacheContent = fsSync.readFileSync(cachePath, "utf-8");
              const cache = JSON.parse(cacheContent);
              if (cache && Array.isArray(cache.fileList)) {
                const matchedFiles = cache.fileList.filter(createWorkspaceGlobMatcher(safeInclude));
                files = matchedFiles.map((file: string) => path.resolve(node.searchPath, file));
              }
            }
          } catch (cacheErr) {
            // Fallback to disk
          }

          if (files === null) {
            files = await scanWorkspaceGlob(safeInclude, node.searchPath, true);
          }
        }

        const slicedFiles = files.slice(0, 500);
        const BATCH_SIZE = 25;
        for (let offset = 0; offset < slicedFiles.length; offset += BATCH_SIZE) {
          const batch = slicedFiles.slice(offset, offset + BATCH_SIZE);
          await Promise.all(
            batch.map(async (file) => {
              try {
                const content = await fs.readFile(file, "utf-8");
                if (content.includes("\0")) return; // skip binary
                const lines = content.split(/\r?\n/);
                const localRegex = new RegExp(pattern, args.caseSensitive ? "g" : "gi");
                for (let i = 0; i < lines.length; i++) {
                  if (localRegex.test(lines[i])) {
                    const relPath = isSearchPathFile
                      ? path.basename(file)
                      : path.relative(node.rootPath, file).replace(/\\/g, "/");
                    const prefix = showNodePrefix ? `[${node.id}] ` : "";
                    results.push(`${prefix}${relPath}:${i + 1}: ${lines[i].trim()}`);
                  }
                  localRegex.lastIndex = 0;
                }
              } catch {
                // skip unreadable files
              }
            })
          );
        }
      }

      results.sort();
      const rawOffset = Number(args.offset ?? 0);
      const rawLimit = Number(args.limit ?? 100);
      const start = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
      if (results.length === 0) return "No matches found.";
      const page = results.slice(start, start + limit);
      const nextOffset = start + page.length;
      return page.join("\n") +
        (nextOffset < results.length ? "\n\nMore matches: " + (results.length - nextOffset) + ". Next offset=" + nextOffset + ", limit=" + limit + " (total " + results.length + ")." : "");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error: ${message}`;
    }
  },
};

export const ripgrepSearchTool: Tool = {
  name: "ripgrep_search",
  description: "Search file contents using ripgrep (rg) if installed. Extremely fast.",
  parameters: {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        description: "The pattern to search for",
      },
      path: {
        type: "string",
        description: "Optional subpath to search within",
      },
      offset: {
        type: "number",
        description: "Zero-based offset into matching lines (default 0).",
      },
      limit: {
        type: "number",
        description: "Maximum matches in this page (default 100, max 200).",
      },
    },
    required: ["pattern"],
  },
  async execute(args, cwd, signal) {
    const { workspaceMode } = await import("../ssh/workspaceMode.js");
    const { sshLogger } = await import("../ssh/sshLogger.js");
    const { sshGrepToolExecute } = await import("../ssh/sshCommands.js");
    const { workspaceChainManager } = await import("../workspace/WorkspaceChainManager.js");
    const { getLocalRgPath, isRgInstalledGlobally, ensureRgInstalled } = await import("../androidSetup.js");
    // Accept the same `query` alias as the grep tool for consistency.
    const effectivePattern = (args.pattern ?? args.query) as string | undefined;
    if (workspaceMode.isSsh()) {
      sshLogger.toolUse("ripgrep_search", "routing ripgrep_search tool to SSH remote (fallback to grep)", { meta: { pattern: effectivePattern } });
      return await sshGrepToolExecute(effectivePattern as string, undefined, signal);
    }
    const pattern = effectivePattern as string;
    const rawPath = args.path as string | undefined;
    if (typeof pattern !== "string" || !pattern.trim()) {
      return "Error: ripgrep pattern is required. Pass one non-empty pattern per ripgrep_search call.";
    }

    const activeChain = workspaceChainManager.isChainActive(cwd)
      ? workspaceChainManager.getActiveChain(cwd)
      : null;

    let targetNodes: { id: string; label: string; rootPath: string; searchPath: string }[] = [];

    if (activeChain && (!rawPath || !path.isAbsolute(rawPath))) {
      for (const node of activeChain.nodes) {
        if (node.type === "local" && node.path) {
          const rootPath = path.resolve(cwd, node.path);
          const sPath = rawPath
            ? path.resolve(rootPath, rawPath)
            : rootPath;
          if (fsSync.existsSync(sPath)) {
            targetNodes.push({
              id: node.id,
              label: node.label || node.id,
              rootPath,
              searchPath: sPath,
            });
          }
        }
      }
    }

    if (targetNodes.length === 0) {
      const singleSearchPath = rawPath ? path.resolve(cwd, rawPath) : cwd;
      if (rawPath && /\s/.test(rawPath) && !fsSync.existsSync(singleSearchPath)) {
        return `Error: Search path "${rawPath}" does not exist. Pass one path per ripgrep_search call; do not combine paths like "src tests".`;
      }
      targetNodes.push({
        id: "current",
        label: "current",
        rootPath: cwd,
        searchPath: singleSearchPath,
      });
    }

    await ensureRgInstalled();

    let rgExe = "rg";
    if (!(await isRgInstalledGlobally())) {
      const localRg = getLocalRgPath();
      try {
        await fs.access(localRg);
        rgExe = localRg;
      } catch {}
    }

    try {
      const showNodePrefix = targetNodes.length > 1;
      const allLines: string[] = [];
      const rgErrors: string[] = [];

      const { execa } = await import("execa");
      await Promise.all(
        targetNodes.map(async (node) => {
          const result = await execa(
            rgExe,
            [
              "--vimgrep",
              "--smart-case",
              "--glob", "!node_modules",
              "--glob", "!dist",
              "--glob", "!.git",
              // `--` keeps patterns that start with "-" from being parsed as flags.
              "--",
              pattern,
              node.searchPath,
            ],
            {
              reject: false,
              cancelSignal: signal,
              windowsHide: true,
            }
          );

          if (result.exitCode === null) return; // cancelled; the caller aborts the turn
          if (result.exitCode === 1) return; // 1 = no matches for this root
          if (result.exitCode !== 0) {
            const stderr = String(result.stderr ?? "").trim();
            rgErrors.push(
              stderr
                ? `ripgrep error (exit ${result.exitCode}): ${stderr}`
                : `ripgrep error: rg exited with code ${result.exitCode}.`,
            );
            return;
          }

          if (result.stdout) {
            const lines = result.stdout.split("\n");
            for (const rawLine of lines) {
              // Matches read from CRLF files keep their trailing "\r"; leaving it
              // in place makes the vimgrep parse below fail and turns every hit
              // into an unparsed absolute-path line.
              const line = rawLine.replace(/\r$/, "");
              if (!line.trim()) continue;
              const match = line.match(/^(.*?):(\d+):(\d+):(.*)$/);
              if (match) {
                const fullPath = match[1];
                const lineNum = match[2];
                const colNum = match[3];
                const content = match[4];
                const relPath = path.isAbsolute(fullPath)
                  ? path.relative(node.rootPath, fullPath).replace(/\\/g, "/")
                  : path.relative(node.rootPath, path.resolve(cwd, fullPath)).replace(/\\/g, "/");
                const prefix = showNodePrefix ? `[${node.id}] ` : "";
                allLines.push(`${prefix}${relPath}:${lineNum}:${colNum}:${content}`);
              } else {
                const prefix = showNodePrefix ? `[${node.id}] ` : "";
                allLines.push(`${prefix}${line}`);
              }
            }
          }
        })
      );

      if (allLines.length === 0) {
        if (rgErrors.length > 0) return rgErrors.join("\n");
        return "No matches found.";
      }

      allLines.sort();
      const rawOffset = Number(args.offset ?? 0);
      const rawLimit = Number(args.limit ?? 100);
      const start = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
      const page = allLines.slice(start, start + limit);
      const nextOffset = start + page.length;
      const pageOutput = page.join("\n") +
        (nextOffset < allLines.length
          ? "\n\nMore matches: " + (allLines.length - nextOffset) +
            ". Next offset=" + nextOffset + ", limit=" + limit + " (total " + allLines.length + ")."
          : "");
      if (rgErrors.length > 0) {
        return `${pageOutput}\n\n${rgErrors.join("\n")}`;
      }
      return pageOutput;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `ripgrep error: ${message}. Make sure ripgrep is installed.`;
    }
  },
};
