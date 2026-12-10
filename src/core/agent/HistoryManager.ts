import path from "path";
import { clearHistoryCache, getSettings, getCurrentWorkspaceIdentifier, generateSessionId } from "../config.js";
import { getRMemoryClient, getRMemoryProjectId, getRMemorySessionKey, isRmemoryActive } from "../rmemoryUtil.js";
import { contentToString } from "../conversation.js";
import type { Agent } from "../agent.js";
import { createBrainSession } from "../brain/brainWorkspace.js";
import { bindBrainProject } from "../brain/brainProvenance.js";
import { decideHistoryResume } from "./historyBinding.js";

function bindBrainToSession(agent: Agent): void {
  // Only owner-facing conversation sessions allocate a persistent Brain.
  // Subagents continue to use their delegated workspace and cannot create
  // a new owner namespace implicitly.
  if (agent.tier !== "single") return;
  if (!agent.sessionId) return;
  try {
    createBrainSession("local-cli", agent.sessionId);
    bindBrainProject("local-cli", agent.sessionId, agent.workingDirectory);
    // Reconcile a bounded set of persisted Bridge jobs when the session
    // reopens; never retry or spawn a new delegation implicitly.
    const id=agent.sessionId;
    void import("../brain/brainTaskRecovery.js").then(module=>{
      module.recoverBrainSessionOnResume("local-cli",id);
    }).catch(()=>{});
  } catch (error) {
    agent.writeToLogFile("WARN", `Brain workspace initialization failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export class HistoryManager {
  /**
   * P1-1: in-flight save per agent. A single loop iteration used to call
   * saveHistory() up to 11 times, each doing a full JSON.stringify + SQLite
   * write of the whole transcript. Concurrent callers now share one write, and
   * a call that arrives while a write is running schedules exactly one trailing
   * write so the final state is never lost.
   */
  private static inFlightSaves = new WeakMap<Agent, Promise<void>>();
  private static pendingSaves = new WeakSet<Agent>();
  /** Last successfully persisted transcript per agent, for dirty-checking. */
  private static lastSavedDigests = new WeakMap<Agent, { path: string; digest: string }>();

  public static async loadHistory(agent: Agent, autoResume: boolean | string = false): Promise<void> {
    const resolved = agent.resolveHistoryFilePath(autoResume);
    // A chat belongs to one workspace. Refuse to open it from another cwd unless
    // the caller explicitly opted into a move; otherwise the CLI and T-Line
    // would both write the same transcript from different projects.
    if (agent.tier === "single" && !agent.allowWorkspaceMove) {
      const decision = decideHistoryResume({
        historyFilePath: resolved, targetWorkspace: agent.workingDirectory,
      });
      if (!decision.allow) throw new Error(decision.reason);
    }
    (agent as any).currentHistoryFilePath = resolved;
    if (agent.tier === "single") {
      process.env.SUPERAGENT_SESSION_PATH = resolved;
    }
    agent.sessionId = path.basename(resolved, ".json");
    bindBrainToSession(agent);
    if (agent.tier === "single") {
      try {
        const { updateProcessActivity } = await import("../tools/state.js");
        updateProcessActivity({ sessionId: agent.sessionId });
      } catch {}
    }
    await agent.conversation.loadFromFile(resolved);
    await agent.conversation.rebindContextManagerForSession(resolved);
  }

  public static async loadHistoryFromPath(agent: Agent, filePath: string): Promise<void> {
    if (agent.tier === "single" && !agent.allowWorkspaceMove) {
      const decision = decideHistoryResume({
        historyFilePath: filePath, targetWorkspace: agent.workingDirectory,
      });
      if (!decision.allow) throw new Error(decision.reason);
    }
    (agent as any).currentHistoryFilePath = filePath;
    if (agent.tier === "single") {
      process.env.SUPERAGENT_SESSION_PATH = filePath;
    }
    agent.sessionId = path.basename(filePath, ".json");
    bindBrainToSession(agent);
    if (agent.tier === "single") {
      try {
        const { updateProcessActivity } = await import("../tools/state.js");
        updateProcessActivity({ sessionId: agent.sessionId });
      } catch {}
    }
    await agent.conversation.loadFromFile(filePath);
    await agent.conversation.rebindContextManagerForSession(filePath);
  }

  public static async saveHistory(agent: Agent): Promise<void> {
    // P1-1: coalesce concurrent saves. If a write is already running for this
    // agent, mark that one more is needed and await the running write instead of
    // starting a second full serialization.
    const running = this.inFlightSaves.get(agent);
    if (running) {
      this.pendingSaves.add(agent);
      await running;
      return;
    }

    // The in-flight entry stays registered for the WHOLE loop (including the
    // trailing pass), so there is no window in which a third caller could start
    // a competing write. The loop is bounded: each pass clears the pending flag
    // before writing, so it runs at most once more per arriving caller.
    const run = (async () => {
      try {
        do {
          this.pendingSaves.delete(agent);
          await this.performSave(agent);
        } while (this.pendingSaves.has(agent));
      } finally {
        this.inFlightSaves.delete(agent);
      }
    })();
    this.inFlightSaves.set(agent, run);
    await run;
  }

  private static async performSave(agent: Agent): Promise<void> {
    let historyPath = (agent as any).currentHistoryFilePath;
    if (!historyPath) {
      historyPath = agent.resolveHistoryFilePath(agent.sessionId || false);
      (agent as any).currentHistoryFilePath = historyPath;
    }
    if (agent.tier === "single") {
      process.env.SUPERAGENT_SESSION_PATH = historyPath;
    }
    if (!agent.sessionId && historyPath) {
      agent.sessionId = path.basename(historyPath, ".json");
    }
    bindBrainToSession(agent);

    // Dirty-check: callers save after almost every mutation, including
    // retries that restore the exact prior transcript. If the digest matches
    // the last successful save for this path, the SQLite rewrite (and the
    // RMemory rescan over the whole transcript) would only re-persist the
    // same bytes. Digest computation is one JSON pass vs. the save's
    // per-message stringify + DB writes + anchor truncate.
    const digest = agent.conversation.getTranscriptDigest();
    const lastSaved = this.lastSavedDigests.get(agent);
    if (lastSaved && lastSaved.path === historyPath && lastSaved.digest === digest) {
      return;
    }

    let rmemorySynced = true;
    try {
      await this.syncConversationToRmemory(agent);
    } catch (err: any) {
      rmemorySynced = false;
      agent.writeToLogFile("WARN", `Failed to incrementally sync conversation to RMemory: ${err.message}`);
    }

    const wsIdentifier = getCurrentWorkspaceIdentifier(agent.workingDirectory);
    await agent.conversation.saveToFile(historyPath, wsIdentifier);
    clearHistoryCache();
    // Only mark clean when the RMemory sync also succeeded (or is inactive);
    // a failed sync must retry on the next save even if the transcript is
    // unchanged since this write.
    if (rmemorySynced) {
      this.lastSavedDigests.set(agent, { path: historyPath, digest });
    }
  }

  public static saveHistorySync(agent: Agent): void {
    let historyPath = (agent as any).currentHistoryFilePath;
    if (!historyPath) {
      historyPath = agent.resolveHistoryFilePath(agent.sessionId || false);
      (agent as any).currentHistoryFilePath = historyPath;
    }
    if (agent.tier === "single") {
      process.env.SUPERAGENT_SESSION_PATH = historyPath;
    }
    if (!agent.sessionId && historyPath) {
      agent.sessionId = path.basename(historyPath, ".json");
    }
    bindBrainToSession(agent);

    const wsIdentifier = getCurrentWorkspaceIdentifier(agent.workingDirectory);
    agent.conversation.saveToFileSync(historyPath, wsIdentifier);
    clearHistoryCache();
  }

  public static async clearHistory(agent: Agent): Promise<void> {
    agent.conversation.clear();
    (agent as any).textLogBuffer = "";
    (agent as any).pendingMessagesQueue = [];
    agent.lastSpeed = null;
    agent.wasRunningBeforeAbort = false;
    const freshSessionId = generateSessionId();
    agent.sessionId = freshSessionId;
    const resolved = agent.resolveHistoryFilePath(freshSessionId);
    (agent as any).currentHistoryFilePath = resolved;
    if (agent.tier === "single") {
      process.env.SUPERAGENT_SESSION_PATH = resolved;
    }
    agent.sessionId = path.basename(resolved, ".json");
    bindBrainToSession(agent);
    if (agent.tier === "single") {
      try {
        const { updateProcessActivity } = await import("../tools/state.js");
        updateProcessActivity({ sessionId: agent.sessionId });
      } catch {}
    }
    await this.saveHistory(agent);
  }

  public static async syncConversationToRmemory(agent: Agent): Promise<void> {
    if (!(await isRmemoryActive())) return;

    const client = getRMemoryClient(3000);
    const historyPath = agent.getCurrentHistoryFilePath();
    const sessionKey = getRMemorySessionKey(historyPath);

    const messages = agent.conversation.getMessages();
    const lastCaptured = agent.conversation.lastCapturedTimestamp || 0;

    const newMessages = messages
      .filter((m) =>
        (m.role === "user" || m.role === "assistant") &&
        m.timestamp >= lastCaptured &&
        !contentToString(m.content).includes("[System Conversation Summary]") &&
        !contentToString(m.content).includes("[Emergency Summary - Context Pruned]")
      )
      .map((m) => {
        const rawContent = contentToString(m.content).trim();
        const content = rawContent.length > 0
          ? rawContent
          : (m.toolCalls && m.toolCalls.length > 0
            ? `[Tool invocation: ${m.toolCalls.map((t) => t.name).join(", ")}]`
            : "[empty message]");
        return {
          role: m.role as "user" | "assistant",
          content,
          timestamp: new Date(m.timestamp || Date.now()).toISOString(),
        };
      });

    if (newMessages.length > 0) {
      agent.writeToLogFile("INFO", `Incrementally syncing ${newMessages.length} new messages to RMemory (session: ${sessionKey})...`);
      await client.addConversation({
        session_id: sessionKey,
        projectId: getRMemoryProjectId(agent.worktreePath || agent.workingDirectory || process.cwd()),
        messages: newMessages,
      });
      const maxTs = Math.max(...messages.map((m) => m.timestamp || 0));
      if (maxTs > lastCaptured) {
        agent.conversation.lastCapturedTimestamp = maxTs;
      }
    }
  }
}
