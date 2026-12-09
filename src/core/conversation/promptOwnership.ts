/**
 * Kernel prompt-ownership seam (P1).
 *
 * Prompt ids are capabilities scoped to the session (or owning agent) that
 * created them. Kept as a re-export while the implementation lives in the agent
 * module, so route/host code imports ownership from the kernel surface.
 */
export * from "../agent/pendingPromptOwnership.js";
