/**
 * teamFileScope.ts — how a team worker's enforced write scope is derived.
 *
 * The board task carries the authoritative `fileScope`, while `invoke_subagent`
 * may carry a narrower delegation scope from the parent. The effective scope
 * must never be wider than either: a worker that claimed a task inherits that
 * task's scope even when the spawn did not name one.
 *
 * Pure functions only — the caller decides when to apply the result.
 */

/** Normalizes entries (slashes, trailing separators, duplicates) for comparison. */
export function normalizeScopeEntries(entries?: readonly string[] | null): string[] {
  if (!entries) return [];
  const out: string[] = [];
  for (const raw of entries) {
    const value = String(raw ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!value) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/** The literal prefix of a glob: `src/core/**` → `src/core`. */
function scopeRoot(pattern: string): string {
  const wildcard = pattern.search(/[*?]/);
  if (wildcard === -1) return pattern;
  return pattern.slice(0, wildcard).replace(/\/+$/, "");
}

/** True when every path matched by `inner` also matches `outer`. */
function covers(outer: string, inner: string): boolean {
  if (inner === outer) return true;
  const root = scopeRoot(outer);
  if (root && (inner === root || inner.startsWith(`${root}/`))) return true;
  return inner.startsWith(`${outer}/`);
}

export interface NarrowedFileScope {
  /** The scope to enforce and to render in the prompt. */
  scope: string[];
  /** True when the explicit spawn scope was narrowed by the task scope. */
  narrowed: boolean;
  /** Explicit entries that the task scope does not allow. */
  dropped: string[];
}

/**
 * Intersects the spawn scope with the claimed task's scope.
 *  - task only  → task scope (the board contract is authoritative)
 *  - spawn only → spawn scope (no task contract to honour)
 *  - both       → intersection; when the two are disjoint the explicit spawn
 *                 scope wins, because never widening the parent's grant beats
 *                 silently ignoring the board contract.
 */
export function narrowFileScope(
  explicit?: readonly string[] | null,
  taskScope?: readonly string[] | null
): NarrowedFileScope {
  const explicitList = normalizeScopeEntries(explicit);
  const taskList = normalizeScopeEntries(taskScope);
  if (taskList.length === 0) return { scope: explicitList, narrowed: false, dropped: [] };
  if (explicitList.length === 0) return { scope: taskList, narrowed: false, dropped: [] };

  const picked: string[] = [];
  for (const entry of explicitList) {
    const taskEntriesContaining = taskList.filter((task) => covers(task, entry));
    if (taskEntriesContaining.length > 0) {
      picked.push(entry);
      continue;
    }
    // The explicit entry is broader than the task scope: narrow it to the task.
    const narrowedTo = taskList.filter((task) => covers(entry, task));
    if (narrowedTo.length > 0) picked.push(...narrowedTo);
  }

  const scope = normalizeScopeEntries(picked);
  if (scope.length === 0) {
    return { scope: explicitList, narrowed: false, dropped: [] };
  }
  const dropped = explicitList.filter((entry) => !scope.includes(entry));
  return { scope, narrowed: dropped.length > 0, dropped };
}

/** Renders the enforced-scope block injected into a worker's system prompt. */
export function renderFileScopeBlock(scope: readonly string[], taskScoped: boolean): string {
  if (scope.length === 0) return "";
  const origin = taskScoped
    ? "This scope comes from the board task you claimed; it is enforced by the tool executor."
    : "This scope comes from the delegation request; it is enforced by the tool executor.";
  return (
    "## FILE SCOPE (Enforced)\n" +
    `You may ONLY read/modify files matching these paths:\n` +
    scope.map((entry) => `  - ${entry}`).join("\n") +
    `\n${origin}\n` +
    "If a file outside this scope needs modification: STOP and report to parent. Do NOT edit it.\n\n---\n\n"
  );
}
