import React from "react";
import { WizardDialog } from "./wizard-dialog.js";
import {
  buildPickerView,
  pickerTitle,
  PICKER_EMPTY_LABEL,
  stripOptionNumber,
} from "../utils/wizardPickerView.js";

export interface WizardSearchPickerProps {
  /** Title without the navigation/search suffix (the picker appends it). */
  baseTitle: string;
  description?: string;
  borderColor: "yellow" | "cyan" | "blue" | "green" | "gray" | "white" | "red";
  /** Raw text input used as the filter query. */
  query: string;
  /** Full (unfiltered) option list for the step. */
  options: string[];
  /** Requested selection; clamped into the filtered list. */
  selectedIndex: number;
  maxVisible?: number;
  /** Counted noun for the idle title, e.g. "providers" / "models". */
  noun?: string;
  isLoading?: boolean;
  loadingText?: string;
}

/**
 * Type-to-filter option dialog shared by every provider picker. The filter math
 * lives in wizardPickerView so the key handler selecting on Enter resolves the
 * same option the user sees highlighted here.
 */
export function WizardSearchPicker({
  baseTitle,
  description,
  borderColor,
  query,
  options,
  selectedIndex,
  maxVisible,
  noun = "options",
  isLoading,
  loadingText,
}: WizardSearchPickerProps) {
  const view = buildPickerView(options, query, selectedIndex);
  // Ordinals are display noise once the list is searchable; the underlying
  // option strings keep them so selection still resolves to the right provider.
  const renderOptions = view.options.length > 0
    ? view.options.map(stripOptionNumber)
    : [PICKER_EMPTY_LABEL];

  return (
    <WizardDialog
      title={pickerTitle(baseTitle, view, options.length, noun)}
      description={description}
      borderColor={borderColor}
      options={renderOptions}
      selectedIndex={view.options.length > 0 ? view.selectedIndex : 0}
      maxVisible={maxVisible}
      isLoading={isLoading}
      loadingText={loadingText}
    />
  );
}
