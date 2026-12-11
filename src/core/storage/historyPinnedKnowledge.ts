import {
  deletePinnedKnowledgeByPinRecord,
  deletePinnedKnowledgeBySessionRecord,
  deletePinnedKnowledgeRecord,
  getAllPinnedKnowledgeRecords,
  savePinnedKnowledgeRecord,
  updatePinnedKnowledgeTagRecord,
} from "./memoryRepo.js";

/**
 * Pinned-knowledge storage facade (r-rewrite Phase D-3).
 *
 * The implementation moved to MemoryRepo (`memory_records`, kind='pinned');
 * these names are retained so existing callers (pinnedKnowledge facade,
 * D-1 sweep) keep working unchanged. Legacy `pinned_knowledge` rows are
 * imported by MemoryRepo.ensureMemoryRepoMigrated().
 */

export function savePinnedKnowledgeToDb(entry: any): void {
  savePinnedKnowledgeRecord(entry);
}

export function deletePinnedKnowledgeFromDb(id: string): void {
  deletePinnedKnowledgeRecord(id);
}

export function deletePinnedKnowledgeByPinFromDb(sourceSessionPath: string, contentPreview: string): void {
  deletePinnedKnowledgeByPinRecord(sourceSessionPath, contentPreview);
}

export function updatePinnedKnowledgeTagInDb(sourceSessionPath: string, contentPreview: string, tag: string): void {
  updatePinnedKnowledgeTagRecord(sourceSessionPath, contentPreview, tag);
}

export function deleteSessionFromPinnedKnowledgeDb(sourceSessionPath: string): number {
  return deletePinnedKnowledgeBySessionRecord(sourceSessionPath);
}

export function getAllPinnedKnowledgeFromDb(): any[] {
  return getAllPinnedKnowledgeRecords();
}
