/**
 * The paths a hosted MCP client must reach without a login. This module imports nothing, so
 * `scripts/caddy-recipe.test.ts` can load it to check `Caddyfile.example` and the table in
 * `deployment/public-url.md` against it.
 */

/** `/mcp` and everything under it: the one resource an OAuth access token is for. */
const MCP_ENDPOINT_PATHS = ['/mcp', '/mcp/*'] as const;

/**
 * The OAuth discovery documents a hosted MCP client reads after `/mcp`'s 401: RFC 9728
 * protected-resource metadata for `/mcp`, RFC 8414 authorization-server metadata at the
 * path-inserted address for the issuer `<public>/api/auth`, and the form Better Auth answers
 * natively under its own base. The server mounts all three, so each gets the public issuer and
 * Archon's withheld fields instead of falling through to the `/api/auth/*` handler.
 */
export const MCP_OAUTH_DISCOVERY_PATHS = [
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server/api/auth',
  '/api/auth/.well-known/oauth-authorization-server',
] as const;

/**
 * Every path a hosted MCP client must reach without a login, in Caddy's path-matcher syntax:
 * an exact path, or `/prefix/*` for everything under `/prefix/`. Archon checks a token on each
 * itself, so a proxy login in front breaks the client. `Caddyfile.example` and
 * `deployment/public-url.md` list exactly these, in this order, which
 * `scripts/caddy-recipe.test.ts` checks.
 */
export const MCP_LOGIN_FREE_PATHS = [
  ...MCP_ENDPOINT_PATHS,
  ...MCP_OAUTH_DISCOVERY_PATHS,
  '/api/auth/oauth2/*',
] as const;

function matchesPath(patterns: readonly string[], path: string): boolean {
  return patterns.some(pattern =>
    pattern.endsWith('/*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern
  );
}

/** Whether `path` is `/mcp` or under it. */
export function isMcpPath(path: string): boolean {
  return matchesPath(MCP_ENDPOINT_PATHS, path);
}

/** Whether `path` is one of `MCP_LOGIN_FREE_PATHS`. */
export function isMcpLoginFreePath(path: string): boolean {
  return matchesPath(MCP_LOGIN_FREE_PATHS, path);
}
