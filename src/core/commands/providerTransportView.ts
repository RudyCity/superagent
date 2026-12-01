/**
 * `/doctor transport` view.
 *
 * A recovered socket drop is deliberately silent in chat, so the only evidence
 * that a provider endpoint is degrading is this read-only snapshot plus the
 * `[provider-transport]` lines in `superagent-server.log`. Counters are per
 * process and never reset on their own.
 */
import {
  getProviderTransportMetrics,
  PROVIDER_TRANSPORT_DEFAULTS,
} from "../net/retryingFetch.js";

function formatAge(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return "unknown age";
  const seconds = Math.round(ageMs / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

export function formatProviderTransportStatus(now: number = Date.now()): string {
  const metrics = getProviderTransportMetrics();
  const lines = [
    "Provider transport (pre-response socket drops only)",
    `  policy: ${PROVIDER_TRANSPORT_DEFAULTS.attempts} attempts, ${PROVIDER_TRANSPORT_DEFAULTS.baseDelayMs}ms base backoff, ${PROVIDER_TRANSPORT_DEFAULTS.maxDelayMs}ms cap`,
    `  retries: ${metrics.retries} | recovered: ${metrics.recovered} | exhausted: ${metrics.exhausted}`,
  ];

  if (metrics.lastRetry) {
    lines.push(
      `  last retry: attempt ${metrics.lastRetry.attempt} after ${metrics.lastRetry.delayMs}ms (${formatAge(now - metrics.lastRetry.at)})`,
    );
    lines.push(`  last error: ${metrics.lastRetry.message}`);
  } else {
    lines.push("  last retry: none in this process");
  }

  lines.push("  audit: [provider-transport] lines in superagent-server.log");
  return lines.join("\n");
}
