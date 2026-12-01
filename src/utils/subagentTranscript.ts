/**
 * subagentTranscript.ts — Pure transcript builder for a subagent instance.
 *
 * Used by both the TUI subagent view and `/agents logs <id>` so a worker's
 * process reads the same everywhere. Kept free of Ink/React so CLI commands can
 * import it without pulling the renderer.
 */

export interface SubagentTranscriptOptions {
  /** 0 or omitted keeps the whole transcript. */
  maxLines?: number;
}

export function buildSubagentTranscript(
  inst: any,
  opts: SubagentTranscriptOptions = {}
): string[] {
  if (!inst) return ["(subagent not found — it may have been terminated)"];

  const lines: string[] = [];
  lines.push(
    `🤖 SUBAGENT ${inst.id} — ${inst.typeName ?? "?"} / ${inst.role ?? "?"} (${inst.status ?? "?"})`
  );

  const prompt = String(inst.prompt ?? "").trim();
  if (prompt) {
    lines.push("");
    lines.push("PROMPT");
    for (const line of prompt.split(/\r?\n/)) lines.push(`  ${line}`);
  }

  lines.push("");
  lines.push("PROCESS");
  const rawLog = Array.isArray(inst.logs) ? inst.logs.join("") : String(inst.logs ?? "");
  const logLines = rawLog.split(/\r?\n/);
  while (logLines.length > 0 && logLines[logLines.length - 1].trim() === "") logLines.pop();
  if (logLines.length === 0) {
    lines.push("  (no process output captured yet)");
  } else {
    lines.push(...logLines);
  }

  const report = String(inst.result ?? "").trim();
  if (report && inst.status !== "running") {
    lines.push("");
    lines.push("REPORT");
    for (const line of report.split(/\r?\n/)) lines.push(line);
  }

  const max = opts.maxLines ?? 0;
  return max > 0 && lines.length > max ? lines.slice(lines.length - max) : lines;
}
