/**
 * Ambient YOLO policy for subagents.
 *
 * A subagent inherits the session's auto-approval only when its job genuinely
 * executes commands; read-only and documentation roles must still hit the
 * normal approval path so a doc writer can never kill a process or run a
 * destructive shell command just because the parent session is in YOLO.
 */
export const AMBIENT_YOLO_INHERIT_ROLES: ReadonlySet<string> = new Set([
  "coder",
  "devops-engineer",
  "performance-engineer",
  "software-tester",
  "chrome-agent",
]);

/**
 * Name fragments that mark a custom subagent role as command-executing.
 * Custom definitions such as "python-coder" are matched by these fragments.
 */
const AMBIENT_YOLO_INHERIT_PATTERNS: readonly string[] = [
  "coder",
  "chrome",
  "tester",
  "devops",
  "performance",
  "benchmark",
  "browser",
];

function normalizeSubagentTypeName(typeName?: string): string {
  return typeof typeName === "string" ? typeName.trim().toLowerCase() : "";
}

/**
 * Decide whether a subagent role may inherit the parent session's ambient
 * YOLO mode. Only command-executing roles qualify; everything else keeps the
 * normal approval path.
 */
export function subagentInheritsAmbientYolo(typeName?: string): boolean {
  const normalized = normalizeSubagentTypeName(typeName);
  if (!normalized) return false;
  if (AMBIENT_YOLO_INHERIT_ROLES.has(normalized)) return true;
  return AMBIENT_YOLO_INHERIT_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/**
 * One-sentence explanation of the ambient YOLO decision for a subagent role,
 * suitable for logs, permission prompts, and delegation reports.
 */
export function describeSubagentYoloPolicy(typeName?: string): string {
  const normalized = normalizeSubagentTypeName(typeName);

  if (!normalized) {
    return "Unnamed subagent does not inherit ambient YOLO mode because no command-executing role was specified, so it uses the normal approval path.";
  }

  if (AMBIENT_YOLO_INHERIT_ROLES.has(normalized)) {
    return `Subagent "${normalized}" inherits ambient YOLO mode because it is a built-in role that executes commands.`;
  }

  const matchedPattern = AMBIENT_YOLO_INHERIT_PATTERNS.find((pattern) =>
    normalized.includes(pattern)
  );
  if (matchedPattern) {
    return `Subagent "${normalized}" inherits ambient YOLO mode because its name matches the "${matchedPattern}" command-executing heuristic.`;
  }

  return `Subagent "${normalized}" does not inherit ambient YOLO mode because it is treated as a read-only role that needs the normal approval path.`;
}

/**
 * The simple-task modification confirm emitted by ToolExecutor is a
 * permission gate, not a genuine question: exact text prefix plus a Yes/No
 * option pair. Main-process Full YOLO policy may answer it without
 * prompting the human; generic ask_question calls never match this shape.
 */
export function isSimpleTaskModifyConfirm(question: unknown, options?: readonly string[]): boolean {
  return typeof question === "string"
    && question.startsWith("Agent is about to modify")
    && Array.isArray(options)
    && options.length === 2
    && options[0] === "Yes"
    && options[1] === "No";
}
