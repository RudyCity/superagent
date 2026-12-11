import { runMemoryRetentionSweep } from "../memoryRetentionSweep.js";
import { pruneExpiredSessions } from "../storage/historySessions.js";

const USAGE =
  "Usage:\n" +
  "  superagent memory sweep [--apply] [--workspace <path>] [--limit <n>]\n" +
  "  superagent memory prune [--days <n>] [--apply]";

export async function handleMemorySweepCliCommand(args: string[]): Promise<number> {
  const subcommand = args[0]?.toLowerCase();

  // Destructive history.db reclamation is a separate, explicit opt-in command.
  // The scheduled daemon sweep only reports what a prune would remove.
  if (subcommand === "prune") {
    const daysIndex = args.indexOf("--days");
    const parsedDays = daysIndex >= 0 && args[daysIndex + 1] ? Number(args[daysIndex + 1]) : 90;
    if (!Number.isSafeInteger(parsedDays) || parsedDays < 1) {
      console.error("--days must be a positive integer.");
      return 2;
    }
    const apply = args.includes("--apply");
    try {
      const result = pruneExpiredSessions(parsedDays, !apply);
      console.log(JSON.stringify({ ...result, applied: apply }, null, 2));
      if (!apply) {
        console.error("Dry run. Re-run with --apply to delete these sessions permanently.");
      }
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("History prune failed: " + message);
      return 1;
    }
  }

  if (subcommand !== "sweep") {
    console.error(USAGE);
    return 2;
  }
  const apply = args.includes("--apply");
  const workspaceIndex = args.findIndex((arg) => arg === "--workspace" || arg === "-w");
  const projectPath = workspaceIndex >= 0 && args[workspaceIndex + 1]
    ? args[workspaceIndex + 1]
    : process.cwd();
  const limitIndex = args.indexOf("--limit");
  const parsedLimit = limitIndex >= 0 && args[limitIndex + 1] ? Number(args[limitIndex + 1]) : undefined;
  if (parsedLimit !== undefined && (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 500)) {
    console.error("--limit must be an integer from 1 to 500.");
    return 2;
  }
  try {
    const result = await runMemoryRetentionSweep({
      projectPath,
      apply,
      ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    });
    console.log(JSON.stringify(result, null, 2));
    return (result.failed ?? 0) > 0 ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Memory retention sweep failed: " + message);
    return 1;
  }
}
