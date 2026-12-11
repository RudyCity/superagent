/**
 * historyDb — strangler barrel (r-rewrite, Dial 3).
 *
 * This module used to be a single 2,158-line god-file mixing transcripts,
 * workspaces, checkpoints, caches, pinned knowledge, workspace tasks, and
 * lock events. The implementation now lives in per-concept modules:
 *   historyCore.ts           SQLite driver, singleton, statement cache
 *   historySchema.ts         Schema init, migrations, FTS5 + triggers
 *   historySessions.ts       Session/message/compaction persistence
 *   historyLegacy.ts         One-off legacy JSON session import
 *   historyCheckpoints.ts    Checkpoint persistence + legacy import
 *   historyWorkspaces.ts     Workspaces, workspace tasks, input history
 *   historyPinnedKnowledge.ts Pinned knowledge records
 *   historyCaches.ts         Model/tool caches, rate-limit state
 *   historyLockEvents.ts     File-lock audit events
 *
 * New code should import from those modules directly. This barrel exists
 * only so the 45 existing importers keep working during the migration.
 * Expiry: delete this barrel in Phase D of the rewrite once the caller
 * sweep (rg "from \"./historyDb" / "storage/historyDb") is clean.
 */
export { getDaemonRun, insertDaemonRun, listDaemonRuns, updateDaemonRun } from "./daemonRunLedger.js";

export {
  closeHistoryDb,
  createSqliteDb,
  getHistoryDb,
  getHistoryDbPath,
  vacuumDatabase,
} from "./historyCore.js";

export { migrateLegacyTrustedDirs } from "./historySchema.js";

export type { CompactionRecord, MessageRecord, SessionRecord } from "./historySessions.js";
export {
  backupDatabase,
  clearCompactionHistoryInDb,
  deleteSessionFromDb,
  exportSessionToJson,
  getCompactionHistoryFromDb,
  getDatabaseStats,
  getSessionWorkingDirectoryFromDb,
  getSessionsByTagFromDb,
  listSessionsFromDb,
  loadSessionFromDb,
  performRollingBackup,
  pruneExpiredSessions,
  purgeEmptySessionsFromDb,
  recordCompactionToDb,
  saveSessionToDb,
  searchMessagesInDb,
  tagSessionInDb,
} from "./historySessions.js";

export { cleanLegacyJsonFiles, migrateLegacyJsonToDb } from "./historyLegacy.js";

export type { DbCheckpointRecord } from "./historyCheckpoints.js";
export {
  cleanLegacyCheckpointsFiles,
  deleteAllCheckpointsFromDb,
  deleteCheckpointFromDb,
  listCheckpointsFromDb,
  loadCheckpointFromDb,
  migrateLegacyCheckpointsToDb,
  saveCheckpointToDb,
} from "./historyCheckpoints.js";

export type { WorkspaceRecord } from "./historyWorkspaces.js";
export {
  cleanLegacyInputHistoryFiles,
  clearInputHistoryInDb,
  deleteWorkspaceDataFromDb,
  deleteWorkspaceFromDb,
  deleteWorkspaceTaskFromDb,
  getInputHistoryFromDb,
  getWorkspaceFromDb,
  getWorkspaceTasksFromDb,
  getWorkspacesFromDb,
  migrateLegacyInputHistoryToDb,
  pruneExitedWorkspaceTasksFromDb,
  saveInputHistoryToDb,
  saveWorkspaceTaskToDb,
  saveWorkspaceToDb,
} from "./historyWorkspaces.js";

export {
  deleteModelCachesFromDb,
  deleteAllToolSupportCacheFromDb,
  getModelCachesFromDb,
  getRateLimitStateFromDb,
  getToolSupportCacheFromDb,
  loadAllToolSupportCacheFromDb,
  saveModelCachesToDb,
  saveRateLimitStateToDb,
  saveToolSupportCacheToDb,
} from "./historyCaches.js";

export {
  deletePinnedKnowledgeByPinFromDb,
  deletePinnedKnowledgeFromDb,
  deleteSessionFromPinnedKnowledgeDb,
  getAllPinnedKnowledgeFromDb,
  savePinnedKnowledgeToDb,
  updatePinnedKnowledgeTagInDb,
} from "./historyPinnedKnowledge.js";

export type { LockEventDetails } from "./historyLockEvents.js";
export {
  getLockEventHistoryFromDb,
  recordLockEvent,
  recordLockEventBatch,
} from "./historyLockEvents.js";
