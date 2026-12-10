export type AgentTier = "single" | "subagent";

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, cwd: string, signal?: AbortSignal) => Promise<string>;
}

export interface BackgroundTask {
  id: string;
  command: string;
  process: any;
  output: string[];
  logPath?: string;
  hasExited?: boolean;
  exitCode?: number | null;
  /** true for non-headless terminals launched via /terminal — the launcher
   *  process exits immediately but the visible window keeps running. */
  isDetachedWindow?: boolean;
  /** Human-readable label for the window (preset name or first word of cmd) */
  windowLabel?: string;
  autoRetry?: boolean;
  onExit?: string;
  completedAt?: number;
  isHidden?: boolean;
  cwd?: string;
  notifyAgent?: boolean;
}

export type TaskChangeListener = () => void;
export type ActiveOutputListener = (text: string) => void;

export interface ScheduleJob {
  id: string;
  prompt: string;
  timer?: NodeJS.Timeout;
  interval?: NodeJS.Timeout;
}

export interface SubagentType {
  name: string;
  description: string;
  systemPrompt: string;
  toolset?: string;
  baseType?: string;
  enableWriteTools?: boolean;
}

export interface SuperagentType {
  name: string;
  description: string;
  systemPrompt: string;
}

export interface SubagentInstance {
  id: string;
  typeName: string;
  role: string;
  prompt?: string;
  agent: any;
  parentAgent?: any;
  status: "idle" | "running" | "completed" | "paused" | "error" | "waiting" | "quarantined" | "terminated";
  logs: string[];
  result?: string;
  /** Explicit outcome declared in agent report; unverified is not proof of success. */
  reportOutcome?: "completed" | "blocked" | "partial" | "failed" | "cancelled" | "unverified";
  completedAt?: number;
  /**
   * Set when a human cancelled this worker (Esc/Ctrl+C). The board claim is
   * released at that moment, and the pending report path must not overwrite the
   * terminated status or re-join the board.
   */
  cancelledAt?: number;
  /** Wall-clock start of the current run; pause-aware deadlines subtract pausedTotalMs. */
  startedAt?: number;
  /** Set while cooperatively paused via manage_subagents pause; cleared on resume. */
  pausedAt?: number;
  /** Accumulated paused duration (ms) excluded from deadline/stall budgets. */
  pausedTotalMs?: number;
  /** Status to restore on resume. */
  prePauseStatus?: "running" | "waiting";
  tokenUsage?: { prompt: number; completion: number };
  parentId?: string;
  /** Chat session id of the primary agent that spawned this worker; scopes disk transcripts to that session. */
  parentSessionId?: string;
  historyFilePath?: string;
  speed?: number;
  violations?: ViolationRecord[];
  fileScope?: readonly string[];
}

/**
 * Record of an illegal operation detected by a child agent and reported
 * to its parent in multi-agent mode.
 */
export interface ViolationRecord {
  timestamp: number;
  /** Machine-readable reason code, e.g. "master_direct_modify_blocked" */
  reason: string;
  /** Which tool triggered the violation */
  toolName: string;
  /** Human-readable description of the violation */
  description: string;
  /** Severity level: "warning" for soft blocks, "critical" for hard policy violations */
  severity: "warning" | "critical";
  /** Optional metadata (filePath, command, worktreePath, etc.) */
  meta?: Record<string, unknown>;
}

export interface QuestionItem {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
  inputType?: "select" | "text" | "password";
}

export type QuestionHandler = (
  question: string | QuestionItem[],
  options?: string[],
  isMultiSelect?: boolean,
  initialCheckedIndices?: number[],
  inputType?: "select" | "text" | "password"
) => Promise<string | string[]>;
