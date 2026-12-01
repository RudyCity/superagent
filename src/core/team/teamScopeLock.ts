/**
 * teamScopeLock.ts — refuse a claim that would write where another in-progress
 * task is already writing.
 *
 * The board cannot lock the filesystem, but it can keep two workers from being
 * told to touch the same paths at the same time. Task `fileScope` entries are
 * paths or globs; this module answers one question — do two scopes overlap? —
 * with a deliberately conservative match: a false positive costs one refused
 * claim, a false negative costs a lost edit.
 */

/** Normalize one scope entry for comparison (case-insensitive on every platform). */
export function normalizeScopeEntry(entry: string): string {
  return entry
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "")
    .toLowerCase();
}

function isGlob(entry: string): boolean {
  return entry.includes("*") || entry.includes("?") || entry.includes("[");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+^${}()|\\]/g, "\\$&");
}

/** `**` crosses separators, `*` and `?` stay inside one path segment. */
function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        out += ".*";
        index += 1;
        // `**/` also matches the directory itself.
        if (pattern[index + 1] === "/") index += 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += escapeRegExp(char);
    }
  }
  return new RegExp(`^${out}$`);
}

/** The literal part before the first wildcard, used to compare two patterns. */
function literalPrefix(entry: string): string {
  const wildcard = entry.search(/[*?[]/);
  return wildcard === -1 ? entry : entry.slice(0, wildcard);
}

export function scopeEntriesOverlap(left: string, right: string): boolean {
  const a = normalizeScopeEntry(left);
  const b = normalizeScopeEntry(right);
  if (!a || !b) return false;
  if (a === b) return true;

  // Two literal paths conflict only when one contains the other's directory.
  if (!isGlob(a) && !isGlob(b)) {
    return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }

  // A literal path against a pattern: the pattern decides.
  if (!isGlob(a)) return globToRegExp(b).test(a);
  if (!isGlob(b)) return globToRegExp(a).test(b);

  // Two patterns: compare their literal halves, then try a probe under each.
  const prefixA = literalPrefix(a);
  const prefixB = literalPrefix(b);
  if (prefixA && prefixB && (prefixA.startsWith(prefixB) || prefixB.startsWith(prefixA))) return true;
  return globToRegExp(a).test(`${prefixB}x`) || globToRegExp(b).test(`${prefixA}x`);
}

export interface ScopeOccupancy {
  taskId: string;
  scope: readonly string[];
}

export interface ScopeConflict {
  taskId: string;
  /** The pair of entries that overlaps, as declared on each task. */
  candidateEntry: string;
  heldEntry: string;
}

/** First overlapping (task, entry) pair between a candidate and the board. */
export function findScopeConflict(
  candidate: readonly string[],
  occupied: readonly ScopeOccupancy[]
): ScopeConflict | undefined {
  for (const held of occupied) {
    for (const heldEntry of held.scope) {
      for (const candidateEntry of candidate) {
        if (scopeEntriesOverlap(candidateEntry, heldEntry)) {
          return { taskId: held.taskId, candidateEntry, heldEntry };
        }
      }
    }
  }
  return undefined;
}
