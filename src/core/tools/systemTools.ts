import type { Tool } from "./types.js";

// Lazy stubs: metadata (name/description/parameters) is copied verbatim from
// fileReadTools/fileEditTools so registration stays identical, while the
// heavy modules are only dynamic-imported inside execute() (same pattern as
// motionAgentTools.ts). This keeps `import systemTools` near the empty
// baseline instead of pulling in both tool modules eagerly.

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
      offset: { type: "number", description: "Global line number to start from (1-indexed). Overridden by per-file offset." },
      limit: { type: "number", description: "Global max lines to read (default 800). Overridden by per-file limit." },
    },
    required: ["filePaths"],
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileReadTools.js");
    return m.readTool.execute(args, cwd, signal);
  },
};

export const globTool: Tool = {
  name: "glob",
  description: "Find files matching a glob pattern.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern (e.g. **/*.ts, src/**/*.tsx)" },
      path: { type: "string", description: "Directory to search in (default: cwd)" },
      limit: { type: "number", description: "Maximum number of files to return (default 500)" },
    },
    required: ["pattern"],
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileReadTools.js");
    return m.globTool.execute(args, cwd, signal);
  },
};

export const grepTool: Tool = {
  name: "grep",
  description: "Search file contents using regex. Returns matching lines.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regex pattern to search for" },
      offset: { type: "number", description: "Zero-based offset into matching lines (default 0)." },
      limit: { type: "number", description: "Maximum matches in this page (default 100, max 200)." },
      isRegex: { type: "boolean", description: "Treat pattern as regex (default true)." },
      caseSensitive: { type: "boolean", description: "Case-sensitive matching (default false)." },
      include: { type: "string", description: "File pattern to include (e.g. *.ts)" },
      path: { type: "string", description: "Directory to search in (default: cwd)" },
    },
    required: ["pattern"],
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileReadTools.js");
    return m.grepTool.execute(args, cwd, signal);
  },
};

export const ripgrepSearchTool: Tool = {
  name: "ripgrep_search",
  description: "Search file contents using ripgrep (rg) if installed. Extremely fast.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "The pattern to search for" },
      path: { type: "string", description: "Optional subpath to search within" },
      offset: { type: "number", description: "Zero-based offset into matching lines (default 0)." },
      limit: { type: "number", description: "Maximum matches in this page (default 100, max 200)." },
    },
    required: ["pattern"],
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileReadTools.js");
    return m.ripgrepSearchTool.execute(args, cwd, signal);
  },
};

export const writeTool: Tool = {
  name: "write",
  description: "Write content to a file. Creates parent directories if needed.",
  parameters: {
    type: "object",
    properties: {
      filePath: { type: "string", description: "Absolute or relative path to the file" },
      content: { type: "string", description: "Content to write" },
    },
    required: ["filePath", "content"],
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileEditTools.js");
    return m.writeTool.execute(args, cwd, signal);
  },
};

export const editTool: Tool = {
  name: "edit",
  description: "Edit a file by replacing an exact string match (CRLF/LF tolerant). PREFER 'edits' array to batch multiple edits across files in ONE call \u2014 never edit files one-by-one.",
  parameters: {
    type: "object",
    properties: {
      filePath: { type: "string", description: "Path to the file (optional if edits is provided)" },
      oldString: { type: "string", description: "Exact string to find and replace (optional if edits is provided)" },
      newString: { type: "string", description: "Replacement string (optional if edits is provided)" },
      startLine: { type: "number", description: "Optional line number to start searching from (1-indexed)" },
      endLine: { type: "number", description: "Optional line number to end searching at (1-indexed)" },
      edits: {
        type: "array",
        description: "Optional list of edits to apply across files.",
        items: {
          type: "object",
          properties: {
            filePath: { type: "string", description: "Path to the file to edit" },
            oldString: { type: "string", description: "Exact string to find and replace" },
            newString: { type: "string", description: "Replacement string" },
            startLine: { type: "number", description: "Optional line number to start searching from (1-indexed)" },
            endLine: { type: "number", description: "Optional line number to end searching at (1-indexed)" },
          },
          required: ["filePath", "oldString", "newString"],
        },
      },
    },
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileEditTools.js");
    return m.editTool.execute(args, cwd, signal);
  },
};

export const writeToFileTool: Tool = {
  name: "write_to_file",
  description: "Create or overwrite file contents concurrently. REQUIRED: use files array even for one file; single-file invocation is disabled in single and multi modes.",
  parameters: {
    type: "object",
    properties: {
      overwrite: { type: "boolean", description: "If true, will overwrite an existing file. If false, will error if the file exists." },
      files: {
        type: "array",
        description: "REQUIRED: list of files to write in bulk, including for one file.",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            filePath: { type: "string", description: "Path to the file to write to" },
            content: { type: "string", description: "The complete content to write to the file" },
            overwrite: { type: "boolean", description: "If true, will overwrite an existing file. If false, will error if the file exists." },
          },
          required: ["filePath", "content"],
        },
      },
    },
    required: ["files"],
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileEditTools.js");
    return m.writeToFileTool.execute(args, cwd, signal);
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
            filePath: { type: "string", description: "Path to the file to edit" },
            targetContent: { type: "string", description: "Exact target content to replace" },
            replacementContent: { type: "string", description: "Replacement content" },
            startLine: { type: "number", description: "Optional start line number (1-indexed). Omit to search the whole file." },
            endLine: { type: "number", description: "Optional end line number (1-indexed). Omit to search the whole file." },
            allowMultiple: { type: "boolean", description: "Allow multiple replacements within range" },
          },
          required: ["filePath", "targetContent", "replacementContent"],
        },
      },
    },
    required: ["edits"],
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileEditTools.js");
    return m.replaceFileContentTool.execute(args, cwd, signal);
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
            filePath: { type: "string", description: "Path to the file to edit" },
            chunks: {
              type: "array",
              description: "List of replacement chunks to apply",
              items: {
                type: "object",
                properties: {
                  targetContent: { type: "string", description: "The exact content to replace" },
                  replacementContent: { type: "string", description: "The replacement content" },
                  startLine: { type: "number", description: "Optional start line number of the block to replace (1-indexed). Omit to search the whole file." },
                  endLine: { type: "number", description: "Optional end line number of the block to replace (1-indexed). Omit to search the whole file." },
                  allowMultiple: { type: "boolean", description: "If true, allow multiple occurrences of targetContent within the line range to be replaced. Default is false." },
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
  execute: async (args, cwd, signal) => {
    const m = await import("./fileEditTools.js");
    return m.multiReplaceFileContentTool.execute(args, cwd, signal);
  },
};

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
            filePath: { type: "string", description: "Path to the file to patch" },
            patchContent: { type: "string", description: "Unified diff or search-replace format block" },
          },
          required: ["filePath", "patchContent"],
          additionalProperties: false,
        },
      },
    },
    required: ["patches"],
    additionalProperties: false,
  },
  execute: async (args, cwd, signal) => {
    const m = await import("./fileEditTools.js");
    return m.applyPatchTool.execute(args, cwd, signal);
  },
};
