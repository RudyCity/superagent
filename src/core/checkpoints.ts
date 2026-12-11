import fs from "fs/promises";
import path from "path";
import { execSync } from "child_process";
import { execa } from "execa";
import { clearHistoryCache } from "./config.js";
import { Message } from "./conversation.js";
import { backgroundTasks, subagentInstances, notifyTasksChanged, notifySubagentsChanged, isTaskInWorkspace } from "./tools/state.js";
import { tryStatSync } from "./tools/helpers.js";
import { killProcessTree } from "./tools/shellTools.js";
import { saveCheckpointToDb, loadCheckpointFromDb, listCheckpointsFromDb, deleteCheckpointFromDb, deleteAllCheckpointsFromDb } from "./storage/historyCheckpoints.js";
import { saveSessionToDb, loadSessionFromDb } from "./storage/historySessions.js";

export interface Checkpoint {
  id: string;
  name: string;
  timestamp: number;
  sessionFilePath: string;
  messages: Message[];
  gitSha?: string;
}

/**
 * Gets the current short git SHA from the repository.
 */
export async function getGitSha(cwd?: string): Promise<string | undefined> {
  try {
    const res = await execa("git", ["rev-parse", "--short", "HEAD"], {
      cwd: cwd || process.cwd(),
      reject: false, windowsHide: true,
    });
    return res.stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Saves a new checkpoint to SQLite database.
 */
export async function createCheckpoint(
  sessionFilePath: string,
  name: string,
  messages: Message[],
  workingDirectory?: string
): Promise<Checkpoint> {
  const sessionId = path.basename(sessionFilePath, ".json");

  const gitSha = await getGitSha(workingDirectory);
  const timestamp = Date.now();
  const id = `chk_${timestamp}`;

  const checkpoint: Checkpoint = {
    id,
    name,
    timestamp,
    sessionFilePath,
    messages: [...messages],
    gitSha,
  };

  saveCheckpointToDb({
    id,
    name,
    sessionId,
    sessionFilePath,
    timestamp,
    messagesJson: JSON.stringify(messages),
    gitSha,
  });

  return checkpoint;
}

/**
 * Lists all checkpoints for the active session from SQLite, sorted by newest first.
 */
export async function listCheckpointsForSession(
  sessionFilePath: string
): Promise<Checkpoint[]> {
  const sessionId = path.basename(sessionFilePath, ".json");
  const records = listCheckpointsFromDb(sessionId);

  return records.map((r) => {
    let msgs: Message[] = [];
    try { msgs = JSON.parse(r.messagesJson); } catch {}
    return {
      id: r.id,
      name: r.name,
      timestamp: r.timestamp,
      sessionFilePath: r.sessionFilePath,
      messages: msgs,
      gitSha: r.gitSha,
    };
  });
}

/**
 * Restores a checkpoint to the main session.
 */
export async function restoreCheckpoint(
  checkpointId: string,
  sessionFilePath: string
): Promise<Checkpoint> {
  const sessionId = path.basename(sessionFilePath, ".json");
  let resolvedId = checkpointId;
  if (checkpointId.includes("checkpoint_")) {
    const match = checkpointId.match(/checkpoint_(\d+)(?:\.json)?$/);
    if (match) {
      resolvedId = `chk_${match[1]}`;
    }
  }
  const cpRecord = loadCheckpointFromDb(resolvedId);

  if (!cpRecord) {
    throw new Error(`Checkpoint "${checkpointId}" not found in database.`);
  }

  let checkpointMessages: Message[] = [];
  try { checkpointMessages = JSON.parse(cpRecord.messagesJson); } catch {}

  const current = loadSessionFromDb(sessionId);

  const msgs = checkpointMessages.map((m: any, idx: number) => ({
    sessionId,
    role: m.role || "user",
    content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    toolCalls: m.toolCalls ? JSON.stringify(m.toolCalls) : undefined,
    toolResults: m.toolResults ? JSON.stringify(m.toolResults) : undefined,
    reasoning: m.reasoning,
    timestamp: m.timestamp || Date.now(),
    sequenceOrder: idx,
  }));

  const userMsgs = msgs.filter((m) => m.role === "user");
  const lastUser = userMsgs[userMsgs.length - 1];
  const preview = lastUser
    ? lastUser.content.slice(0, 60).replace(/\n/g, " ") + (lastUser.content.length > 60 ? "…" : "")
    : current.session?.preview || "";

  saveSessionToDb(
    {
      id: sessionId,
      filePath: sessionFilePath,
      displayName: current.session?.displayName || sessionId,
      messageCount: msgs.length,
      lastModified: Date.now(),
      preview,
      workingDirectory: current.session?.workingDirectory,
      activePreset: current.session?.activePreset,
      extraData: current.session?.extraData,
    },
    msgs
  );

  // Ensure session directory exists
  try {
    await fs.mkdir(path.dirname(sessionFilePath), { recursive: true });
  } catch {}

  clearHistoryCache();

  return {
    id: cpRecord.id,
    name: cpRecord.name,
    timestamp: cpRecord.timestamp,
    sessionFilePath: cpRecord.sessionFilePath,
    messages: checkpointMessages,
    gitSha: cpRecord.gitSha,
  };
}

/**
 * Deletes all checkpoints associated with a session (for /new or /clear cleanup).
 */
export async function deleteCheckpointsForSession(
  sessionFilePath: string
): Promise<void> {
  const sessionId = path.basename(sessionFilePath, ".json");
  deleteAllCheckpointsFromDb(sessionId);

  const sessionDir = path.dirname(sessionFilePath);

  const checkpointsDir = path.join(sessionDir, "checkpoints");
  // 1 syscall via statSync instead of existsSync, then we pass the
  // path straight to `fs.rm({ force: true })` which is itself a
  // no-op if the path is missing.
  if (tryStatSync(checkpointsDir)?.isDirectory()) {
    try { await fs.rm(checkpointsDir, { recursive: true, force: true }); } catch {}
  }

  const tasksLogDir = path.join(sessionDir, "tasks");
  if (tryStatSync(tasksLogDir)?.isDirectory()) {
    try { await fs.rm(tasksLogDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Terminates all running background tasks and subagents.
 */
export function terminateActiveTasksAndSubagents(workspacePath: string = process.cwd()): void {
  // 1. Kill background tasks
  for (const [id, task] of backgroundTasks.entries()) {
    if (isTaskInWorkspace(task.cwd, workspacePath)) {
      try { killProcessTree(task.process.pid); } catch {}
      backgroundTasks.delete(id);
    }
  }
  notifyTasksChanged();

  // 2. Terminate running subagents
  for (const [id, inst] of subagentInstances.entries()) {
    if (inst.status === "running") {
      try { inst.agent.abort(); } catch {}
      inst.status = "terminated";
      inst.result = "[Cancelled due to checkpoint restore]";
    }
  }
  notifySubagentsChanged();
}

/**
 * Restores a checkpoint by its ID.
 */
export async function restoreCheckpointById(
  id: string,
  sessionFilePath: string
): Promise<Checkpoint | undefined> {
  return await restoreCheckpoint(id, sessionFilePath);
}

/**
 * Deletes a single checkpoint by its ID.
 * Returns true if the checkpoint was found and deleted, false otherwise.
 */
export async function deleteCheckpointById(
  id: string,
  sessionFilePath: string
): Promise<boolean> {
  return deleteCheckpointFromDb(id);
}
