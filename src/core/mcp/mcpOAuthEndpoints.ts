/**
 * mcpOAuthEndpoints.ts - Single source of truth for the OAuth endpoints the MCP
 * owner answers.
 *
 * The private ingress and the reloadable owner both refuse every path that is
 * not on their allowlist. Keeping that allowlist next to the route table in one
 * dependency-free module prevents the failure this list exists for: a route that
 * works in-process but 404s through the public tunnel because the ingress never
 * permitted it.
 *
 * No imports on purpose: this module is loaded by the ingress process, which
 * must not pull the OAuth handler's page/store graph.
 */

export interface McpOAuthEndpoint {
  method: "GET" | "POST";
  path: string;
}

/** Every request the OAuth router answers. Add a route here when adding it there. */
export const MCP_OAUTH_ENDPOINTS: readonly McpOAuthEndpoint[] = Object.freeze([
  { method: "GET", path: "/oauth/authorize" },
  { method: "POST", path: "/oauth/authorize" },
  { method: "POST", path: "/oauth/authorize/setup" },
  { method: "POST", path: "/oauth/token" },
  { method: "POST", path: "/oauth/register" },
]);

/** Authorization-flow paths that must always reach the current backend generation. */
export const MCP_OAUTH_PAIRING_PATHS: readonly string[] = Object.freeze([
  "/oauth/authorize",
  "/oauth/authorize/setup",
]);

export function isMcpOAuthEndpoint(method: string, pathname: string): boolean {
  return MCP_OAUTH_ENDPOINTS.some(endpoint => endpoint.method === method && endpoint.path === pathname);
}

export function isMcpOAuthPairingPath(pathname: string): boolean {
  return MCP_OAUTH_PAIRING_PATHS.includes(pathname);
}
