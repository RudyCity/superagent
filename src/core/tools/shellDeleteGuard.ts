import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  canonicalizePath,
  isAncestorOrSame,
  isSamePath,
  resolveGitCommonDirectory,
  resolveGitDirectory,
} from "./pathContainment.js";

export type ShellDeleteAction = "allow" | "audit" | "block";

export interface ShellDeleteAssessment {
  action: ShellDeleteAction;
  reason?: string;
  /** Literal targets found in destructive segments, after quote removal. */
  targets: string[];
}

interface DestructiveSegment {
  command: string;
  targets: string[];
  dynamic: boolean;
}

const SEGMENT_SPLIT = /\|\||&&|;|\r?\n/;

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const char of segment) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function isDynamicToken(token: string): boolean {
  return /[$%`*?[\]]/.test(token);
}

/** Strip a glob and keep the deepest literal directory prefix (`.tmp/*` -> `.tmp`). */
function literalGlobBase(token: string): string | null {
  const metaIndex = token.search(/[*?[]/);
  if (metaIndex < 0) return token;
  const prefix = token.slice(0, metaIndex);
  if (!prefix || prefix === token) return null;
  return prefix.replace(/[\\/]+$/, "") || path.parse(token).root;
}

function classifySegment(segment: string): DestructiveSegment | null {
  const tokens = tokenize(segment.trim());
  if (!tokens.length) return null;
  const executable = path.basename(tokens[0]).toLowerCase().replace(/\.exe$/, "");
  const flags = tokens.slice(1);

  const collect = (isFlag: (token: string) => boolean): { targets: string[]; dynamic: boolean } => {
    const targets: string[] = [];
    let dynamic = false;
    for (const token of flags) {
      if (isFlag(token)) continue;
      if (isDynamicToken(token)) {
        dynamic = true;
        const base = literalGlobBase(token);
        if (base) targets.push(base);
        continue;
      }
      targets.push(token);
    }
    return { targets, dynamic };
  };

  if (executable === "rm") {
    const recursive = flags.some((token) => /^-{1,2}(?:[a-z]*r[a-z]*|recursive)$/i.test(token));
    if (!recursive) return null;
    return { command: executable, ...collect((token) => token.startsWith("-")) };
  }

  if (executable === "remove-item" || executable === "ri" || executable === "del" || executable === "erase") {
    const recursive = flags.some((token) => /^-(?:rec[^-]*|r)$/i.test(token) || /^\/s(?:\s|$)/i.test(token));
    if (!recursive) return null;
    return {
      command: executable,
      ...collect((token) => token.startsWith("-") || /^\/(?:s|q|f|p|a)(?:$|:)/i.test(token)),
    };
  }

  if (executable === "rmdir" || executable === "rd") {
    const recursive = flags.some((token) => /^-(?:rec[^-]*|r)$/i.test(token) || /^\/s$/i.test(token));
    if (!recursive) return null;
    return {
      command: executable,
      ...collect((token) => token.startsWith("-") || /^\/[sq]$/i.test(token)),
    };
  }

  if (executable === "robocopy") {
    const mirror = flags.some((token) => /^\/(?:mir|purge)$/i.test(token));
    if (!mirror) return null;
    // robocopy <source> <destination> <files...> [/MIR]; the destination is the second operand.
    const operands = collect((token) => token.startsWith("/")).targets;
    return {
      command: executable,
      targets: operands.length >= 2 ? [operands[1]!] : [],
      dynamic: operands.length < 2,
    };
  }

  return null;
}

function shellDeleteAuditPath(): string {
  const configured = process.env.SUPERAGENT_CONFIG_DIR?.trim();
  const root = configured || path.join(os.homedir(), ".superagent-r");
  return path.join(root, "logs", "shell-delete-audit.jsonl");
}

function recordShellDelete(entry: Record<string, unknown>): void {
  try {
    const auditPath = shellDeleteAuditPath();
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    fs.appendFileSync(auditPath, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, "utf8");
  } catch {
    // Auditing must never change the outcome of the command.
  }
}

function guardedTarget(target: string, cwd: string, workspaceRoot: string): string | null {
  const resolved = canonicalizePath(path.resolve(cwd, target.replace(/^~(?=$|[\\/])/, os.homedir())));
  const root = canonicalizePath(workspaceRoot);
  const gitPointer = canonicalizePath(path.join(root, ".git"));
  const gitDir = resolveGitDirectory(root);
  const commonDir = resolveGitCommonDirectory(gitDir);
  const volumeRoot = canonicalizePath(path.parse(root).root);

  if (isSamePath(resolved, volumeRoot)) {
    return `Refusing to recursively delete the volume root: ${resolved}`;
  }
  if (isSamePath(resolved, gitPointer) || (gitDir && isSamePath(resolved, gitDir))) {
    return `Refusing to recursively delete the repository git metadata: ${resolved}`;
  }
  if (commonDir && isSamePath(resolved, commonDir)) {
    return `Refusing to recursively delete the repository git metadata: ${resolved}`;
  }
  if (isAncestorOrSame(resolved, root)) {
    return `Refusing to recursively delete "${resolved}": it contains the workspace at ${root}`;
  }
  return null;
}

/**
 * Inspect a shell command for a recursive delete before it reaches the shell.
 * A literal target that resolves to the workspace root, its `.git`, the volume
 * root, or an ancestor of the workspace is refused; dynamic targets (variables,
 * globs with an unprotected base) are audited, and ordinary deletes such as
 * `rm -rf node_modules` stay allowed.
 */
export function assessShellDeleteCommand(
  command: string,
  options: { cwd: string; workspaceRoot?: string },
): ShellDeleteAssessment {
  const workspaceRoot = options.workspaceRoot || options.cwd;
  const segments = command.split(SEGMENT_SPLIT).map((segment) => segment.split("|")).flat();
  const destructive = segments.map(classifySegment).filter((segment): segment is DestructiveSegment => segment !== null);
  if (!destructive.length) return { action: "allow", targets: [] };

  const targets = destructive.flatMap((segment) => segment.targets);
  for (const segment of destructive) {
    for (const target of segment.targets) {
      const reason = guardedTarget(target, options.cwd, workspaceRoot);
      if (reason) {
        recordShellDelete({ action: "block", command, cwd: options.cwd, target, reason });
        return { action: "block", reason, targets };
      }
    }
  }

  const dynamic = destructive.some((segment) => segment.dynamic) || targets.length === 0;
  if (dynamic) {
    recordShellDelete({ action: "audit", command, cwd: options.cwd, targets, reason: "dynamic or missing literal target" });
    return {
      action: "audit",
      reason: "destructive command with a dynamic target; resolved targets could not be proven safe",
      targets,
    };
  }

  return { action: "allow", targets };
}
