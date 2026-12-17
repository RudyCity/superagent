/**
 * historySearch.ts — compatibility re-exports for the history search service.
 */
export { searchMessagesInDb } from "./storage/historySessions.js";
export {
  clearSemanticSearchCache,
  cleanTranscriptForLLM,
  computeBm25FuzzyScore,
  fuzzyScore,
  searchHistory,
} from "./historySearchService.js";
