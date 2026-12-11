import {
  filterEligibleMemoryRecords,
  type AtomicMemoryForReview,
  type MemoryRecallFilterResult,
} from "./memoryLifecycle.js";

/**
 * RecallService — the single RMemory recall governance path (r-rewrite
 * Phase D-4).
 *
 * Two pipelines used to recall atomic memories with divergent rules:
 * bootstrap (`HistoryCompactor.prepopulateRmemoryContext`) went through the
 * canonical `filterEligibleMemoryRecords`, while compaction recall
 * (`RMemoryStrategy`) hand-copied a subset of the same scope/conflict/
 * freshness logic. Both now delegate here, so scope filtering, conflict
 * detection, and freshness assessment exist exactly once — in
 * memoryLifecycle — for bootstrap, compaction, HTTP, CLI and tools alike.
 *
 * Fetch and governance are separate steps so callers that cache settled
 * fetch results (RMemoryStrategy's 60s recall cache) still re-apply
 * governance on every execute, exactly as before.
 */

export interface AtomicRecallClient {
  searchAtomic(args: { query: string; limit: number; projectId: string }): Promise<{ items?: any[] }>;
}

export interface RecallGovernanceOptions {
  projectId: string;
  scope?: "all" | "project" | "global";
  now?: number | Date | string;
}

export interface RecallAtomicResult<T extends AtomicMemoryForReview> extends MemoryRecallFilterResult<T> {
  retrievedCount: number;
}

export class RecallService {
  /** Canonical scope + conflict + freshness governance over already-fetched items. */
  applyGovernance<T extends AtomicMemoryForReview>(
    items: T[],
    options: RecallGovernanceOptions,
  ): MemoryRecallFilterResult<T> {
    return filterEligibleMemoryRecords(items, options);
  }

  /** Fetch half: raw atomic search, no governance applied. */
  async fetchAtomic(
    client: AtomicRecallClient,
    query: string,
    options: { projectId: string; limit: number },
  ): Promise<any[]> {
    const res = await client.searchAtomic({ query, limit: options.limit, projectId: options.projectId });
    return (res?.items ?? []) as any[];
  }

  /** Fetch + governance in one call (bootstrap recall). */
  async recallAtomic<T extends AtomicMemoryForReview = any>(
    client: AtomicRecallClient,
    query: string,
    options: RecallGovernanceOptions & { limit: number },
  ): Promise<RecallAtomicResult<T>> {
    const retrieved = (await this.fetchAtomic(client, query, options)) as T[];
    const governed = this.applyGovernance(retrieved, options);
    return { ...governed, retrievedCount: retrieved.length };
  }
}

export const recallService = new RecallService();
