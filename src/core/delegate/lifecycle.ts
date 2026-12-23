import { delegateBridge } from "./bridge.js";
import {
  readDelegateListenerPreference,
  writeDelegateListenerPreference,
} from "./delegateListenerPreference.js";

/**
 * Start the fixed loopback endpoint in the same process that executes delegate
 * tools. The browser extension is a client: it cannot create this listener.
 *
 * Startup is idempotent within the process. Do not bind it in unit tests or
 * when deliberately disabled by the operator.
 */
export async function startDelegateBridgeForAgentHost(
  report: (message: string) => void = (message) => console.warn(message),
): Promise<boolean> {
  if (
    process.env.VITEST ||
    process.env.NODE_ENV === "test" ||
    process.env.SUPERAGENT_DELEGATE_BRIDGE === "0" ||
    process.env.SUPERAGENT_CORE_DELEGATE_OWNER === "0"
  ) {
    return false;
  }
  try {
    if (!readDelegateListenerPreference()) return false;
    await delegateBridge.start();
    return true;
  } catch (error) {
    report(
      "[Delegate] Unable to bind ws://127.0.0.1:17341: " +
      (error instanceof Error ? error.message : String(error)) +
      ". Another SuperAgent process may own the port. " +
      "This process cannot serve delegate calls until the conflict is resolved.",
    );
    return false;
  }
}

export interface DelegateBridgeControlStatus {
  running: boolean;
  port: number;
  openSockets: number;
  pendingRequests: number;
  activeProfiles: Array<{ clientId: string }>;
}

/**
 * Sanitized status for the supervisor control channel: the handover
 * contract fields only. Pairing codes, endpoints and auth mode never
 * leave the bridge process (getStatus() carries secrets for local UI).
 */
export function delegateBridgeControlStatus(): DelegateBridgeControlStatus {
  const status = delegateBridge.getStatus();
  return {
    running: status.running,
    port: status.port,
    openSockets: status.openSockets,
    pendingRequests: status.pendingRequests,
    activeProfiles: status.activeProfiles.map(({ clientId }) => ({ clientId })),
  };
}

function explicitBridgeEnvBlocked(): boolean {
  return Boolean(
    process.env.VITEST ||
    process.env.NODE_ENV === "test" ||
    process.env.SUPERAGENT_DELEGATE_BRIDGE === "0",
  );
}

/**
 * Explicit operator start (desktop console / CLI), as opposed to the
 * agent-host bootstrap above: records the persistent listener preference
 * first so the choice survives restarts, then binds in this process.
 * Returns the control status after the operation. Throws on refusal.
 */
export async function startDelegateBridgeExplicit(): Promise<DelegateBridgeControlStatus> {
  if (delegateBridge.isRunning()) return delegateBridgeControlStatus();
  if (explicitBridgeEnvBlocked())
    throw new Error("DELEGATE_BRIDGE_START_REFUSED: disabled by environment");
  writeDelegateListenerPreference(true);
  await delegateBridge.start();
  return delegateBridgeControlStatus();
}

/**
 * Explicit operator stop: closes this process's listener (if it owns one)
 * and records the preference so future bootstraps stay off. A stop when
 * this process does not own the listener is a successful no-op for the
 * listener state, but still records the operator's preference.
 */
export async function stopDelegateBridgeExplicit(): Promise<DelegateBridgeControlStatus> {
  if (delegateBridge.isRunning()) await delegateBridge.close();
  writeDelegateListenerPreference(false);
  return delegateBridgeControlStatus();
}
