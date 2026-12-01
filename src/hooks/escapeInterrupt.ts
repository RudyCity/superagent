/**
 * escapeInterrupt.ts — what Esc means while work is running.
 *
 * The decision lived inline in the key handler and was therefore untestable.
 * Keeping it pure lets the TUI path be covered without rendering Ink, and keeps
 * the wizard's Esc (back/cancel) ahead of the agent interrupt.
 */
export interface EscapeInterruptContext {
  isEscape: boolean;
  /** An open dialog or wizard owns Esc; it must not abort the turn. */
  wizardActive: boolean;
  isProcessing: boolean;
  isExecutingTool: boolean;
  leadRunning: boolean;
  /** Workers in `running` or `waiting`, the two states a cancel can stop. */
  activeSubagents: number;
}

export function shouldInterruptOnEscape(context: EscapeInterruptContext): boolean {
  if (!context.isEscape || context.wizardActive) return false;
  return context.isProcessing ||
    context.isExecutingTool ||
    context.leadRunning ||
    context.activeSubagents > 0;
}
