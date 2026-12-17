/**
 * wizardPickerView.ts - shared type-to-filter view math for wizard option lists.
 *
 * Provider pickers (login wizard + model wizard) used to be arrow-only, which
 * made the 25-entry provider template list slow to navigate. The rendering
 * (wizard panels) and the key handling (useKeyboardHandler) must agree on the
 * exact filtered list, so both consume this single implementation instead of
 * duplicating filter/clamp logic.
 */
import { filterSuggestions } from "./text.js";

/** Rendered in place of the list when a query matches no option. */
export const PICKER_EMPTY_LABEL = "(no results)";

/**
 * Drop the leading "N. " ordinal a provider option carries internally.
 *
 * Provider lists keep their number in the underlying option string (the CRUD
 * handlers and `resolveProviderTemplateChoice` parse it), but once the list is
 * filterable the ordinal is just noise in the list — the user types a name, not
 * a position. Display only: selection still submits the original string.
 */
export function stripOptionNumber(label: string): string {
  return label.replace(/^\s*\d+\.\s+/, "");
}

export interface PickerView {
  /** Options to render for the current query (all options when the query is blank). */
  options: string[];
  /** Selection clamped into the visible range. */
  selectedIndex: number;
  /** Trimmed query that produced this view. */
  query: string;
  /** True when a non-empty query narrowed the list. */
  isSearching: boolean;
}

/**
 * Build the visible slice of a type-to-filter picker.
 *
 * @param allOptions Full option list owned by the wizard step.
 * @param rawQuery Raw text input; trimmed before matching.
 * @param selectedIndex Requested selection; clamped into the filtered range.
 */
export function buildPickerView(
  allOptions: readonly string[],
  rawQuery: string,
  selectedIndex: number,
): PickerView {
  const options = [...allOptions];
  const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
  const filtered = query ? filterSuggestions(options, query) : options;
  const maxIndex = Math.max(0, filtered.length - 1);
  const requested = Number.isFinite(selectedIndex) ? Math.floor(selectedIndex) : 0;
  return {
    options: filtered,
    selectedIndex: Math.min(Math.max(0, requested), maxIndex),
    query,
    isSearching: query.length > 0,
  };
}

/**
 * Choice at the given view index (default: the selected index), or null when
 * the view is empty or only shows the no-results placeholder.
 */
export function pickerChoice(view: PickerView, index?: number): string | null {
  const idx = typeof index === "number" ? index : view.selectedIndex;
  const choice = view.options[idx];
  if (!choice || choice === PICKER_EMPTY_LABEL) return null;
  return choice;
}

/**
 * 1-based position of a choice inside the unfiltered option list — the numbering
 * the provider CRUD handlers parse (step 6 / step 14 / step 17). Returns 0 when
 * the choice is not part of the list so callers can ignore a stale selection.
 */
export function originalChoiceIndex(allOptions: readonly string[], choice: string): number {
  const idx = allOptions.indexOf(choice);
  return idx >= 0 ? idx + 1 : 0;
}

/**
 * Dialog title for a searchable picker: a live result count while typing, and a
 * discoverable "type to filter" hint when the full list is shown.
 */
export function pickerTitle(
  baseTitle: string,
  view: PickerView,
  total: number,
  noun = "options",
): string {
  if (view.isSearching) {
    return `${baseTitle} — 🔍 "${view.query}" (${view.options.length}/${total} results, ↑/↓ Navigate, Enter: Select, Esc: Back):`;
  }
  return `${baseTitle} — ${total} ${noun} (type to filter, ↑/↓ Navigate, Enter: Select, Esc: Back):`;
}
