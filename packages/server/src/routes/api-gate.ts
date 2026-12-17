/**
 * The server-side access gate over `/api/*` and `/mcp`.
 *
 * When web auth is enabled (and not opted out via ARCHON_WEB_AUTH_REQUIRED=false), every
 * request must resolve to an identity or get 401: this is what makes Better Auth the real
 * access boundary, so a reverse-proxy auth sidecar can retire. Public exceptions:
 *   - /api/auth/* — the login/status/device-flow surface (can't gate login)
 *   - /api/health* — the Docker/uptime healthcheck MUST stay reachable
 * /webhooks/* (HMAC-verified) is outside both and untouched. Without the gate (solo/local),
 * every request passes as before.
 *
 * An identity is one of three: a Better Auth session, the trusted proxy header, or a named
 * operator token (`Authorization: Bearer archon_op_…`). A token passes only on
 * `TOKEN_ROUTES`: the operator table and the attention queue, where it acts as the operator.
 * Conversation, message and credential routes stay sign-in only, by the maintainer ruling of
 * 2026-12-16 (issue 6028). An unknown or revoked token is refused on every install, gated or
 * not, with `WWW-Authenticate: Bearer error="invalid_token"`, so revoking one takes effect on
 * its next request. /mcp and everything under it, the skill archive
 * (`/mcp/skills/archon-attention.tar.gz`) too, take only a live operator token, on every
 * install: MCP has no session and no unnamed operator, so a request without one gets 401.
 * When the install offers OAuth sign-in (`getMcpOAuth`), the challenge carries RFC 9728's
 * `resource_metadata` and the baseline scope, which a hosted MCP client follows to sign in;
 * otherwise it is a bare `WWW-Authenticate: Bearer` and the message says why OAuth is off.
 *
 * SECURITY: resolveAuthContext also accepts the trusted reverse-proxy header
 * (`webAuthHeaderName()`) as an identity. That header is only safe to trust when the app is
 * reachable solely through a proxy that STRIPS it from inbound requests (or the app binds
 * 127.0.0.1). If you retire the proxy auth sidecar, the proxy MUST still strip that header —
 * otherwise a client can forge it and walk straight through this gate.
 */
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context, MiddlewareHandler } from 'hono';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { getMcpOAuth, isApiGateEnabled } from '../auth';
import { MCP_OAUTH_OFF_HINTS, mcpOAuthChallenge } from '../auth/mcp-oauth';
import {
  operatorTokenOf,
  operatorTokenRefusal,
  requireWebUser,
  resolveAuthContext,
} from './api-request-auth';
import { apiError } from './api-route-kit';
import { RUN_ATTENTION_PATHS } from './api.run-attention';

const PUBLIC_API_GATE_PREFIXES = ['/api/auth/', '/api/health'];

/** The /api routes an operator token reaches on a gated install. */
const TOKEN_ROUTES = new Set<string>([
  ...Object.values(operatorDeclarations).map(({ http }) => http.path),
  ...RUN_ATTENTION_PATHS,
]);

const OPERATOR_TOKEN_HELP = `a named operator token: Authorization: Bearer archon_op_… (an admin creates one with operatorTokenCreate; on the CLI: \`archon ${operatorDeclarations.operatorTokenCreate.cli.command.join(' ')} --name <name>\`)`;

/**
 * The /mcp 401: an OAuth challenge when the install offers discovery, else the bare Bearer.
 * The message names only the operator token while OAuth is on, because no client can register
 * until client registration (issue 7943) lands; the challenge is the machine channel.
 */
function mcpUnauthorized(c: Context): Response {
  const oauth = getMcpOAuth();
  if (oauth.kind === 'on') {
    c.header('WWW-Authenticate', mcpOAuthChallenge(c.req.raw, oauth));
    return apiError(
      c,
      401,
      `MCP takes ${OPERATOR_TOKEN_HELP}. OAuth sign-in for hosted clients is not available yet.`
    );
  }
  c.header('WWW-Authenticate', 'Bearer');
  return apiError(c, 401, `MCP takes ${OPERATOR_TOKEN_HELP}. ${MCP_OAUTH_OFF_HINTS[oauth.reason]}`);
}

const gate: MiddlewareHandler = async (c, next) => {
  const refused = await operatorTokenRefusal(c);
  if (refused) return refused;
  const path = c.req.path;
  const token = await operatorTokenOf(c);
  if (path === '/mcp' || path.startsWith('/mcp/')) {
    if (token.kind === 'operator') return next();
    return mcpUnauthorized(c);
  }
  if (!isApiGateEnabled()) return next();
  if (PUBLIC_API_GATE_PREFIXES.some(p => path === p || path.startsWith(p))) return next();
  if (token.kind === 'operator' && TOKEN_ROUTES.has(path)) return next();
  if (await resolveAuthContext(c)) return next();
  // Soft resolution reads an identity-backend outage as "signed out"; the strict
  // path tells the two apart so an outage is a 503, not a 401.
  const strict = await requireWebUser(
    c,
    token.kind === 'operator'
      ? 'Operator tokens reach the operator table, run attention and MCP; sign in for this route.'
      : 'Authentication required'
  );
  return 'error' in strict ? strict.error : next();
};

/**
 * Gate `/api/*` and `/mcp` on `app`. Registered before the routes, and before the MCP
 * connector mounts on the same app, so every route under them is gated from its start.
 */
export function registerApiGate(app: OpenAPIHono): void {
  app.use('/api/*', gate);
  app.use('/mcp/*', gate);
}
