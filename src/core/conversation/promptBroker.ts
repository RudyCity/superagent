/**
 * Pending-prompt broker (kernel, P1).
 *
 * One lifetime policy for permission, question and plan prompts: every prompt
 * resolves exactly once, expires into a fail-closed value, and is removed on
 * resolution. The maps currently live in `server.ts`; this module is the seam
 * they will move behind, so the TTL rules can be tested without a server.
 */

export interface PendingPromptEntry<T> {
  resolve: (value: T) => void;
  ownerAgent?: unknown;
  sessionId?: string;
  workspace: string;
}

interface Stored<T> extends PendingPromptEntry<T> {
  timer?: NodeJS.Timeout;
}

export interface PromptBrokerOptions<T> {
  /** Fired after a TTL resolves an entry, so the owner can publish the expiry. */
  onExpire?: (id: string, entry: PendingPromptEntry<T>) => void;
}

export class PromptBroker<T> {
  private store = new Map<string, Stored<T>>();

  constructor(
    private readonly expireValue: T,
    private readonly options: PromptBrokerOptions<T> = {},
  ) {}

  get size(): number {
    return this.store.size;
  }

  /** Id/entry snapshot for owners that must settle or notify per prompt. */
  entries(): Array<[string, PendingPromptEntry<T>]> {
    return [...this.store.entries()];
  }

  add(id: string, entry: PendingPromptEntry<T>, ttlMs?: number): void {
    const stored: Stored<T> = { ...entry };
    if (ttlMs && ttlMs > 0) {
      stored.timer = setTimeout(() => this.expire(id), ttlMs);
      stored.timer.unref?.();
    }
    this.store.set(id, stored);
  }

  get(id: string): PendingPromptEntry<T> | undefined {
    return this.store.get(id);
  }

  has(id: string): boolean {
    return this.store.has(id);
  }

  values(): PendingPromptEntry<T>[] {
    return [...this.store.values()];
  }

  /** Resolves once and removes. A second call is a no-op (never double-resolve). */
  resolve(id: string, value: T): boolean {
    const entry = this.store.get(id);
    if (!entry) return false;
    this.store.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(value);
    return true;
  }

  /** TTL expiry always resolves with the broker's fail-closed value. */
  expire(id: string): boolean {
    const entry = this.store.get(id);
    if (!entry) return false;
    if (!this.resolve(id, this.expireValue)) return false;
    this.options.onExpire?.(id, entry);
    return true;
  }

  resolveAll(predicate: (entry: PendingPromptEntry<T>) => boolean, value: T): number {
    let resolved = 0;
    for (const [id, entry] of [...this.store.entries()]) {
      if (!predicate(entry)) continue;
      if (this.resolve(id, value)) resolved += 1;
    }
    return resolved;
  }

  delete(id: string): boolean {
    const entry = this.store.get(id);
    if (!entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    this.store.delete(id);
    return true;
  }

  clear(): void {
    for (const entry of this.store.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.store.clear();
  }
}
