/**
 * Conversation kernel seam (P1).
 *
 * Hosts and HTTP routes import turn/session primitives from here instead of
 * reaching into `core/utils/*`. The implementation still lives in those modules
 * while the kernel is extracted, so this facade can move without touching
 * callers — and it keeps the seam testable in one place.
 */
export * from "../utils/chatRuntimeLedger.js";
export * from "../utils/chatRuntimeProcessor.js";
