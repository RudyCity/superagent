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
  /**
   * The queue/insert submit dialog is open. It has its own useInput listener
   * (Ink fires every mounted handler), so the global Esc-to-abort must defer
   * to it — otherwise dismissing the dialog also kills the running turn.
   */
  submitDialogOpen?: boolean;
  isProcessing: boolean;
  isExecutingTool: boolean;
  leadRunning: boolean;
  /** Workers in `running` or `waiting`, the two states a cancel can stop. */
  activeSubagents: number;
  /**
   * The view is scrolled away from the tail (scrollOffset > 0 or a focused
   * older response). The first Esc only snaps back to the latest response;
   * it must not abort the running turn. A second Esc at the tail interrupts.
   */
  scrolledAway?: boolean;
}

export function shouldInterruptOnEscape(context: EscapeInterruptContext): boolean {
  if (!context.isEscape || context.wizardActive || context.submitDialogOpen || context.scrolledAway) return false;
  return context.isProcessing ||
    context.isExecutingTool ||
    context.leadRunning ||
    context.activeSubagents > 0;
}
