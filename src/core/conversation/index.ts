/**
 * Conversation kernel seam (P1).
 *
 * Hosts and HTTP routes import turn, prompt, event and session primitives from
 * here instead of reaching into `core/utils/*` or owning their own prompt maps.
 * The implementation still lives in the underlying modules while the kernel is
 * extracted, so this facade can move without touching callers — and it keeps
 * the seam testable in one place.
 */
export * from "../utils/chatRuntimeLedger.js";
export * from "../utils/chatRuntimeProcessor.js";
export * from "./events.js";
export * from "./observers.js";
export * from "./promptBroker.js";
export * from "./promptRegistry.js";
export * from "./sessionService.js";
